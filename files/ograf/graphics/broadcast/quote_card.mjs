// ===============================================================
// quote_card.mjs — QUOTE CARD (broadcast pack)
//
// A quotation, its attribution and an optional portrait: full screen
// over a background colour, or a lower panel inside the title-safe area.
// ===============================================================
import BroadcastGraphic from '../_broadcast.mjs';

const CSS = `
  .qc { position: absolute; inset: 0; }
  .qc-bg { position: absolute; inset: 0; background: var(--qc-bg, var(--ograf-bg-color, #111)); }
  .qc-lower .qc-bg { display: none; }
  .qc-bg.bc-in { animation: qcFade 400ms linear both; }
  .qc-bg.bc-out { animation: qcFadeOut 400ms linear both; }
  .qc-frame { align-items: center; justify-content: center; }
  .qc-lower .qc-frame { align-items: flex-end; }
  .qc-card { display: flex; align-items: center; gap: 3vw; max-width: 74vw; }
  .qc-lower .qc-card { width: 100%; max-width: none; gap: 1.6vw; padding: 1.2vw 1.8vw; box-sizing: border-box;
                       background: var(--ograf-bg-color, #111); box-shadow: inset 0 .3vw 0 var(--qc-accent, #e8a317); }
  .qc-lower .qc-card.bc-in { animation: qcRise 500ms var(--bc-ease) both; }
  .qc-lower .qc-card.bc-out { animation: qcFadeOut 400ms linear both; }
  .qc-photo { flex: 0 0 auto; width: 14vw; height: 14vw; border-radius: 50%; background-size: cover;
              background-position: center; box-shadow: 0 0 0 .3vw var(--qc-accent, #e8a317); }
  .qc-lower .qc-photo { width: 6.5vw; height: 6.5vw; box-shadow: 0 0 0 .2vw var(--qc-accent, #e8a317); }
  .qc-body { min-width: 0; }
  .qc-mark { font-size: 9vw; line-height: .7; height: 4.6vw; font-family: Georgia, 'Times New Roman', serif;
             color: var(--qc-accent, #e8a317); }
  .qc-lower .qc-mark { display: none; }
  .qc-text { font-size: 3vw; line-height: 1.25; font-weight: 600; color: var(--ograf-h1-color, #fff); white-space: pre-line; }
  .qc-lower .qc-text { font-size: 1.75vw; }
  .qc-who { margin-top: 1.6vw; font-size: 1.6vw; line-height: 1.3; }
  .qc-lower .qc-who { margin-top: .6vw; font-size: 1.25vw; }
  .qc-name { font-weight: 800; color: var(--qc-accent, #e8a317); }
  .qc-role { color: var(--ograf-h2-color, #ccc); }
  .qc-role:not(:empty)::before { content: ' \\2014  '; }
  .qc-card .bc-in { animation: qcRise 600ms var(--bc-ease) both; }
  .qc-card .qc-photo.bc-in { animation: qcPop 600ms var(--bc-ease) both; }
  .qc-card .bc-out { animation: qcFadeOut 400ms linear both; }
  @keyframes qcFade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes qcFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes qcRise { from { opacity: 0; transform: translateY(1vw); } to { opacity: 1; transform: none; } }
  @keyframes qcPop { from { opacity: 0; transform: scale(.85); } to { opacity: 1; transform: none; } }
`;

const HTML = `
  <div class="qc">
    <div class="qc-bg" data-in="0" data-out="200"></div>
    <div class="bc-frame qc-frame">
      <div class="qc-card bc-font" data-in="0" data-out="0">
        <div class="qc-photo" data-in="200" data-out="0"></div>
        <div class="qc-body">
          <div class="qc-mark" data-in="200" data-out="0">“</div>
          <div class="qc-text" data-in="400" data-out="0"></div>
          <div class="qc-who" data-in="600" data-out="0"><span class="qc-name"></span><span class="qc-role"></span></div>
        </div>
      </div>
    </div>
  </div>`;

class Graphic extends BroadcastGraphic {
  constructor() {
    super('quote_card', CSS, HTML);
    this.inMs = 1200;
    this.outMs = 600;
  }

  render() {
    const root = this.q('.qc');
    if (!root) return;
    this.safeArea('safeArea', 5);
    root.classList.toggle('qc-lower', this.str('layout', 'full') === 'lower');
    const bg = this.str('background', '');
    if (bg) root.style.setProperty('--qc-bg', bg); else root.style.removeProperty('--qc-bg');
    root.style.setProperty('--qc-accent', this.str('accent', '#e8a317'));
    const image = this.str('image', '');
    const photo = this.q('.qc-photo');
    photo.style.backgroundImage = this.cssUrl(image);
    photo.classList.toggle('bc-hide', !image);
    this.q('.qc-text').textContent = this.str('quote', '');
    this.q('.qc-name').textContent = this.str('attribution', '');
    this.q('.qc-role').textContent = this.str('role', '');
  }
}

export default Graphic;
