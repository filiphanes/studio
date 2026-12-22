/**
 * The shape shared by the chat backend and its panel: one KV record per message under chat/message/<id>.
 * The backend owns the records (they are read-only properties); the panel only reads them.
 */
export const MESSAGE_PREFIX = 'chat/message/';
export const MAX_TEXT = 2000;
export const MAX_AUTHOR = 80;
export const DEFAULT_MAX_MESSAGES = 500;

/** The one-tap messages, in the order of a cue: their text is `preset.<id>` in the panel's language. */
export const PRESETS = Object.freeze([
  { id: 'standby', level: 'warn' },
  { id: 'go', level: 'ok' },
  { id: 'problem', level: 'error' },
]);

/** An integer config value, clamped; a missing or non-numeric value uses the fallback. */
export const clampInt = (value, min, max, fallback) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** A message's text: one line-ending form, no surrounding whitespace, at most maxLength code units. */
export const normalizeText = (text, maxLength = MAX_TEXT) =>
  String(text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, Math.max(0, maxLength));

export const messageKey = (id) => `${MESSAGE_PREFIX}${id}`;

/** A stable, sortable id from the hub time and a per-process sequence number. */
export const messageId = (now, seq) => {
  const time = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
  const n = Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 1;
  return `${time.toString(36)}-${n.toString(36).padStart(4, '0')}`;
};

/** Who has seen a message: { <station id>: name }, or null when nobody has. */
const seenOf = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).map(([station, name]) => [station, textField(name, MAX_AUTHOR)]);
  return entries.length ? Object.fromEntries(entries) : null;
};

const LEVELS = ['ok', 'warn', 'error'];

/** The optional fields of a message: the role it is for (none: everyone) and its level. */
export const markOf = (value) => {
  const to = textField(value?.to, 40);
  return { ...(to && { to }), ...(LEVELS.includes(value?.level) && { level: value.level }) };
};

const textField = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * One message from a KV value, or null when the record is not a message (a foreign or hand-written value
 * must not break the panel). Text is normalized and capped here too, so one bad record cannot freeze the UI.
 */
export function messageOf(value, key = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = normalizeText(value.text, MAX_TEXT);
  if (!text) return null;
  const seen = seenOf(value.seen);
  return {
    id: key.startsWith(MESSAGE_PREFIX) ? key.slice(MESSAGE_PREFIX.length) : key,
    text,
    author: textField(value.author, MAX_AUTHOR),
    station: textField(value.station, MAX_AUTHOR),
    time: Number.isFinite(value.time) ? value.time : 0,
    ...markOf(value),
    ...(seen && { seen }),
  };
}

/** Oldest first; equal times fall back to the id (its sequence suffix is padded). */
export const byTime = (a, b) => a.time - b.time || a.id.localeCompare(b.id);
