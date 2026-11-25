/**
 * NATS Services Framework for the studio bus (the official nats.js @nats-io/services): each client is one
 * service, every serve() an endpoint, discoverable with $SRV.* / `nats micro`, with standard stats and errors.
 *
 *   const services = new Services({ name, version, description })
 *   services.attach(nc) / detach()                   (on connect / disconnect)
 *   const stop = services.serve(subject, fn)         fn(data, subject) → result; throw to fail (err.code = code)
 *   await stop.ready                                 the endpoint is registered with the server
 *   await listServices(nc)                           every service in the studio: info + live stats
 *   serviceError(msg)                                the Error a reply carries, or null
 *
 * Queue groups are off: every server of a subject receives each request (two renderer pages both execute) and
 * the first reply wins.
 *
 * Two adaptations to nats.js 3.4, both kept in this file (re-check them when updating the vendored client):
 *   - stats: the library times only the synchronous part of a handler; ours are async, so the endpoint's standard
 *     stats record (processing time, errors) is completed when the work is done;
 *   - removing one endpoint is not supported (closing its subscription stops the whole service), so stopping one
 *     rebuilds the service: the new one starts before the old one stops.
 */
import { ServiceErrorCodeHeader, ServiceErrorHeader, Svcm } from './vendor/node_modules/@jsr/nats-io__services/src/mod.js';
import { headers as natsHeaders } from './vendor/node_modules/@jsr/nats-io__nats-core/src/mod.js';
import { decodeMsg, encodePayload } from './payload.js';
import { isValidSubject } from './subject.js';

/** The service error a reply carries (standard Nats-Service-Error headers), as an Error with `code`; or null. */
export function serviceError(msg) {
  const failure = msg.headers?.get(ServiceErrorHeader);
  return failure ? Object.assign(new Error(failure), { code: Number(msg.headers.get(ServiceErrorCodeHeader)) || 500 }) : null;
}

/** Every NATS service in the studio: [{ name, id, version, endpoints:[{ name, subject, num_requests, num_errors, average_processing_time, last_error }] }] */
export async function listServices(nc, { timeout = 800 } = {}) {
  const out = [];
  for await (const s of await new Svcm(nc).client({ maxWait: timeout }).stats()) out.push(s);
  return out;
}

export class Services {
  constructor({ name, version = '1.0.0', description = '' }) {
    this.config = { name, version, description };
    this._endpoints = new Set(); // { subject, fn, name, ready, resolveReady }
    this._svc = null; // Promise<Service> while it has endpoints
    this._nc = null;
  }

  attach(nc) {
    this._nc = nc;
    this._svc = null; // a new connection needs a new service
    for (const ep of this._endpoints) this._add(ep);
  }

  detach() {
    this._nc = null;
    this._svc = null;
  }

  serve(subject, fn) {
    if (!isValidSubject(subject, true)) throw new TypeError(`invalid subject "${subject}"`);
    const ep = { subject, fn, name: subject.replace(/[^\w-]+/g, '_') };
    ep.ready = new Promise((r) => (ep.resolveReady = r));
    this._endpoints.add(ep);
    if (this._nc) this._add(ep);
    const stop = () => {
      ep.resolveReady();
      if (this._endpoints.delete(ep)) this._rebuild();
    };
    stop.ready = ep.ready;
    return stop;
  }

  _instance() {
    return (this._svc ??= new Svcm(this._nc).add({ ...this.config, queue: '' }).catch((err) => {
      console.error(`[bus] service "${this.config.name}": ${err.message}`);
      this._svc = null;
      throw err;
    }));
  }

  async _add(ep) {
    const svc = await this._instance();
    svc.addEndpoint(ep.name, { subject: ep.subject, handler: (_err, msg) => this._handle(svc, ep, msg) });
    await this._nc?.flush().catch(() => {}); // the subscription has reached the server
    ep.resolveReady();
  }

  async _rebuild() {
    const old = this._svc;
    this._svc = null;
    if (this._nc) for (const ep of this._endpoints) await this._add(ep).catch(() => {});
    (await old?.catch(() => null))?.stop();
  }

  _handle(svc, ep, msg) {
    if (!msg.reply) return;
    const start = Date.now();
    const stats = svc.handlers?.find((h) => h.name === ep.name && !h.internal)?.stats; // see the header comment
    const account = (err) => {
      if (!stats) return;
      stats.processing_time += (Date.now() - start) * 1e6;
      stats.average_processing_time = Math.round(stats.processing_time / Math.max(1, stats.num_requests));
      if (err) stats.countError(err);
    };
    Promise.resolve()
      .then(() => ep.fn(decodeMsg(msg), msg.subject))
      .then(
        (out) => {
          const { data, type } = encodePayload(out ?? null);
          let headers;
          if (type) (headers = natsHeaders()).set('Content-Type', type);
          msg.respond(data, headers ? { headers } : undefined);
          account();
        },
        (err) => {
          msg.respondError(Number.isInteger(err?.code) ? err.code : 500, err?.message ?? String(err));
          account(err instanceof Error ? err : new Error(String(err)));
        },
      );
  }
}
