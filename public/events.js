/**
 * Events: one shape for everything that *happens* (state is KV; an event is a fact about a moment). Browser
 * panels and Node backends use this file; the Go core (core/hub/events.go), sdk/python and sdk/go write the same
 * shape.
 *
 *   subject   event.<origin>.<name>      origin: the extension id, or a core origin (hub, shared)
 *   payload   { level, message?, code?, address?, data?, time }
 *               level    'info' | 'warn' | 'error'           (default 'info')
 *               message  human-readable text                code: a stable machine-readable reason
 *               address  the KV parameter or instance concerned (lyrics.index, channel.media.main)
 *               data     event-specific detail               time: the hub clock (ms)
 *
 * Names in use: `error` (something failed), `crashed` (the hub saw a backend die), `files` (files under the
 * origin's namespace changed: data { op, path }), and per-extension notices such as `lists` or `graphics`
 * (a collection changed; refetch it). Shells toast every warn/error event.
 *
 *   const events = createEvents(bus, 'lyrics')
 *   events.emit('lists', { data: { id } })       events.warn('error', 'song not found', { address: 'lyrics.song' })
 *   events.error('error', err, { address })      (err: an Error or a message)
 *   onEvents(bus, 'event.lyrics.>', (event, { origin, name }) => …)
 */
export const LEVELS = Object.freeze(['info', 'warn', 'error']);

/** A normalized event record. */
export function makeEvent(fields = {}, now = Date.now()) {
  const level = LEVELS.includes(fields.level) ? fields.level : 'info';
  const out = { level, time: Number.isFinite(fields.time) ? fields.time : now };
  if (fields.message != null && fields.message !== '') out.message = String(fields.message);
  if (fields.code != null && fields.code !== '') out.code = String(fields.code);
  if (typeof fields.address === 'string' && fields.address) out.address = fields.address;
  if (fields.data !== undefined) out.data = fields.data;
  return out;
}

/** An event emitter for one origin. bus: anything with publish(subject, data) and now(). */
export function createEvents(bus, origin) {
  const now = () => (typeof bus.now === 'function' ? bus.now() : Date.now());
  const emit = (name, fields = {}) => bus.publish(`event.${origin}.${name}`, makeEvent(fields, now()));
  const at = (level) => (name, message, fields = {}) =>
    emit(name, { ...fields, level, message: message instanceof Error ? message.message : message, code: fields.code ?? (message instanceof Error && message.code != null ? message.code : undefined) });
  return { emit, info: at('info'), warn: at('warn'), error: at('error') };
}

/** Parse an event.<origin>.<name> message; a bare string payload (a foreign client) is its message. */
export function parseEvent(subject, payload) {
  const [, origin = '', ...rest] = subject.split('.');
  const name = rest.join('.');
  const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : { message: payload == null ? undefined : String(payload) };
  return { origin, name, event: makeEvent(fields, fields.time) };
}

/** Subscribe to events by subject pattern; fn(event, { origin, name, subject }). Returns unsubscribe. */
export function onEvents(bus, pattern, fn) {
  return bus.subscribe(pattern, (payload, subject) => {
    const { origin, name, event } = parseEvent(subject, payload);
    fn(event, { origin, name, subject });
  });
}
