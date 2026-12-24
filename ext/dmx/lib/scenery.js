/**
 * What stands on the stage beside the lights (pure): the records `dmx/scenery/<id>` of the Stage panel's 3D view.
 *
 * A piece has a `shape`, a `size` in metres (x wide, y deep, z high), a `color`, and a `position` and `rotation` like a
 * fixture's. Its position is the middle of its underside. A platform and a wall are both a box: PIECES only says what a
 * new one starts as, so another kind of box is another line here.
 */
import { incrementName } from './patch-math.js';

/** What the Stage panel offers to add. `z`: the height of a new one's underside (the floor when left out). */
export const PIECES = {
  platform: { shape: 'box', size: { x: 6, y: 4, z: 0.6 }, color: '#b9b6b0' },
  wall: { shape: 'box', size: { x: 6, y: 0.2, z: 4 }, color: '#c0c0c0' },
  truss: { shape: 'truss', size: { x: 6, y: 0.3, z: 0.3 }, color: '#dfe3e8', z: 4.5 }, // a fixture at 4 m, the default, hangs under it
  screen: { shape: 'screen', size: { x: 4, y: 0.1, z: 2.25 }, color: '#2f5fc4', z: 1 },
  person: { shape: 'person', size: { x: 0.5, y: 0.35, z: 1.75 }, color: '#c9c4be' },
};
const FALLBACK = { x: 1, y: 1, z: 1 };

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const vec = (v, d) => ({ x: num(v?.x, d), y: num(v?.y, d), z: num(v?.z, d) });

/** A name no other piece has: "Truss", "Truss 2". */
function freeName(name, records) {
  const taken = new Set([...records].map((r) => r.name));
  let free = name;
  while (taken.has(free)) free = incrementName(free);
  return free;
}

/** The record of a new piece at a point of the floor. `records`: the pieces there are. */
export function newPiece(piece, name, { x, y }, records) {
  const { shape, size, color, z = 0 } = PIECES[piece];
  return { name: freeName(name, records), shape, color, size: { ...size }, position: { x, y, z }, rotation: { x: 0, y: 0, z: 0 } };
}

/** A copy that continues the piece on its right, as decks and trusses are joined. */
export function pieceBeside(record, records) {
  const { size, position, rotation } = placeOf(record);
  const turn = (rotation.z * Math.PI) / 180;
  const cm = (v) => Math.max(-100, Math.min(100, Math.round(v * 100) / 100)) || 0;
  return { ...record, name: freeName(record.name, records), position: { x: cm(position.x + Math.cos(turn) * size.x), y: cm(position.y + Math.sin(turn) * size.x), z: position.z } };
}

/** A record's numbers, whatever it leaves out. */
export function placeOf(record) {
  return { size: { x: num(record.size?.x, FALLBACK.x), y: num(record.size?.y, FALLBACK.y), z: num(record.size?.z, FALLBACK.z) }, position: vec(record.position, 0), rotation: vec(record.rotation, 0) };
}
