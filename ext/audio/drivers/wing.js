/**
 * Behringer WING, by its native protocol over TCP (link.js, codec.js), written from "WING Remote Protocols" V3.0.5-1. The desk describes
 * its own parameters, so ranges, choices and a processor's parameters are asked for, never listed here.
 */
import dgram from 'node:dgram';
import { MAKES, spectrumFrame, stripOf } from '../lib/model.js';
import { METERS, meterPayload, meterRenewal, meterRequest, parseDiscovery } from './wing-codec.js';
import { connect } from './wing-link.js';
import { DESK, EFFECT_SPEC, METER_SPEC, SPECTRUM_SPEC, inDetail, nodeOf, nodeOfStrip, paramOf, readEffectMeters, readMeters, schemaOf } from './wing-tree.js';

/** The collections of meters asked for, each with a report id of its own. */
const METER_ID = 0x57494e47;
const SPECTRUM_ID = 0x57494e48;
const EFFECT_ID = 0x57494e49;
const LIB = ['$scenes', '$actidx', '$active', '$actshow'].map((leaf) => `/$ctl/lib/${leaf}`);
const IDENTITY = { name: '/$syscfg/consolename', model: '/$syscfg/$cnsmdl', firmware: '/$syscfg/$firmware', serial: '/$syscfg/$serial' };
const TCP_LOCK = '/$syscfg/tcplock';
/** A change of these gives the processor or input other parameters (its model, its source, the delay's unit). */
const RESHAPES = /\/(mdl|dlymode|altsrc|conn\/\w+)$/;

const fail = (code, message) => Object.assign(new Error(message), { code });

