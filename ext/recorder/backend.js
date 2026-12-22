/**
 * Recorder backend: one universal take of KV changes, and the journal, an always-on record of what was shown.
 *
 * Parameters
 *   recorder/patterns  array of key expressions (lyrics/**, media/**, channel/** …); applies live, also while recording
 *   recorder/state     read-only live take status (status, startedAt, endedAt, duration, count, epoch, error)
 *   recorder/journal   false turns the journal off (on by default); it does not depend on takes
 *   recorder/journalState  read-only { recording, file, count, lastAt, error } of the journal
 * Commands (requests)
 *   recorder/@command/start | stop | clear | play | stopPlayback | save
 * Read (service endpoint)
 *   recorder/@events { since?, limit? } → { epoch, seq, first, reset, events, state }
 *     event: { seq, at, key, value, op: "put"|"del", revision, initial }
 *     `at` is milliseconds since the take started; `initial` marks the starting value of each matching key.
 *
 * A take is kept in memory; a backend restart loses it. The event log is never written to KV: it can be
 * high-rate, and the table reads it through the service endpoint. `config.maxEvents` bounds the take; when it
 * is reached the recorder stops with `event/recorder/error` (code "overflow") and keeps what it captured.
 * The journal (journal.js) writes each change of the keys in `config.journal` to files/recorder/journal/<day>.jsonl.
 */
import { chunks, isStateKey, isValidKey } from '../../public/keyexpr.js';
import { newerRevision } from '../../public/revision.js';
import { createJournal } from './journal.js';

const DEFAULT_PATTERNS = ['lyrics/**', 'media/**', 'ograf/**', 'rundown/**'];
const MAX_REQUEST_LIMIT = 10000;

/**
 * Binary search for the first index in `events` with `event.seq > since`.
 * `seq` is strictly monotonic even after filtered `clear` operations.
 */
function findIndexAfterSeq(events, since) {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].seq <= since) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Locale-free match matching `<key> <op> <value>` without allocating
 * JSON strings when `key` or `op` already satisfies the substring query.
 */
function matchesQuery(event, query) {
  const header = `${event.key} ${event.op} `.toLowerCase();
  if (header.includes(query)) return true;

  const valStr = typeof event.value === 'string'
    ? event.value
    : (JSON.stringify(event.value) ?? '');

  // Check value directly first; only concatenate boundary if needed for cross-field queries (e.g. "put true")
  const lowerVal = valStr.toLowerCase();
  return lowerVal.includes(query) || (header + lowerVal).includes(query);
}

