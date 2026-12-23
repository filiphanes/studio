/**
 * The stage screen: what the musicians and singers read (from LenVerse's song module). The whole song runs down the
 * screen from the verse on air, which is white; the verses after it are grey, each under its name, and □ is the end.
 * Under them the show clock and, with ?until=HH:MM, the time left to it.
 *
 * It follows the song that is loaded (`lyrics/current`), so a song can be read before its first verse is taken.
 * BLANK hides the audience's screen only: here the words stay, with a mark that the audience does not see them.
 */
import { BusClient } from '/bus-client.js';
import { h, injectCss } from '/ui-kit.js';
import { firstIndex } from './follow.js';

const CSS = `
html, body { margin:0; height:100%; background:#000; color:#aaa; overflow:hidden; }
body { font-family:var(--stage-font, Arial, sans-serif); font-size:calc(var(--size, 5) * 1vw); }
.stg-song { box-sizing:border-box; height:100vh; overflow:hidden; padding:1vw 2vw 100vh; }
.stg-verse { min-height:3em; padding-bottom:.6em; text-align:center; line-height:1.05; white-space:pre-line; text-wrap:balance; }
.stg-verse.live { color:#fff; }
.stg-name { display:block; width:30%; margin:0 auto .5em; background:#ff1c71; color:#000; font-size:.4em; font-weight:700; line-height:1.3; text-transform:uppercase; }
.stg-name:empty { display:none; }
.stg-end { text-align:center; }
.stg-bar { position:fixed; inset:auto 0 0; display:flex; justify-content:space-between; align-items:center; padding:.1em .4em; background:#000; font-size:max(4vw, 24px); font-variant-numeric:tabular-nums; }
.stg-bar time:empty { visibility:hidden; }
.stg-hidden { color:#f59e0b; }
.stg-hidden svg { display:block; width:1em; height:1em; }
.stg-hidden[hidden] { display:none; }
`;

const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/><path d="M4 4l16 16"/></svg>';

/**
 * Which song the screen shows: the loaded one, except while another is still on air, which stays (`shown`) until it is
 * off.
 */
export function songToShow(shown, loaded, live) {
  const onAir = live?.index > 0 && live.path !== loaded?.path;
  return onAir && shown?.path === live.path ? shown : (loaded ?? null);
}

/** The time left to a time of day "HH:MM" → "H:MM:SS" ("" once it has passed). */
export function timeLeft(until, now) {
  const [, hours, minutes] = /^(\d{1,2}):(\d{2})$/.exec(until ?? '') ?? [];
  if (hours == null) return '';
  const day = new Date(now);
  const s = Math.ceil((new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(hours), Number(minutes)).getTime() - now) / 1000);
  if (!(s > 0)) return '';
  const two = (n) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

export function stageScreen(root, { bus = new BusClient(), query = new URLSearchParams(location.search) } = {}) {
  injectCss('lyr-stage-screen', CSS);
  if (query.get('font')) document.documentElement.style.setProperty('--stage-font', query.get('font'));
  if (Number(query.get('size')) > 0) document.documentElement.style.setProperty('--size', query.get('size'));

  const song = h('main', { class: 'stg-song' });
  const clock = h('time', { class: 'stg-clock' });
  const left = h('time', { class: 'stg-left' });
  const hidden = h('span', { class: 'stg-hidden', hidden: true });
  hidden.innerHTML = EYE_OFF;
  root.append(song, h('div', { class: 'stg-bar' }, clock, hidden, left));

  let loaded = null; // lyrics/current
  let live = null; // lyrics/live
  let shown = null; // the song on the screen

  /** The verse on air is white and at the top; before the first one the song stands at its start. */
  const follow = (smooth) => {
    const index = shown && live?.path === shown.path && live.index > 0 ? live.index - firstIndex(shown.sections) : -1; // its place in the song
    [...song.children].forEach((el, i) => el.classList.toggle('live', i === index));
    const at = song.children[Math.max(0, index)];
    const calm = !smooth || matchMedia('(prefers-reduced-motion: reduce)').matches;
    song.scrollTo({ top: at ? at.offsetTop - song.children[0].offsetTop : 0, behavior: calm ? 'instant' : 'smooth' });
    hidden.hidden = !(live?.blank && live.index > 0);
  };
  const update = () => {
    const next = songToShow(shown, loaded, live);
    const changed = next !== shown;
    if (changed) {
      shown = next;
      const verses = (shown?.sections ?? []).map((s) => h('section', { class: 'stg-verse' }, h('span', { class: 'stg-name' }, s.name), s.text));
      song.replaceChildren(...verses, ...(verses.length ? [h('section', { class: 'stg-end' }, '□')] : []));
    }
    follow(!changed);
  };
  const tick = () => {
    const now = bus.now();
    clock.textContent = new Date(now).toTimeString().slice(0, 5);
    left.textContent = timeLeft(query.get('until'), now);
  };

  bus.kv.watch('lyrics/current', (_key, value) => ((loaded = value ?? null), update()));
  bus.kv.watch('lyrics/live', (_key, value) => value && ((live = value), update())); // a lost record never empties the screen
  addEventListener('resize', () => follow(false));
  tick();
  setInterval(tick, 500);
  bus.connect();
}