export default {
  type: 'wing',
  label: MAKES.wing,
  port: 2222,
  probes: [{ port: 2222, packet: Buffer.from('WING?') }],
  parseProbe(msg) {
    const desk = parseDiscovery(msg);
    return desk && { type: 'wing', ...desk };
  },

  async connect({ host, port, onReport, onEvent, onClose, warn }) {
    const params = new Map(); // path → parameter or null
    const facts = new Map(); // path → value of what is not a strip's
    const shapes = new Map(); // path → value that decides which parameters its node has
    const reshaping = new Map(); // node → timer
    const nameOf = (path) => {
      if (!params.has(path)) params.set(path, paramOf(path));
      return params.get(path);
    };

    const link = await connect({
      host,
      port,
      warn,
      onClose(message) {
        for (const timer of reshaping.values()) clearTimeout(timer);
        onClose(message);
      },
      onReport(path, value) {
        if (path.startsWith('/$')) {
          const before = facts.get(path);
          facts.set(path, value);
          if (before === undefined || before === value) return;
          if (path === TCP_LOCK) onEvent('locked');
          else if (LIB.includes(path)) onEvent('scene');
          return;
        }
        if (value === null) return;
        if (RESHAPES.test(path)) reshape(path, value);
        const param = nameOf(path);
        if (param) onReport(param, value);
      },
    });

    /** The definitions beside a changed model or source are asked for again, once the desk has rebuilt them. */
    function reshape(path, value) {
      const before = shapes.get(path);
      shapes.set(path, value);
      if (before === undefined || before === value) return;
      const node = path.startsWith('/fx/') ? path.slice(0, path.lastIndexOf('/')) : path.split('/').slice(0, 4).join('/');
      const strip = stripOf(nameOf(path));
      clearTimeout(reshaping.get(node));
      reshaping.set(
        node,
        setTimeout(() => {
          reshaping.delete(node);
          link.forget(node);
          onEvent('shape', strip);
        }, 100),
      );
    }

    const known = new Map(); // parameter → path
    /** The path of a parameter: the child of its node that has that name, or null. */
    async function pathOf(param) {
      const node = nodeOf(param);
      const held = known.get(param);
      if (!node || held) return held ?? null;
      for (const [name, def] of await link.children(node)) if (def.type !== 'node' && nameOf(`${node}/${name}`) === param) known.set(param, `${node}/${name}`);
      return known.get(param) ?? null;
    }
    /** A strip shows `$name` and `$col`, which follow its own `name` and `col`: those are what a set writes. */
    const writeTo = (path) => path.replace(/\/\$(name|col)$/, '/$1');

    const identity = await Promise.all(Object.values(IDENTITY).map((path) => link.read(path)));
    if (identity.every((v) => v === undefined)) {
      link.close('this is not a WING');
      throw new Error('this is not a WING');
    }
    await link.read(TCP_LOCK);

    // The desk sends every collection to one port, so all of them share a socket, open while any is wanted.
    const collections = new Map(); // report id → { spec, heard, onPayload }
    let metering = null;
    function openMeters() {
      const socket = dgram.createSocket(link.localAddress.includes(':') ? 'udp6' : 'udp4');
      let timer = null;
      const request = (id) => {
        const wanted = collections.get(id);
        link.send(METERS, wanted.heard ? meterRenewal(id) : meterRequest(socket.address().port, id, wanted.spec));
        wanted.heard = false;
      };
      const requestAll = () => [...collections.keys()].forEach(request);
      socket.on('error', (err) => warn(`meters: ${err.message}`));
      socket.on('message', (msg, from) => {
        if (from.address !== link.remoteAddress) return;
        for (const [id, wanted] of collections) {
          const payload = meterPayload(msg, id);
          if (!payload) continue;
          wanted.heard = true;
          wanted.onPayload(payload);
        }
      });
      let open = true;
      let bound = false;
      socket.bind(0, link.localAddress, () => {
        if (!open) return;
        bound = true;
        requestAll();
        timer = setInterval(requestAll, 2000); // a request lasts five seconds
      });
      return {
        request: (id) => bound && request(id),
        close() {
          open = false;
          clearInterval(timer);
          socket.close();
        },
      };
    }
    /** A collection of meters, about 20 times a second, until the returned function is called. */
    function collect(id, spec, onPayload) {
      collections.set(id, { spec, heard: false, onPayload });
      if (metering) metering.request(id);
      else metering = openMeters();
      return () => {
        collections.delete(id);
        if (collections.size) return;
        metering?.close();
        metering = null;
      };
    }

    const session = {
      desk: DESK,
      identity: Object.fromEntries(Object.keys(IDENTITY).map((field, i) => [field, String(identity[i] ?? '')])),
      pollScenes: true, // adding a scene to the show reports nothing
      get locked() {
        return facts.get(TCP_LOCK) === true;
      },
      close: link.close,
      /** All values in one answer; a desk that gives a node none is asked for each parameter. */
      async sync(list) {
        const paths = (await Promise.all(list.map(pathOf))).filter(Boolean);
        if ((await link.readAll()) < paths.length) await Promise.all(paths.map((path) => link.read(path)));
        await Promise.all([TCP_LOCK, ...LIB].map((path) => link.read(path)));
      },
      async define(param, { fresh = false } = {}) {
        if (fresh) {
          // Read-only is no fixed property: a gain is read-only while its channel has no preamp.
          link.forget(nodeOf(param));
          known.delete(param);
        }
        const path = await pathOf(param);
        const def = path && (await link.define(writeTo(path)));
        return def ? schemaOf(def) : null;
      },
      async read(param) {
        const path = await pathOf(param);
        return path ? link.read(path) : undefined;
      },
      async write(param, value) {
        const path = await pathOf(param);
        const got = await link.write(writeTo(path), value);
        return writeTo(path) === path ? got : link.read(path);
      },
      async detail(strip) {
        const found = new Map();
        const walk = async (path) => {
          await Promise.all(
            [...(await link.children(path))].map(([name, def]) => {
              const child = `${path}/${name}`;
              if (def.type === 'node') return path === '/io' ? null : walk(child); // the inputs' switch, not every socket
              const param = nameOf(child);
              if (!param || !inDetail(param)) return null;
              known.set(param, child);
              return link.define(writeTo(child)).then((d) => found.set(param, schemaOf(d ?? def)));
            }),
          );
        };
        await walk(nodeOfStrip(strip));
        return found;
      },
      /** The scene list is an enum's items, so it is asked for as a definition. */
      async scenes() {
        link.forget('/$ctl/lib');
        const list = (await link.define(LIB[0]))?.items?.map(([name], i) => ({ index: i + 1, name })) ?? [];
        const [index, , show] = await Promise.all(LIB.slice(1).map((path) => link.read(path)));
        return { show: show ?? '', index: index || null, list };
      },
      async recall(index) {
        if (!facts.get(LIB[3])) throw fail('busy', 'no show is open on the desk');
        if ((await link.write('/$ctl/lib/$actionidx', index)) !== index) throw fail('failed', 'the desk did not take the scene number');
        await link.write('/$ctl/lib/$action', 'GO');
      },
      meters: (onLevels) => collect(METER_ID, METER_SPEC, (payload) => onLevels([...readMeters(payload, (kind, n, processor) => shapes.get(`/${kind}/${n}/${processor}/mdl`))])),
      effectMeters: (onLevels) => collect(EFFECT_ID, EFFECT_SPEC, (payload) => onLevels([...readEffectMeters(payload, (n) => shapes.get(`/fx/${n}/mdl`))])),
      spectrum: (onFrame) => collect(SPECTRUM_ID, SPECTRUM_SPEC, (payload) => payload.length >= DESK.rta.bands * 2 && onFrame(spectrumFrame(DESK.rta.bands, (i) => payload.readInt16BE(i * 2)))),
    };
    return session;
  },
};
