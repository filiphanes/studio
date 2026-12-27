/**
 * The audio backend: every mixing desk of the show, connected at once. A desk is a record `channel/audio/<desk>` { name, order, type,
 * address } that an operator makes; what it has and does is under `audio/<desk>/…`, and one of desk.js keeps it. A desk that is
 * slow, away or taken off the show is nothing to the others: each has its own connection, and its sets their own queue.
 *
 * Here is only what is not of one desk:
 *
 *   request audio/@discover          { address }, { network: true } or { here: true } → { desks } that answer: one host, every network
 *                                    this machine is on, which only an operator's press may ask for, or the mixes of this hub alone
 *           audio/@schema            { address } → the JSON Schema of one parameter, for the cue editor
 *           audio/@scenes, @presets, @strips     { q, value: { channel } } → what a text field completes, on the desk the value names
 *   command audio/@command/…         { channel } says which desk; without it, the first
 *   config  config/audio/presets/<id> { name, desk, values }: settings of a strip (lib/parts.js), for any desk
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from '@studio/codes';
import { createDesk } from './desk.js';
import { DRIVERS } from './drivers/index.js';
import { RACK, detailed, ofDesk, stripLabel } from './lib/model.js';
import { PRESETS } from './lib/parts.js';

/** `host[:port]` as { host, port }, or null; `port` is the one of the desk's driver. */
export function parseAddress(address, port) {
  const m = /^\s*([A-Za-z0-9.-]+)(?::(\d{1,5}))?\s*$/.exec(address ?? '');
  const at = Number(m?.[2] ?? port);
  return m && at > 0 && at < 65536 ? { host: m[1], port: at } : null;
}

/** Where a driver's desk is, from what the operator typed, or null. */
const targetOf = (driver, address) => (driver.target ? driver.target(address) : parseAddress(address, driver.port));

