/**
 * Behringer WING, by its native protocol over TCP (link.js, codec.js), written from "WING Remote Protocols" V3.0.5-1. The desk describes
 * its own parameters, so ranges, choices and a processor's parameters are asked for, never listed here.
 */
import dgram from 'node:dgram';
import { fail } from '@studio/codes';
import { MAKES, OFF_DB, spectrumFrame, stripOf } from '../lib/model.js';
import { METERS, meterPayload, meterRenewal, meterRequest, parseDiscovery } from './wing-codec.js';
import { connect } from './wing-link.js';
import { DESK, EFFECT_SPEC, METER_SPEC, SPECTRUM_SPEC, inDetail, nodeOf, nodeOfStrip, paramOf, readEffectMeters, readMeters, schemaOf, wordsOf } from './wing-tree.js';

/** The id of the first meter report; each other one has the next. */
const METER_ID = 0x57494e47;
const LIB = ['$scenes', '$actidx', '$active', '$actshow'].map((leaf) => `/$ctl/lib/${leaf}`);
const IDENTITY = { name: '/$syscfg/consolename', model: '/$syscfg/$cnsmdl', firmware: '/$syscfg/$firmware', serial: '/$syscfg/$serial' };
const TCP_LOCK = '/$syscfg/tcplock';
/** What says whether a strip is silent: `$mute` for a mute group, and a DCA, muted or down, only as the level that is left, `$fdr`. */
const SILENCE = /^\/((?:ch|aux|bus|main|mtx)\/\d+)\/(\$mute|\$fdr|fdr)$/;
/** A change of these gives the processor or input other parameters (its model, its source, the delay's unit). */
const RESHAPES = /\/(mdl|dlymode|altsrc|conn\/\w+)$/;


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
    const silence = new Map(); // strip → what SILENCE names, by its name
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
        const [, strip, leaf] = SILENCE.exec(path) ?? [];
        if (strip) {
          const held = { ...silence.get(strip), [leaf]: value };
          silence.set(strip, held);
          onReport(`${strip}/silenced`, held.$mute === true || (held.$fdr <= OFF_DB && held.fdr > OFF_DB));
          if (leaf === '$mute') return;
        }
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
    /**
     * Where a name or color has to go to be shown. A channel or aux with `clink`, the desk's default, shows those of its source,
     * so they are changed there. Without a source that has a name of its own, the strip is freed from it and keeps the rest.
     */
    async function shownBy(path) {
      const [, strip, leaf] = /^(\/(?:ch|aux)\/\d+)\/(name|col)$/.exec(path) ?? [];
      if (!strip || !(await link.read(`${strip}/clink`))) return path;
      const alt = (await link.read(`${strip}/in/set/altsrc`)) ? 'alt' : '';
      const [group, input] = await Promise.all(['grp', 'in'].map((field) => link.read(`${strip}/in/conn/${alt}${field}`)));
      const source = `/io/in/${group}/${input}/${leaf}`;
      if (await link.define(source)) return source;
      for (const own of ['name', 'col', 'icon']) if (own !== leaf) await link.write(`${strip}/${own}`, await link.read(`${strip}/$${own}`));
      await link.write(`${strip}/clink`, false);
      return path;
    }

    const identity = await Promise.all(Object.values(IDENTITY).map((path) => link.read(path)));
    if (identity.every((v) => v === undefined)) {
      link.close('this is not a WING');
      throw new Error('this is not a WING');
    }
    await link.read(TCP_LOCK);

    // The desk keeps one report for each connection, and a new request replaces it. So everything wanted is one report, asked for
    // anew under another id when that changes: what is still on its way in the old order is not read as the new one.
    const collections = new Map(); // spec → onPayload, in the order of the report
    let report = METER_ID;
    let metering = null;
    function openMeters() {
      const socket = dgram.createSocket(link.localAddress.includes(':') ? 'udp6' : 'udp4');
      let timer = null;
      let heard = false;
      let bound = false;
      let open = true;
      const request = () => {
        link.send(METERS, heard ? meterRenewal(report) : meterRequest(socket.address().port, report, [...collections.keys()].flat()));
        heard = false;
      };
      socket.on('error', (err) => warn(`meters: ${err.message}`));
      socket.on('message', (msg, from) => {
        const payload = from.address === link.remoteAddress && meterPayload(msg, report);
        if (!payload) return;
        heard = true;
        let at = 0;
        for (const [spec, onPayload] of collections) onPayload(payload.subarray(at, (at += wordsOf(spec) * 2)));
      });
      socket.bind(0, link.localAddress, () => {
        if (!open) return;
        bound = true;
        request();
        timer = setInterval(request, 2000); // a request lasts five seconds
      });
      return {
        renew() {
          report = (report + 1) >>> 0;
          heard = false;
          if (bound) request();
        },
        close() {
          open = false;
          clearInterval(timer);
          socket.close();
        },
      };
    }
    /** Meters, about 20 times a second, until the returned function is called. */
    function collect(spec, onPayload) {
      collections.set(spec, onPayload);
      if (metering) metering.renew();
      else metering = openMeters();
      return () => {
        collections.delete(spec);
        if (collections.size) return metering?.renew();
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
        const got = await link.write(await shownBy(writeTo(path)), value);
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
      meters: (onLevels) => collect(METER_SPEC, (payload) => onLevels([...readMeters(payload, (kind, n, processor) => shapes.get(`/${kind}/${n}/${processor}/mdl`))])),
      effectMeters: (onLevels) => collect(EFFECT_SPEC, (payload) => onLevels([...readEffectMeters(payload, (n) => shapes.get(`/fx/${n}/mdl`))])),
      spectrum: (onFrame) => collect(SPECTRUM_SPEC, (payload) => payload.length >= DESK.rta.bands * 2 && onFrame(spectrumFrame(DESK.rta.bands, (i) => payload.readInt16BE(i * 2)))),
    };
    return session;
  },
};
