# Browser windows (output windows on the show's machines)

The **Browser windows** panel turns the monitors of the show's machines into show outputs without OBS. Each machine
that shows windows runs this extension, and it launches and supervises one full-screen browser window per output
configured for that machine (usually one per monitor; several windows can share a display). The plan is shared, so
the panel can be opened from any station:

```
http://<agent>:8080/panel.html?panel=browser-windows/windows
```

**One instance per machine.** The manifest says `"instances": "agent"`: every agent with the extension enabled (and
on its launch list, `config/agent/<name>`) runs its own instance, with no leader election (docs/MESH.md "Several
instances"). Each window names its **machine**, the agent whose machine shows it, and only that machine's instance
opens it. A machine that should show no windows leaves the extension off its launch list.

**Displays are detected per machine.** Each instance reads its machine's **real displays** and publishes them in
`browser-windows/<machine>/status#screens`. A Chromium output browser reports them over CDP
(`Emulation.getScreenInfos`); when Safari/Firefox is selected, the instance uses an installed Chromium browser just
for detection, or the OS probe (NSScreen on macOS, the Screen API on Windows, xrandr on Linux). The panel asks every
instance for a fresh read when it opens and when it becomes visible again — there is no Detect button — and shows
the displays of each window's machine as a compact select in its card (no layout map). No Web API permission is
needed, so the panel works from any station. When the station's own machine runs no instance, the panel falls back
to the Window Management API for that machine on a secure local page (`127.0.0.1`/`localhost`). Relative output URLs
resolve against the window's own agent (`STUDIO_HTTP_URL`, `http://127.0.0.1:<port>`), so the output pages are local
and secure on every machine.

- **Add window** → a new window goes to the station's machine (or the first machine that runs the extension) and
  defaults to the first **OGraf renderer output**, **Kiosk** mode, and an unused external monitor of that machine
  (not its built-in screen). Change the machine, output, display, mode (**Full screen**, **Kiosk**, **Window**) or
  browser in its card, or enter a custom URL, then press ▶. Another machine has other displays, so a window moved
  there takes that machine's default display, and it closes on the old machine. Browser lives on the window because
  not every window type will be a browser; placement is automatic. The card layout follows the Rundown Cue
  inspector: labelled fields, open/close/remove in the header. Registered output pages are the clean choice: they
  have no shell chrome. `/panel.html?panel=…` also works for a confidence/operator screen (the pane header is
  included), and a layout URL such as `/worship` opens the whole shell in that window.
- A window with **Auto** checked opens when its machine's agent starts — zero clicks on show day. There is no global
  switch: uncheck Auto on the windows that should wait. A new window, or one moved to another machine, opens on ▶ or
  **Start all**. The panel only configures; it can be closed. Start the agent from a login item/autostart in the
  user's GUI session, not from a system service/daemon (a daemon cannot open windows).
- Each window is a document `config/browser-windows/<id>` (`{ name, machine, order, url, screen, mode, browser,
  auto }`, saved with the show), written directly by the panel (the last write wins), so operators editing different
  windows never overwrite each other; the delay between windows at start is the manifest's `config.startDelayMs`.
  Live state is `browser-windows/<machine>/status` (`"persist": false`), written by that machine's instance alone.
  The schemas are declared by the extension, so the KV Browser can inspect them.
- **Placement is automatic.** Chromium windows use CDP: one browser per selected executable over
  `--remote-debugging-pipe`, each window created through CDP and placed with `Browser.setWindowBounds` — exact
  placement, and the same connection reports the display list. If CDP placement fails, that window falls back to
  command-line flags for its current config: one browser per window with `--app=URL --start-fullscreen` +
  `--window-position`/`--window-size`. **Kiosk** always uses flags (`--kiosk URL`), and non-Chromium browsers use OS
  placement. No debugging port is opened in either path.
- **Browser:** Chrome, Edge, Chromium and Brave give exact placement. **Firefox** is supported with a disposable
  profile; **Safari** uses the normal Safari session. Both open a normal window, and placement is best-effort: on
  macOS the instance moves and fullscreens it with AppleScript/System Events (macOS asks for Automation and
  Accessibility permission the first time), and **Kiosk** becomes fullscreen. On Windows/Linux the OS window manager
  decides where the window appears. Set `STUDIO_BROWSER=/path/to/browser` when auto-detection picks the wrong one;
  the panel's `browser` choice (`auto`, `chrome`, `edge`, `chromium`, `brave`, `firefox`, `safari`) selects among
  the browsers installed on the window's machine, and if a window's chosen one is not installed there the instance
  falls back to the first installed browser and the panel warns.
- **First-run chrome:** Brave's P3A notice is acknowledged in the disposable profile
  (`brave.p3a.notice_acknowledged`), and Firefox's disposable profile disables its welcome/import wizard. Brave has
  no command-line switch for P3A; the profile seed is the same as pressing OK once. This only dismisses the bar — to
  opt out of P3A itself, use Brave's settings or the `BraveP3AEnabled` policy.
- **Commands:** `browser-windows.start`, `.stop`, `.restart`, `.reload`, `.detect` (re-read the displays; the panel
  calls it automatically), plus `browser-windows.open` / `.close` with a window id (the panel supplies it). Every
  machine's instance hears each command and acts on its own windows: **Start all** starts the windows of every
  machine, and `open` with an id is done by that window's machine only. They are listed in the Commands panel; none
  has a default shortcut.
- **The show check** (the Rundown's ✓) asks every machine's instance (`browser-windows/<machine>/@check`): a window
  whose display is not connected, an **Auto** window that is not open, no browser; a display or a machine set to
  sleep without input (macOS `pmset`, Windows `powercfg` on mains power; not checked on Linux); less than 10 GB free
  on the disk of `data/` or `files/`. The sleep setting itself counts, not what keeps the machine awake right now: set
  it to never on a show machine.
- **Platform notes:** macOS needs “Displays have separate Spaces” for several full-screen windows; Windows window
  bounds are in DIP (negative coordinates for displays left/above the primary); on Wayland the compositor may ignore
  programmatic placement, so use an X11 session/XWayland or compositor rules. After a hard kill, stale browser
  windows are cleaned up on POSIX and, via PowerShell, on Windows (if that is unavailable, close them manually);
  stale Safari windows are closed by window id on startup, and Firefox windows by process.
- If no supported browser is found on a machine, its instance stays up and reports the error in its status; the
  panel names the machine, and the rest of the show is unaffected.
