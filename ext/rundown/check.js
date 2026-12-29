/**
 * The show check (`rundown/@check`): what would go wrong if the show ran now, found before GO instead of on air. It
 * changes nothing. Every action of a cue goes to the owner that would carry it out with the parameter `check`
 * (docs/MESH.md "Rule 1"), so the owner that applies a value is the one that says whether it can. A file a value names
 * must be on the hub. A message, a document and a read have no owner to ask.
 *
 * A problem is { code, … }: a code with a text in the catalog of who reports it (`check.<code>`, the rest its
 * parameters), or an owner's refusal with its own `message`.
 */
import { commandIdOf, isStateKey, ownerOf, setKey } from '@studio/keyexpr';
import { playbackProblems } from '@studio/playback';
import { actionOwner, addressKind, isUnchosen, isValidAddress, normalizeAction, opOf } from './address.js';
import { isActionIncomplete } from './cues.js';

/** How long an owner has to answer one check. */
const TIMEOUT = 4000;
/** Codes that say nobody answers: true of everything else that owner would be asked. */
const SILENT = new Set(['offline', 'timeout']);

/** Every file of the hub a value names (a media file), at any depth. */
function filesIn(value, out = new Set()) {
  if (typeof value === 'string') {
    if (value.startsWith('/files/')) out.add(value);
  } else if (value && typeof value === 'object') for (const v of Object.values(value)) filesIn(v, out);
  return out;
}

/**
 * `cues` (in order) → [{ cue, address, code, … }]. `items`: the cue items; `request`: the bus client's; `hub`: its URL;
 * `declares(<ext>.<id>)`: whether an extension of the show declares that command (nobody answers for one that does not
 * exist, which says nothing about its extension). `canHold(key)`: whether a key can be held.
 */
export async function checkCues(cues, { items, request, hub, declares, canHold = () => true }) {
  const once = new Map(); // what was asked → its answer: a song in ten cues is one question
  const ask = (what, fn) => once.get(what) ?? once.set(what, fn()).get(what);

  const fileProblem = (url) =>
    ask(url, async () => {
      try {
        const res = await fetch(new URL(url, hub), { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT) });
        if (res.ok) return null;
        if (res.status === 404) return { code: 'file-missing', file: decodeURIComponent(url.slice('/files/'.length)) };
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        return { code: 'failed', message: `${url}: ${err.message}` };
      }
    });
  const ownerProblem = (owner, op, key, value) => {
    const command = op === 'get' && addressKind(key) === 'command';
    const write = op !== 'get' && isStateKey(key) && ownerOf(key) != null;
    if (!command && !write) return null;
    if (command && !declares(commandIdOf(key))) return { code: 'not-found', message: `no command "${commandIdOf(key)}"` };
    return ask(JSON.stringify([op, key, value]), async () => {
      if (once.has(owner)) return once.get(owner);
      try {
        await request(command ? key : setKey(key), op === 'delete' ? null : (value ?? null), { timeout: TIMEOUT, parameters: op === 'delete' ? 'delete;check' : 'check' });
        return null;
      } catch (err) {
        const problem = SILENT.has(err.code) ? { code: err.code, owner } : { code: err.code ?? 'failed', message: err.message };
        if (SILENT.has(err.code)) once.set(owner, problem); // the others of a silent owner need not wait it out too
        return problem;
      }
    });
  };

  const formulaProblem = ({ key, formula }) => {
    const [problem] = playbackProblems({ then: [{ to: key, formula }] });
    return problem ? { code: 'invalid', message: `${formula}: ${problem.params?.message ?? problem.key.replace(/^problem\./, '')}` } : null;
  };

  const lanes = new Map(); // owner → the end of its checks: one at a time, different owners at once (as GO does)
  const found = cues.flatMap((cue) =>
    (Array.isArray(cue?.actions) ? cue.actions : []).map((raw) => {
      const action = normalizeAction(raw);
      const address = typeof action?.key === 'string' ? action.key.trim() : '';
      if (isActionIncomplete(action, items)) return isValidAddress(address) || isUnchosen(address) || !address ? { cue: cue.id, address, code: 'empty' } : { cue: cue.id, address, code: 'invalid', message: `invalid address "${address}"` };
      const op = action.op ?? opOf(address);
      if (op === 'hold' && !canHold(address)) return { cue: cue.id, address, code: 'no-hold' };
      const owner = actionOwner(address);
      const lane = Promise.resolve(lanes.get(owner)).then(async () => {
        for (const file of filesIn(action.value)) {
          const problem = await fileProblem(file);
          if (problem) return problem;
        }
        return op === 'hold' && typeof action.formula === 'string' ? formulaProblem(action) : ownerProblem(owner, op, address, action.value);
      });
      lanes.set(owner, lane);
      return lane.then((problem) => problem && { cue: cue.id, address, ...problem });
    }),
  );
  return (await Promise.all(found)).filter(Boolean);
}
