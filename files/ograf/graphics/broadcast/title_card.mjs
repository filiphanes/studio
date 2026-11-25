// ===============================================================
// title_card.mjs — TITLE CARD (broadcast pack)
//
// A full-screen title / chapter card: kicker, title and subtitle over a
// background colour or picture. Every duration and offset is a multiple
// of 200 ms — a whole number of frames at 25, 30, 50 and 60 fps — and the
// whole card is placed on the command's moment, so in and out land on
// the frame the command names. Transition "cut": on / off on the moment.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .tc { position: absolute; inset: 0; }
  .tc-bg { position: absolute; inset: 0; background: var(--tc-bg, var(--ograf-bg-color, #111)); overflow: hidden; }
  .tc-bg.bc-in { animation: tcFade 400ms linear both; }
  .tc-bg.bc-out { animation: tcFadeOut 400ms linear both; }
  .tc-img { position: absolute; inset: 0; background-size: cover; background-position: center; }
  .tc-dim { position: absolute; inset: 0; background: #000; opacity: var(--tc-dim, .4); }
  .tc-frame { align-items: center; justify-content: center; }
  .tc-text { display: flex; flex-direction: column; align-items: center; text-align: center; max-width: 80%; }
  .tc.tc-left .tc-frame { justify-content: flex-start; }
  .tc.tc-left .tc-text { align-items: flex-start; text-align: left; }
  .tc-kicker { font-size: 1.3vw; font-weight: 800; letter-spacing: .22em; text-transform: uppercase;
               color: var(--tc-accent, #e8a317); margin-bottom: 1vw; }
  .tc-title { font-size: 4.6vw; font-weight: 800; line-height: 1.05; color: var(--ograf-h1-color, #fff); }
  .tc-rule { width: 7vw; height: .3vw; background: var(--tc-accent, #e8a317); margin: 1.6vw 0 1.2vw; transform-origin: 50% 50%; }
  .tc.tc-left .tc-rule { transform-origin: 0 50%; }
  .tc-sub { font-size: 1.9vw; line-height: 1.25; color: var(--ograf-h2-color, #ccc); }
  .tc-kicker:empty, .tc-sub:empty { display: none; }
  .tc-text .bc-in { animation: tcRise 600ms var(--bc-ease) both; }
  .tc-text .tc-rule.bc-in { animation: tcRule 600ms var(--bc-ease) both; }
  .tc-text .bc-out { animation: tcFadeOut 400ms linear both; }
  @keyframes tcFade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes tcFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes tcRise { from { opacity: 0; transform: translateY(1.2vw); } to { opacity: 1; transform: none; } }
  @keyframes tcRule { from { transform: scaleX(0); } to { transform: none; } }
`;

const HTML = `
  <div class="tc">
    <div class="tc-bg" data-in="0" data-out="200"><div class="tc-img"></div><div class="tc-dim"></div></div>
    <div class="bc-frame tc-frame">
      <div class="tc-text bc-font">
        <div class="tc-kicker" data-in="200" data-out="0"></div>
        <div class="tc-title" data-in="400" data-out="0"></div>
        <div class="tc-rule" data-in="600" data-out="0"></div>
        <div class="tc-sub" data-in="600" data-out="0"></div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('title_card', CSS, HTML);
    this.inMs = 1200;
    this.outMs = 600;
    this.fadeMs = 200;
  }

  render() {
    const root = this.q('.tc');
    if (!root) return;
    this.cut = this.str('transition', 'dissolve') === 'cut';
    root.classList.toggle('tc-left', this.str('align', 'center') === 'left');
    const bg = this.str('background', '');
    if (bg) root.style.setProperty('--tc-bg', bg); else root.style.removeProperty('--tc-bg');
    root.style.setProperty('--tc-accent', this.str('accent', '#e8a317'));
    const image = this.str('image', '');
    this.q('.tc-img').style.backgroundImage = this.cssUrl(image);
    this.q('.tc-dim').classList.toggle('bc-hide', !image);
    root.style.setProperty('--tc-dim', String(this.num('dim', 40, 0, 90) / 100));
    this.q('.tc-kicker').textContent = this.str('kicker', '');
    this.q('.tc-title').textContent = this.str('title', '');
    this.q('.tc-sub').textContent = this.str('subtitle', '');
  }
}

export default Graphic;
