/**
 * Chat backend: the shared operator chat history.
 *
 * Parameters
 *   chat/message/<id>   read-only message records { text, author, station, time, to?, level?, seen? }, owned here
 * Commands
 *   chat.send           { text, author?, station?, to?, level? } → the new message's key; `to`: only that role (public/station.js)
 *   chat.seen           { keys, station, name? }: that station has seen these messages (`seen`: { <station>: name })
 *   chat.clear          delete the whole history → { deleted }
 *
 * Every station reads the same KV records, so a message appears everywhere at once and survives a restart. The shell
 * pops them up over any panel (`contributes` "shell.notice", public/notices.js) until the station has seen them.
 * The backend keeps the newest config.maxMessages records and deletes the rest.
 */
import { DEFAULT_MAX_MESSAGES, MAX_AUTHOR, MAX_TEXT, MESSAGE_PREFIX, byTime, clampInt, markOf, messageId, messageKey, messageOf, normalizeText } from './common.js';
import { ROLES } from '../../public/station.js';

export async function activate({ bus, params, commands, events, config, log, warn }) {
  const maxMessages = clampInt(config.maxMessages, 1, 5000, DEFAULT_MAX_MESSAGES);
  const messages = new Map(); // key → message, the newest maxMessages after every trim
  let seq = 0;
  let initializing = true;
  let trimming = null;

  const report = (err, address = `${MESSAGE_PREFIX}*`) => {
    warn(`chat: ${err.message}`);
    events.error('error', err, { address });
  };

  const sortedKeys = () =>
    [...messages.entries()]
      .sort(([, a], [, b]) => byTime(a, b))
      .map(([key]) => key);

  /** Delete the oldest records over the cap; concurrent callers share one run. */
  const trim = () => {
    trimming ??= (async () => {
      while (messages.size > maxMessages) {
        const key = sortedKeys()[0];
        if (!key) break;
        await params.delete(key);
        messages.delete(key);
      }
    })()
      .catch((err) => report(err))
      .finally(() => {
        trimming = null;
      });
    return trimming;
  };

  // The owner's path: a client write to a read-only record is reverted by params before it reaches this
  // handler, while our own writes and the startup replay are applied here.
  params.on(`${MESSAGE_PREFIX}*`, async (value, meta) => {
    const message = value === undefined ? null : messageOf(value, meta.key);
    if (message) messages.set(meta.key, message);
    else messages.delete(meta.key);
    // The replay arrives one record at a time: trimming during it would churn through the history.
    if (!initializing) await trim();
  });
  await params.start();
  initializing = false;
  await trim();

  await commands.registerAll({
    send: async (arg) => {
      const text = normalizeText(arg?.text, MAX_TEXT);
      if (!text) throw Object.assign(new Error('message text is required'), { code: 'invalid' });
      const mark = markOf(arg);
      if (mark.to && !ROLES.includes(mark.to)) throw Object.assign(new Error(`no role "${mark.to}" (${ROLES.join(', ')})`), { code: 'invalid' });
      const now = bus.now();
      let id;
      do id = messageId(now, ++seq);
      while (messages.has(messageKey(id)));
      const key = messageKey(id);
      const record = {
        text,
        author: typeof arg?.author === 'string' ? arg.author.trim().slice(0, MAX_AUTHOR) : '',
        station: typeof arg?.station === 'string' ? arg.station.trim().slice(0, MAX_AUTHOR) : '',
        time: now,
        ...mark,
      };
      await params.set(key, record);
      messages.set(key, record);
      await trim();
      return key;
    },
    seen: async ({ keys, station, name = '' }) => {
      for (const key of keys) {
        const message = messages.get(key);
        if (!message || message.station === station || message.seen?.[station] !== undefined) continue; // gone, its own, or known
        const { id: _id, ...record } = message;
        const next = { ...record, seen: { ...record.seen, [station]: name.trim() } };
        messages.set(key, next); // before the write: another station may press at the same moment
        await params.set(key, next);
      }
    },
    clear: async () => {
      const keys = [...messages.keys()];
      for (const key of keys) {
        await params.delete(key);
        messages.delete(key);
      }
      return { deleted: keys.length };
    },
  });

  log(`chat: up, keeping the newest ${maxMessages} messages`);
}