export async function activate({ bus, kv, params, commands, events, config, files, log, warn }) {
  const maxEvents = Math.max(100, Math.floor(Number(config.maxEvents) || 20000));
  const defaultLimit = Math.min(5000, maxEvents);

  let patterns = [];
  let recorded = []; // { seq, at, key, value, op, revision, initial }
  let seq = 0;
  let epoch = 0;
  let recording = false;
  let startedAt = 0;
  let endedAt = null;
  let duration = 0;
  let error = null;
  let watchGen = 0;
  let offs = [];
  let statusTimer = null;

  // Playback state — reads directly from `recorded` (immutable while playing)
  let playing = false;
  let playStopping = false;
  let playStartedAt = 0;
  let playEndedAt = null;
  let playDuration = 0;
  let playTargetIndex = 0; // Exclusive upper bound scheduled by playTick
  let playAppliedIndex = 0; // Next index to be written to KV by drain loop
  let playTimer = null;
  let playDrainPromise = null;

  let saveSeq = 0;
  const lastRevision = new Map(); // key → revision recorded for this take

  const normalize = (value) => {
    if (!Array.isArray(value)) throw new Error('patterns must be an array');
    const seen = new Set();
    for (let i = 0; i < value.length; i++) {
      const raw = value[i];
      const pattern = typeof raw === 'string' ? raw.trim() : '';
      if (!pattern) continue;
      if (!isValidKey(pattern, true)) throw new Error(`invalid pattern "${pattern}"`);
      // A pattern names a domain's state (lyrics/**): a wildcard root or a bus key would reach other queryables.
      if (chunks(pattern)[0].includes('*') || !isStateKey(pattern)) throw new Error(`invalid pattern "${pattern}": name a domain, such as lyrics/**`);
      seen.add(pattern);
    }
    if (!seen.size) throw new Error('at least one pattern is required');
    return Array.from(seen);
  };

  // Seed the defaults once; afterwards the KV record is the config.
  const stored = await kv.get('recorder/patterns').catch(() => undefined); // activate runs before the replay: read the storage
  if (stored === undefined) {
    patterns = DEFAULT_PATTERNS;
    await params.set('recorder/patterns', patterns).catch((err) => warn(`recorder/patterns: ${err.message}`));
  } else {
    try {
      patterns = normalize(stored);
    } catch (err) {
      patterns = DEFAULT_PATTERNS;
      warn(`recorder/patterns: ${err.message}; restoring the defaults`);
      await params.set('recorder/patterns', patterns).catch((e) => warn(`recorder/patterns: ${e.message}`));
    }
  }

  const snapshot = () => ({
    status: recording ? 'recording' : playing || playStopping ? 'playing' : 'idle',
    startedAt: startedAt || null,
    endedAt: endedAt ?? null,
    duration: recording ? Math.max(0, bus.now() - startedAt) : duration,
    count: recorded.length,
    epoch,
    error,
    playStartedAt: playStartedAt || null,
    playEndedAt: playEndedAt ?? null,
    playDuration,
  });

  const publishState = () =>
    params.set('recorder/state', snapshot()).catch((err) => warn(`recorder/state: ${err.message}`));

  const stopWatches = () => {
    watchGen++;
    for (let i = 0; i < offs.length; i++) offs[i]();
    offs.length = 0;
  };

  const stopStatusTimer = () => {
    if (statusTimer !== null) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
  };

  const stop = (why = 'manual') => {
    if (!recording) return snapshot();
    recording = false;
    endedAt = bus.now();
    duration = Math.max(0, endedAt - startedAt);
    stopWatches();
    stopStatusTimer();
    lastRevision.clear(); // Release per-key revision tracking memory immediately
    publishState();
    log(`recording stopped (${why}): ${recorded.length} events in ${duration} ms`);
    return snapshot();
  };

  const overflow = () => {
    if (!recording) return;
    error = 'overflow';
    stop('overflow');
    events.error('error', `recorder stopped: more than ${maxEvents} events`, {
      code: 'overflow',
      address: 'recorder/state',
    });
  };

  const record = (key, value, meta) => {
    if (!recording || key.startsWith('recorder/')) return;
    // A KV revision is a decimal string (Zenoh timestamp), not a sequence number: compare with newerRevision.
    const revision = meta?.revision ?? '';
    if (revision !== '' && String(revision) !== '0') {
      const prev = lastRevision.get(key);
      if (prev !== undefined && !newerRevision(revision, prev)) return;
      lastRevision.set(key, revision);
    }
    if (recorded.length >= maxEvents) return overflow();

    const now = bus.now();
    const at = now > startedAt ? now - startedAt : 0;
    recorded.push({
      seq: ++seq,
      at,
      key,
      value: value === undefined ? null : value,
      op: meta?.operation === 'DEL' ? 'del' : 'put',
      revision: revision || 0,
      initial: Boolean(meta?.initial),
    });
  };

  const startWatches = () => {
    const gen = ++watchGen;
    offs.length = 0;
    for (let i = 0; i < patterns.length; i++) {
      const pattern = patterns[i];
      try {
        offs.push(
          kv.watch(pattern, (key, value, meta) => {
            if (gen !== watchGen) return;
            record(key, value, meta);
          }),
        );
      } catch (err) {
        events.error('error', `cannot watch "${pattern}": ${err.message}`, { address: 'recorder/patterns' });
      }
    }
  };

  const start = () => {
    if (recording) return snapshot();
    if (playing || playStopping) throw Object.assign(new Error('stop playback before recording'), { code: 'busy' });
    recorded = [];
    seq = 0;
    epoch++;
    lastRevision.clear();
    startedAt = bus.now();
    endedAt = null;
    duration = 0;
    error = null;
    playing = false;
    playStartedAt = 0;
    playEndedAt = null;
    playDuration = 0;
    playTargetIndex = 0;
    playAppliedIndex = 0;
    recording = true;
    startWatches();
    publishState();
    stopStatusTimer();
    statusTimer = setInterval(publishState, 1000);
    log(`recording ${patterns.length} pattern(s)`);
    return snapshot();
  };

  /**
   * Single-worker async loop that drains scheduled playback events without
   * building a deep Promise.then() chain across thousands of events.
   */
  const scheduleDrain = () => {
    if (playDrainPromise !== null) return;
    playDrainPromise = (async () => {
      try {
        while (playAppliedIndex < playTargetIndex && (playing || playStopping)) {
          const event = recorded[playAppliedIndex++];
          if (!event || event.key.startsWith('recorder/')) continue;
          try {
            if (event.op === 'del') await kv.delete(event.key);
            else await kv.put(event.key, event.value);
          } catch (err) {
            warn(`playback ${event.op} ${event.key}: ${err.message}`);
          }
        }
      } finally {
        playDrainPromise = null;
        // Guard against playTick advancing playTargetIndex right as the loop exits
        if (playAppliedIndex < playTargetIndex && (playing || playStopping)) {
          scheduleDrain();
        }
      }
    })();
  };

  const stopPlayback = async (why = 'manual') => {
    if (!playing) return snapshot();
    playing = false;
    playStopping = true;
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    while (playDrainPromise !== null) {
      await playDrainPromise;
    }
    playEndedAt = bus.now();
    playStopping = false;
    publishState();
    log(`playback stopped (${why}): ${recorded.length} events in ${Math.max(0, playEndedAt - playStartedAt)} ms`);
    return snapshot();
  };

  const playTick = () => {
    if (!playing) return;
    const elapsed = Math.max(0, bus.now() - playStartedAt);
    const len = recorded.length;
    let advanced = false;

    while (playTargetIndex < len && recorded[playTargetIndex].at <= elapsed) {
      playTargetIndex++;
      advanced = true;
    }
    if (advanced) scheduleDrain();

    if (playTargetIndex >= len && playDrainPromise === null && elapsed >= playDuration + 60) {
      void stopPlayback('end');
    }
  };

  const play = () => {
    if (recording) throw Object.assign(new Error('stop recording before playing'), { code: 'busy' });
    if (playStopping) throw Object.assign(new Error('playback is stopping'), { code: 'busy' });
    if (playing) return snapshot();
    if (!recorded.length) throw Object.assign(new Error('nothing recorded to play'), { code: 'busy' });

    playStartedAt = bus.now();
    playEndedAt = null;
    playDuration = recorded[recorded.length - 1].at;
    playTargetIndex = 0;
    playAppliedIndex = 0;
    playing = true;
    publishState();
    if (playTimer !== null) clearInterval(playTimer);
    playTimer = setInterval(playTick, 25);
    playTick(); // Fire t=0 baseline events immediately instead of waiting 25ms
    log(`playing ${recorded.length} events (${playDuration} ms)`);
    return snapshot();
  };

  const clear = (arg) => {
    if (recording) throw Object.assign(new Error('stop recording before clearing'), { code: 'busy' });
    if (playing || playStopping) throw Object.assign(new Error('stop playback before clearing'), { code: 'busy' });

    const query = typeof arg?.query === 'string' ? arg.query.trim().toLowerCase() : '';
    if (!query) {
      recorded = [];
      seq = 0;
      epoch++;
      lastRevision.clear();
      startedAt = 0;
      endedAt = null;
      duration = 0;
      error = null;
      playStartedAt = 0;
      playEndedAt = null;
      playDuration = 0;
      playTargetIndex = 0;
      playAppliedIndex = 0;
      publishState();
      return snapshot();
    }

    // In-place compaction avoids allocating a second large backing array if few items match,
    // or swaps cleanly while keeping `recorded` references lean.
    let writeIdx = 0;
    for (let i = 0; i < recorded.length; i++) {
      const event = recorded[i];
      if (!matchesQuery(event, query)) {
        recorded[writeIdx++] = event;
      }
    }
    if (writeIdx === recorded.length) return snapshot();

    recorded.length = writeIdx;
    playTargetIndex = 0;
    playAppliedIndex = 0;

    if (writeIdx === 0) {
      seq = 0;
      playDuration = 0;
      playStartedAt = 0;
      playEndedAt = null;
    } else {
      // `at` is monotonic, so the last element holds the max timestamp in O(1)
      playDuration = recorded[writeIdx - 1].at;
    }

    epoch++;
    publishState();
    return snapshot();
  };

  const save = async () => {
    if (!recorded.length) throw Object.assign(new Error('nothing recorded to save'), { code: 'busy' });
    const now = bus.now();
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const file = `recordings/${stamp}-${epoch}-${++saveSeq}.json`;
    const state = snapshot();
    const take = {
      format: 'studio-recorder-take',
      version: 1,
      createdAt: new Date(now).toISOString(),
      status: state.status,
      startedAt: startedAt || null,
      endedAt: endedAt ?? null,
      duration: state.duration,
      epoch,
      patterns: patterns.slice(),
      count: recorded.length,
      events: recorded, // Pass directly without shallow-cloning 20k objects
    };
    const written = await files.put(file, take);
    const url = written?.url ?? files.url(file);
    log(`saved ${take.count} events to ${url}`);
    return { file, url, count: take.count };
  };

  // ── the journal: on unless switched off, from the start, with nobody pressing anything ──
  let journalOffs = null; // the watches while it records
  const publishJournal = () =>
    params.set('recorder/journalState', { recording: journalOffs !== null, ...journal.status }).catch((err) => warn(`recorder/journalState: ${err.message}`));
  const journal = createJournal({
    dir: files.path('journal'),
    now: () => bus.now(),
    onStatus: () => void publishJournal(),
    onError: (err) => events.error('error', `the journal cannot be written: ${err.message}`, { code: 'journal', address: 'recorder/journal' }),
  });
  const setJournal = (on) => {
    if (on === (journalOffs !== null)) return;
    if (on) {
      journalOffs = [];
      for (const pattern of config.journal?.length ? normalize(config.journal) : []) {
        journalOffs.push(
          kv.watch(pattern, (key, value, meta) => {
            if (value === undefined || key.startsWith('recorder/')) return; // deleted (journal.js), or its own status
            const mark = { ...(meta.initial && { initial: true }), ...((playing || playStopping) && { playback: true }) };
            journal.add({ time: Math.round(meta.updated), key, value, revision: meta.revision, ...mark });
          }),
        );
      }
    } else {
      for (const off of journalOffs) off();
      journalOffs = null;
    }
    log(`journal ${on ? 'on' : 'off'}`);
    return publishJournal();
  };
  params.on('recorder/journal', (value) => setJournal(value !== false)); // deleted: on, the default

  params.on('recorder/patterns', (value) => {
    let next;
    try {
      next = normalize(value);
    } catch (err) {
      warn(`recorder/patterns: ${err.message}`);
      return;
    }
    patterns = next;
    if (recording) {
      stopWatches();
      startWatches();
    }
  });

  const stopEvents = bus.serve('recorder/@events', (req) => {
    const since = Math.max(0, Math.floor(Number(req?.since) || 0));
    const limit = Math.min(MAX_REQUEST_LIMIT, Math.max(1, Math.floor(Number(req?.limit) || defaultLimit)));
    const len = recorded.length;
    const first = len > 0 ? recorded[0].seq : seq + 1;

    // O(log N) lookup + single tail slice instead of O(N) .filter() + .slice()
    const startIdx = since > 0 ? findIndexAfterSeq(recorded, since) : 0;
    const selectedCount = len - startIdx;
    const sliceStart = selectedCount > limit ? len - limit : startIdx;
    const eventsSlice = sliceStart === 0 && len <= limit ? recorded : recorded.slice(sliceStart);

    const gap = since > 0 && since < first - 1;
    const reset = since === 0 || since > seq || gap || selectedCount > eventsSlice.length;
    return { epoch, seq, first, reset, events: eventsSlice, state: snapshot() };
  });
  await stopEvents.ready.catch((err) => warn(`recorder/@events: ${err.message}`));

  await commands.registerAll({
    start,
    stop: () => stop('manual'),
    play,
    stopPlayback: () => stopPlayback('manual'),
    save,
    clear,
  });

  // The stored switch, read before the replay: a journal switched off records nothing at a restart either.
  if ((await kv.get('recorder/journal').catch(() => undefined)) !== false) await setJournal(true);
  else await publishJournal(); // off is said too: a panel must never show it as on
  await params.set('recorder/state', snapshot()).catch((err) => warn(`recorder/state: ${err.message}`));

  return async () => {
    if (playing) await stopPlayback('shutdown');
    else if (playStopping && playDrainPromise !== null) await playDrainPromise;
    if (recording) stop('shutdown');
    else {
      stopWatches();
      stopStatusTimer();
      lastRevision.clear();
    }
    stopEvents();
    for (const off of journalOffs ?? []) off();
    await journal.stop();
  };
}