/** The IPv4 broadcast address of every network this machine is on: a show machine has several. */
export function broadcastAddresses(interfaces = os.networkInterfaces()) {
  const out = new Set();
  for (const { family, internal, address, netmask } of Object.values(interfaces).flat())
    if (family === 'IPv4' && !internal) {
      const mask = netmask.split('.').map(Number);
      out.add(address.split('.').map((part, i) => (Number(part) & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  return [...out];
}

export async function activate({ bus, kv, params, commands, log, warn }) {
  const records = new Map(); // id → its record
  const desks = new Map(); // id → its desk (desk.js)

  // ── the desks ──

  /** Where a record's desk is; it throws for one no desk can be at, or where another record's is. */
  function placeOf(id, { type, address }) {
    const driver = DRIVERS.find((d) => d.type === type);
    const target = driver && targetOf(driver, address);
    if (!target) throw fail('invalid', driver ? 'the address is not valid' : `there is no driver for ${type}`);
    const at = JSON.stringify(target);
    const other = [...records].find(([one, record]) => one !== id && record.type === type && JSON.stringify(targetOf(driver, record.address)) === at);
    if (other) throw fail('exists', `${other[1].name} is this desk already`);
    return { driver, target };
  }
  async function onDesk(id, record) {
    if (!record) {
      records.delete(id);
      await desks.get(id)?.stop();
      return void desks.delete(id);
    }
    const { driver, target } = placeOf(id, record);
    records.set(id, record);
    if (!desks.has(id)) desks.set(id, createDesk(id, { bus, kv, params, log, warn }));
    await desks.get(id).use(record, driver, target);
  }

  /** As every panel lists them (ui-kit's channelPicker). */
  const inOrder = () => [...records].sort(([a, x], [b, y]) => (x.order ?? 1e9) - (y.order ?? 1e9) || (x.name ?? a).localeCompare(y.name ?? b)).map(([id]) => id);
  /** The desk a command or a search is for: the one it names, else the first. */
  function deskFor(arg) {
    const id = arg?.channel || inOrder()[0];
    const desk = desks.get(id);
    if (!desk) throw id ? fail('not-found', `there is no desk ${id}`) : fail('offline', 'no desk is set');
    return desk;
  }

  // ── sets ──

  params.lanes((key) => ofDesk(key)?.[0] ?? ''); // a desk that does not answer holds up no other
  const deskOf = (key) => {
    const [id, param] = ofDesk(key) ?? [];
    if (!desks.has(id)) throw fail('not-found', `there is no desk for ${key}`);
    return [desks.get(id), param];
  };
  params.on(
    'audio/**',
    (value, meta) => {
      if (meta.initial || meta.own) return; // what a desk said, or an earlier process heard: never sent back
      const [desk, param] = deskOf(meta.key);
      return desk.change(param, value, meta);
    },
    {
      check(value, { key, own, deleted }) {
        if (own || deleted) return;
        const [desk, param] = deskOf(key);
        return desk.check(param);
      },
    },
  );

  // ── requests ──

  const stopDiscover = bus.serve('audio/@discover', async (query) => {
    const { address, network, here } = query ?? {};
    if (!parseAddress(address, 1) && network !== true && here !== true) throw fail('invalid', 'expects { address }, { network: true } or { here: true }');
    if (here === true) return { desks: (await Promise.all(DRIVERS.map((driver) => driver.nearby?.({ bus, kv }) ?? []))).flat() };
    const found = new Map();
    const socket = dgram.createSocket('udp4');
    socket.on('error', (err) => warn(`discovery: ${err.message}`));
    socket.on('message', (msg, from) => {
      for (const driver of DRIVERS) {
        // The address it answered from is one that reaches it; the one it names may belong to its other network.
        const desk = driver.parseProbe?.(msg);
        if (desk) found.set(from.address, { ...desk, address: from.port === driver.port ? from.address : `${from.address}:${from.port}` });
      }
    });
    await new Promise((resolve) => socket.bind(0, resolve));
    const hosts = network === true ? broadcastAddresses() : [address];
    if (network === true) socket.setBroadcast(true);
    for (const { port, packet } of DRIVERS.flatMap((d) => d.probes ?? []))
      for (const to of hosts.map((host) => parseAddress(host, port))) socket.send(packet, to.port, to.host, (err) => err && warn(`discovery on ${to.host}: ${err.message}`));
    await delay(1000);
    socket.close();
    return { desks: [...found.values()] };
  });

  const stopSchema = bus.serve('audio/@schema', async (query) => {
    const address = String(query?.address ?? '');
    const [desk, param] = deskOf(address);
    const schema = await desk.schema(param);
    if (!schema) throw fail('not-found', `no definition of ${address}`);
    return { schema };
  });

  const presets = async () => [...(await kv.fetchAll(`${PRESETS}*`)).values()];
  /** Serves a text field's search: `list(desk)` → items { value, label? }, of the desk the edited value names. */
  const completes = (endpoint, list) =>
    bus.serve(endpoint, async (query) => {
      const q = String(query?.q ?? '').toLowerCase();
      return { items: (await list(deskFor(query?.value))).filter(({ value, label = '' }) => `${value} ${label}`.toLowerCase().includes(q)).slice(0, 50) };
    });
  const stopSearches = [
    completes('audio/@scenes', (desk) => (desk.get('scenes')?.list ?? []).map(({ name }) => ({ value: name }))),
    completes('audio/@presets', async () => (await presets()).map(({ name }) => ({ value: name })).sort((a, b) => a.value.localeCompare(b.value))),
    completes('audio/@strips', (desk) => detailed(desk.about).map(([kind, n]) => ({ value: `${kind}/${n}`, label: [stripLabel(kind, n), desk.get(`${kind}/${n}/${kind === RACK ? 'model' : 'name'}`)].filter(Boolean).join(' · ') }))),
  ];

  // ── commands ──

  const step = (by) => (arg) =>
    deskFor(arg).recall(({ index, list }, { min, max }) => {
      const order = list.length ? list.map((s) => s.index) : Array.from({ length: max - min + 1 }, (_, i) => min + i);
      if (index === undefined && by < 0) throw fail('not-found', 'no scene is active');
      const next = index === undefined ? order[0] : by > 0 ? order.find((i) => i > index) : order.findLast((i) => i < index);
      if (next === undefined) throw fail('not-found', `there is no ${by > 0 ? 'next' : 'previous'} scene`);
      return next;
    });

  await commands.registerAll({
    muteGroup: (arg) => deskFor(arg).mute('mgrp', arg.n, arg.mute),
    muteDca: (arg) => deskFor(arg).mute('dca', arg.n, arg.mute),
    sceneRecall: (arg) =>
      deskFor(arg).recall(({ list }, { min, max, names }) => {
        const { name, index } = arg ?? {};
        const found = name ? list.find((s) => s.name === name)?.index : names ? list.find((s) => s.index === index)?.index : index >= min && index <= max ? index : undefined;
        if (found === undefined) throw fail('not-found', `the desk has no scene ${name || index}`);
        return found;
      }),
    presetApply: async (arg) => {
      const desk = deskFor(arg);
      const { preset, strip } = arg;
      const found = (await presets()).find(({ name }) => name === preset);
      if (!found) throw fail('not-found', `there is no preset ${preset}`);
      const { set: count, refused } = await desk.apply(strip, found.values);
      if (refused.length) warn(`preset ${preset} on ${desk.name}, ${strip}: the desk did not take ${refused.join(', ')}`);
      if (refused.length && !count) throw fail('failed', `the desk took nothing of preset ${preset}`);
    },
    sceneNext: step(1),
    scenePrev: step(-1),
  });

  params.on('channel/audio/*', (record, { key }) => onDesk(key.split('/')[2], record));
  await params.start(); // brings up the desks

  return async () => {
    stopDiscover();
    stopSchema();
    for (const stop of stopSearches) stop();
    await Promise.all([...desks.values()].map((desk) => desk.stop()));
  };
}
