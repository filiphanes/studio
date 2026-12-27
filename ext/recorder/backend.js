/**
 * Recorder backend: the journal, an always-on record of what was shown.
 *
 * Parameters
 *   recorder/journal       false turns the journal off (on by default)
 *   recorder/journalState  read-only { recording, file, count, lastAt, error }
 *
 * The journal (journal.js) writes each change of the keys in `config.journal` to files/recorder/journal/<day>.jsonl,
 * from the start, with nobody pressing anything.
 */
import { createJournal } from './journal.js';

export async function activate({ bus, kv, params, events, config, files, log, warn }) {
  let offs = null; // the watches while it records
  const publish = () =>
    params.set('recorder/journalState', { recording: offs !== null, ...journal.status }).catch((err) => warn(`recorder/journalState: ${err.message}`));
  const journal = createJournal({
    dir: files.path('journal'),
    now: () => bus.now(),
    onStatus: () => void publish(),
    onError: (err) => events.error('error', `the journal cannot be written: ${err.message}`, { code: 'journal', address: 'recorder/journal' }),
  });
  const setJournal = (on) => {
    if (on === (offs !== null)) return;
    if (on) {
      offs = [];
      for (const pattern of config.journal ?? []) {
        offs.push(
          kv.watch(pattern, (key, value, meta) => {
            if (value === undefined || key.startsWith('recorder/')) return; // deleted (journal.js), or its own status
            journal.add({ time: Math.round(meta.updated), key, value, revision: meta.revision, ...(meta.initial && { initial: true }) });
          }),
        );
      }
    } else {
      for (const off of offs) off();
      offs = null;
    }
    log(`journal ${on ? 'on' : 'off'}`);
    return publish();
  };
  params.on('recorder/journal', (value) => setJournal(value !== false)); // deleted: on, the default

  // The stored switch, read before the replay: a journal switched off records nothing at a restart either.
  if ((await kv.fetch('recorder/journal').catch(() => undefined)) !== false) await setJournal(true);
  else await publish(); // off is said too: a panel must never show it as on

  return async () => {
    for (const off of offs ?? []) off();
    await journal.stop();
  };
}
