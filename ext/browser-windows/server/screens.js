/**
 * Native display detection, used when no Chromium browser is installed to report `Emulation.getScreenInfos`.
 * The parsers are pure and exported for tests.
 */
import { execFileAsync } from './util.js';

// Used when the configured output browser is Safari/Firefox and no Chromium browser is installed
// to report `Emulation.getScreenInfos`. The parsers are pure and exported for tests.

/** Parse the JSON emitted by the macOS JXA or Windows PowerShell probe. */
export function parseScreensJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? '').trim());
    const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    return list.flatMap((screen) => {
      if (!screen) return [];
      const width = Number(screen.width);
      const height = Number(screen.height);
      if (!(width > 0 && height > 0)) return [];
      const left = Number(screen.left) || 0;
      const top = Number(screen.top) || 0;
      const availLeft = Number(screen.availLeft);
      const availTop = Number(screen.availTop);
      const availWidth = Number(screen.availWidth);
      const availHeight = Number(screen.availHeight);
      return [
        {
          label: String(screen.label ?? ''),
          left,
          top,
          width,
          height,
          availLeft: Number.isFinite(availLeft) ? availLeft : left,
          availTop: Number.isFinite(availTop) ? availTop : top,
          availWidth: availWidth > 0 ? availWidth : width,
          availHeight: availHeight > 0 ? availHeight : height,
          isPrimary: !!screen.isPrimary,
          isInternal: !!screen.isInternal,
          devicePixelRatio: Number(screen.devicePixelRatio) || 1,
        },
      ];
    });
  } catch {
    return [];
  }
}

/** Parse `xrandr --query` connected outputs into screen records. */
export function parseXrandr(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(line.trim());
    if (!m) continue;
    const [, label, primary, rawWidth, rawHeight, rawLeft, rawTop] = m;
    const width = Number(rawWidth);
    const height = Number(rawHeight);
    const left = Number(rawLeft);
    const top = Number(rawTop);
    out.push({
      label,
      left,
      top,
      width,
      height,
      availLeft: left,
      availTop: top,
      availWidth: width,
      availHeight: height,
      isPrimary: !!primary,
      isInternal: /^(eDP|LVDS|DSI)/i.test(label),
      devicePixelRatio: 1,
    });
  }
  return out;
}

const MAC_SCREENS_SCRIPT = `ObjC.import('AppKit')
ObjC.import('CoreGraphics')
const screens = $.NSScreen.screens
const primary = screens.objectAtIndex(0)
const primaryH = primary.frame.size.height
const out = []
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i)
  const f = s.frame
  const v = s.visibleFrame
  const id = s.deviceDescription.objectForKey('NSScreenNumber').js
  out.push({
    label: ObjC.unwrap(s.localizedName),
    left: f.origin.x,
    top: primaryH - (f.origin.y + f.size.height),
    width: f.size.width,
    height: f.size.height,
    availLeft: v.origin.x,
    availTop: primaryH - (v.origin.y + v.size.height),
    availWidth: v.size.width,
    availHeight: v.size.height,
    devicePixelRatio: s.backingScaleFactor,
    isPrimary: i === 0,
    isInternal: $.CGDisplayIsBuiltin(id) !== 0,
  })
}
JSON.stringify(out)`;

const WINDOWS_SCREENS_SCRIPT = `Add-Type -AssemblyName System.Windows.Forms
$screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  @{
    label = $_.DeviceName
    left = $_.Bounds.X
    top = $_.Bounds.Y
    width = $_.Bounds.Width
    height = $_.Bounds.Height
    availLeft = $_.WorkingArea.X
    availTop = $_.WorkingArea.Y
    availWidth = $_.WorkingArea.Width
    availHeight = $_.WorkingArea.Height
    isPrimary = $_.Primary
    isInternal = $false
  }
})
ConvertTo-Json -InputObject $screens -Compress -Depth 3`;

/** This machine's displays from the OS (no Chromium browser required). */
export async function nativeScreens(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', MAC_SCREENS_SCRIPT], { timeout: 6000 });
      return parseScreensJson(stdout);
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCREENS_SCRIPT],
        { timeout: 6000 },
      );
      return parseScreensJson(stdout);
    }
    if (platform === 'linux') {
      const { stdout } = await execFileAsync('xrandr', ['--query'], { timeout: 5000 });
      return parseXrandr(stdout);
    }
  } catch {
    /* no OS probe available: the panel keeps its saved display records */
  }
  return [];
}
