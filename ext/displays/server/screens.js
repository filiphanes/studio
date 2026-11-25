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
    return list
      .filter((screen) => screen && Number(screen.width) > 0 && Number(screen.height) > 0)
      .map((screen) => ({
        label: String(screen.label ?? ''),
        left: Number(screen.left) || 0,
        top: Number(screen.top) || 0,
        width: Number(screen.width),
        height: Number(screen.height),
        availLeft: Number.isFinite(Number(screen.availLeft)) ? Number(screen.availLeft) : Number(screen.left) || 0,
        availTop: Number.isFinite(Number(screen.availTop)) ? Number(screen.availTop) : Number(screen.top) || 0,
        availWidth: Number(screen.availWidth) > 0 ? Number(screen.availWidth) : Number(screen.width),
        availHeight: Number(screen.availHeight) > 0 ? Number(screen.availHeight) : Number(screen.height),
        isPrimary: !!screen.isPrimary,
        isInternal: !!screen.isInternal,
        devicePixelRatio: Number(screen.devicePixelRatio) || 1,
      }));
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
    const [, label, primary, width, height, left, top] = m;
    out.push({
      label,
      left: Number(left),
      top: Number(top),
      width: Number(width),
      height: Number(height),
      availLeft: Number(left),
      availTop: Number(top),
      availWidth: Number(width),
      availHeight: Number(height),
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

/** The hub machine's displays from the OS (no Chromium browser required). */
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
