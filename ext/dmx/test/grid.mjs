/**
 * What the grid of values of DMX Output shows, for the browser tests: the grid is a canvas, so its cells are read from what
 * is painted into them. Call `watchGrid` while the output is dark (or before the grid is opened): a cell counts as empty
 * until it is painted.
 */

/** Record the paints of the page's grids from now on. */
export const watchGrid = (page) =>
  page.eval(`(() => {
    const P = CanvasRenderingContext2D.prototype;
    const { fillRect, fillText } = P;
    window.gridDark = 0; // paints after which the first 10 channels show nothing
    const cellAt = (cv, x, y) => {
      if (!cv.classList.contains('dmx-out-grid')) return null;
      cv.cells ??= Array.from({ length: 512 }, () => ({ text: '', sel: false, first: false }));
      return cv.cells[Math.floor((y / cv.height) * 16) * 32 + Math.floor((x / cv.width) * 32)];
    };
    P.fillRect = function (x, y, w, h) {
      const cv = this.canvas;
      const cell = cellAt(cv, x + 1, y + 1);
      if (cell && h > cv.height / 32 && y % (cv.height / 16) < 1) {
        const whole = w > cv.width / 64;
        if (whole && this.globalAlpha === 1) {
          Object.assign(cell, { text: '', sel: false, first: false });
          if (!cv.painted) queueMicrotask(() => ((cv.painted = false), cv.cells.slice(0, 10).some((c) => c.text) || window.gridDark++));
          cv.painted = true;
        } else if (whole && this.globalAlpha < 0.5) cell.sel = true;
        else if (!whole) cell.first = true;
      }
      return fillRect.call(this, x, y, w, h);
    };
    P.fillText = function (text, x, y) {
      const cell = cellAt(this.canvas, x, y);
      if (cell) cell.text = text;
      return fillText.call(this, text, x, y);
    };
  })()`);

/** The 512 cells of the grid shown, [{ text, sel, first }] (no grid: none). */
export const gridCells = (page) => page.eval(`document.querySelector('.dmx-out-grid')?.cells ?? []`);

/** Their values from channel 1 to `n`. */
export const gridValues = async (page, n = 512) => Array.from({ length: n }, ((cells) => (_, i) => Number(cells[i]?.text) || 0)(await gridCells(page)));

/** The middle of a channel's cell on the page: [x, y]. */
export const cellAt = (page, ch) =>
  page.eval(`(() => { const r = document.querySelector('.dmx-out-grid').getBoundingClientRect(); return [r.x + ((${(ch - 1) % 32} + 0.5) * r.width) / 32, r.y + ((${Math.floor((ch - 1) / 32)} + 0.5) * r.height) / 16]; })()`);
