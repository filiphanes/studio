/**
 * LED processors of NovaStar (VX400, VX600, VX1000, … and most senders with a receiving-card network), each a record
 * `channel/novastar/<id>` { name, order, address } that an operator makes. What one says and takes is processor.js, under
 * `novastar/<id>/…`; how it is reached (Ethernet, USB, a serial port) is link.js.
 *
 *   command novastar/@command/…      { channel } says which processor; without it, the first
 *   request novastar/@discover       { network?: true, usb?: true } → { processors: [{ address, kind, model? }] }: only on an operator's press
 *           novastar/@arrangement    { file } → { cabinets } of a NovaLCT screen file (.scr), for the panel to edit
 *           novastar/@files          { q } → the cabinet files a text field completes
 *           novastar/@check          → what the Rundown's show check should say
 *   files   cabinets/*.rcfgx         settings of receiving cards      arrangements/*.scr   arrangements that were replaced, saved or opened
 */
import fs from 'node:fs/promises';
import { fail } from '@studio/codes';
import { problems } from './layout.js';
import { findNetwork, findUsb, nova, parseAddress } from './link.js';
import { modelName } from './models.js';
import { cabinetsOf, createProcessor } from './processor.js';

const ofProcessor = (key) => {
  const [, id, param, more] = key.split('/');
  return param && !more ? [id, param] : null;
};

export async function activate({ bus, params, commands, files, log, warn }) {
  const records = new Map(); // id → its record
  const processors = new Map(); // id → processor.js

  /** Where a record's processor is; it throws for an address none can be at, or where another record's is. */
  function placeOf(id, { address }) {
    const target = parseAddress(address);
    if (!target) throw fail('invalid', 'the address is not valid: an IP address, "usb", or a serial port such as COM4');
    const at = JSON.stringify(target);
    const other = [...records].find(([one, record]) => one !== id && JSON.stringify(parseAddress(record.address)) === at);
    if (other) throw fail('exists', `${other[1].name} is at this address already`);
    return target;
  }
  async function onRecord(record, { key }) {
    const id = key.split('/')[2];
    if (!record) {
      records.delete(id);
      await processors.get(id)?.stop();
      return void processors.delete(id);
    }
    const target = placeOf(id, record);
    records.set(id, record);
    if (!processors.has(id)) processors.set(id, createProcessor(id, { params, files, log, warn }));
    await processors.get(id).use(record, target);
  }

  const inOrder = () => [...records].sort(([a, x], [b, y]) => (x.order ?? 1e9) - (y.order ?? 1e9) || (x.name ?? a).localeCompare(y.name ?? b)).map(([id]) => id);
  function processorFor(arg) {
    const id = arg?.channel || inOrder()[0];
    const processor = processors.get(id);
    if (!processor) throw id ? fail('not-found', `there is no processor ${id}`) : fail('offline', 'no processor is set');
    return processor;
  }

  // ── sets ──

  params.lanes((key) => ofProcessor(key)?.[0] ?? ''); // one that does not answer holds up no other
  const ownerOf = (key) => {
    const [id, param] = ofProcessor(key) ?? [];
    if (!processors.has(id)) throw fail('not-found', `there is no processor for ${key}`);
    return [processors.get(id), param];
  };
  params.on(
    'novastar/**',
    (value, meta) => {
      if (meta.initial || meta.own) return; // what a processor said: never sent back
      const [processor, param] = ownerOf(meta.key);
      return processor.change(param, value, meta);
    },
    {
      check(value, { key, own, deleted }) {
        if (own || deleted) return;
        const [processor, param] = ownerOf(key);
        processor.checkSet(param, value);
      },
    },
  );

  // ── files and requests ──

  async function read(file) {
    try {
      return await fs.readFile(files.path(file));
    } catch (err) {
      throw fail('not-found', `there is no file ${file}: ${err.message}`);
    }
  }
  const stops = [
    bus.serve('novastar/@discover', async (query) => {
      if (query?.network !== true && query?.usb !== true) throw fail('invalid', 'expects { network: true } or { usb: true }');
      const found = await Promise.all([query.network === true ? findNetwork(warn).catch((err) => (warn(`search: ${err.message}`), [])) : [], query.usb === true ? findUsb(warn) : []]);
      return { processors: found.flat().map(({ model, ...at }) => ({ ...at, ...(model !== undefined && { model: modelName(model) }) })) };
    }),
    bus.serve('novastar/@arrangement', async (query) => {
      const bytes = await read(String(query?.file ?? ''));
      let cabinets;
      try {
        cabinets = cabinetsOf(nova.decodeScreenConfig(bytes).screens);
      } catch (err) {
        throw fail('invalid', `not a screen file of NovaLCT (.scr): ${err.message}`);
      }
      if (problems(cabinets).some(({ code }) => code === 'empty')) throw fail('invalid', 'the file has no cabinets');
      return { cabinets };
    }),
    bus.serve('novastar/@files', async (query) => {
      const q = String(query?.q ?? '').toLowerCase();
      const names = (await files.list('cabinets').catch(() => [])).map(({ name }) => name).filter((name) => /\.rcfgx$/i.test(name) && name.toLowerCase().includes(q));
      return { items: names.sort((a, b) => a.localeCompare(b)).slice(0, 50).map((value) => ({ value })) };
    }),
    bus.serve('novastar/@check', () => inOrder().flatMap((id) => processors.get(id)?.problems() ?? [])),
  ];

  // ── commands ──

  await commands.registerAll({
    read: (arg) => processorFor(arg).read(),
    send: (arg) => processorFor(arg).send(),
    save: (arg) => processorFor(arg).save(),
    check: (arg) => processorFor(arg).check(),
    backup: (arg) => processorFor(arg).backup(),
    identify: (arg) => processorFor(arg).identify(arg),
    preset: (arg) => processorFor(arg).preset(arg.n),
    copyCard: (arg) => processorFor(arg).copyCard(arg),
    async configure(arg) {
      const processor = processorFor(arg);
      if (!arg.all && !(arg.port && arg.card)) throw fail('invalid', 'expects a port and a card, or all: true');
      return processor.configure(await read(`cabinets/${arg.file}`), arg);
    },
  });

  params.on('channel/novastar/*', onRecord);
  await params.start(); // connects

  return async () => {
    for (const stop of stops) stop();
    await Promise.all([...processors.values()].map((processor) => processor.stop()));
  };
}
