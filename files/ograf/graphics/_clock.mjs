// ===============================================================
// _clock.mjs — the shared clock/timer engine
//
// The clock and timer graphics (time, time_tod, time_countdown,
// time_countup, time_to_tod, big_time, the big_time_* faces,
// utility_time_of_day, utility_sync and utility_speaker_timer) are
// thin subclasses of this class. It owns the face markup, the mode
// (time_of_day | to_time_of_day | countdown | countup), the skin
// (compact | big | speaker) and the optional pushed-time clock; all
// formatting, anchors and the repaint interval come from the runtime's
// shared startTimerFace(). A subclass supplies only its type and options.
// ===============================================================
import BaseGraphic from './_runtime.mjs';

// The speaker face carries both classes: the runtime's startTimerFace looks
// up `.ograf-time`, while the speaker skin styles and warns on `.st-time`.
const FACES = {
  compact: '<div class="ograf-card"><div class="ograf-h1 ograf-time">--:--:--</div></div>',
  big: '<div class="ograf-card"><div class="ograf-h1 ograf-time">--:--:--</div></div>',
  speaker: '<div class="st ograf-card"><div class="ograf-h1 st-time ograf-time">--:--</div></div>',
};

const SKIN_CSS = {
  compact: '.ograf-time { font-variant-numeric: tabular-nums; }',
  // `.ograf-card .ograf-time` (not just `.ograf-time`): the runtime appends its
  // BASE_CSS after the stage, so `.ograf-h1 { font-size: … }` would otherwise
  // override the big face's size.
  big: `.ograf-card .ograf-time { font-variant-numeric: tabular-nums;
                    font-size: clamp(var(--ograf-h1-size, 3vw), 12vw, 14vw); }`,
  speaker: `.st { display: flex; align-items: baseline; gap: .6vw; }
            .st-time { font-variant-numeric: tabular-nums; }`,
};

class ClockGraphic extends BaseGraphic {
  constructor(type, opts = {}) {
    super();
    this.type = type;
    this.__clockMode = opts.mode || null;
    this.__clockSkin = opts.skin === 'big' || opts.skin === 'speaker' ? opts.skin : 'compact';
    this.__clockSync = !!opts.sync;
    this.stage.innerHTML = `
      <style>${SKIN_CSS[this.__clockSkin]}</style>
      ${FACES[this.__clockSkin]}`;
  }

  // Fixed mode when the subclass names one; otherwise the timerType field.
  kind() {
    if (this.__clockMode) return this.__clockMode;
    const t = String(this.get('timerType', 'countdown'));
    if (t === 'time_of_day') return 'time_of_day';
    if (t === 'to_time_of_day') return 'to_time_of_day';
    if (t === 'countup') return 'countup';
    return 'countdown';
  }

  // utility_sync: the controller's pushed timestamp wins while it is valid.
  clock() {
    if (!this.__clockSync) return super.clock();
    const n = parseFloat(this.get('time', ''));
    return Number.isFinite(n) && n > 0 ? n : super.clock();
  }

  // Called by the runtime at the end of every timer-face paint.
  onTimerPaint(ms, kind) {
    if (this.__clockSkin !== 'speaker') return;
    const el = this.q('.st-time');
    if (!el) return;
    if (!(ms > 0)) { el.style.color = ''; return; }
    const num = (v) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const warnOne = num(this.get('warnOneTime', ''));
    const warnTwo = num(this.get('warnTwoTime', ''));
    if (warnTwo !== undefined && ms <= warnTwo) el.style.color = String(this.get('warnTwoColor', '#fb2e2e'));
    else if (warnOne !== undefined && ms <= warnOne) el.style.color = String(this.get('warnOneColor', '#f5b13a'));
    else el.style.color = '';
  }

  async playAction(p) {
    this.startTimerFace(this.kind());
    return super.playAction(p);
  }

  async updateAction(p) {
    await super.updateAction(p);
    if (this.__playing) this.startTimerFace(this.kind());
    return { statusCode: 200 };
  }

  async stopAction() {
    this.clearTicks();
    return super.stopAction();
  }
}

export default ClockGraphic;
