# Resolume Arena UI study

Reference notes on the visual and interaction language of Resolume Arena 7.x. The point is not to
copy the skin: it is to isolate the rules that make a very dense live tool fast to read.

Sources: official 7.1, 7.6–7.7 and 7.21 captures, the 7.21 release notes, the Interface Layouts
article and the Quickstart tutorial (links at the end). Arena and Avenue share the shell; Arena adds
the Advanced Output workspace.

## The thesis

Resolume looks like a video mixer, not a media editor. It is a dark, flat, almost monochrome control
surface where the footage is the only saturated colour, one accent means “live/selected”, and every
setting is the same dense parameter row. The achievement is uniformity: a few thousand parameters
feel like one instrument.

## Spatial model

A typical 7.x screen has four working zones plus global chrome:

- **Menu bar** — plain text menus (Composition, Deck, Group, Layer, Column, Clip, Output, Shortcuts,
  View), no ribbon and no large icons.
- **Clip grid** — the dominant region. Columns are scenes/triggers, rows are layers, cells are clips.
  Layer headers are miniature channel strips with faders and letter buttons; tiles show a thumbnail,
  a name and an audio waveform. Empty slots say “empty”.
- **Global transport strip** — crossfader, BPM, tap/resync, half/double speed, pause, undo/redo,
  record. This is the performance console, not part of any panel.
- **Lower zone** — monitors on the left (composition/output, preview, layer or group), inspector
  columns in the middle (Composition, Layer, Clip side by side), browser on the right (Files,
  Compositions, Effects, Sources).
- **Status bar** — app version left, clock right. Nothing else.

The layout is modular, not fixed. Panels dock by dragging their title bar, hide or undock from the
right-click menu, and return from View. Arrangements are saved as layout presets. Monitors are
assignable viewports (composition, preview, a layer/group, the crossfader, the selected item) and can
be duplicated across screens. Arena’s Advanced Output is a separate workspace with a screens/slices
tree, a large canvas and a numeric inspector, built from the same visual grammar.

## Visual system

Approximate palette, sampled and rounded from the captures:

| Role | Value |
| --- | --- |
| Canvas / wells | `#0B0B0B` – `#121212` |
| Panel surface | `#1B1B1B` |
| Raised bar / section header | `#2A2A2A` |
| Control / chrome | `#383838` – `#4A4A4A` |
| Primary text | `#F2F2F2` |
| Secondary text | `#9A9A9A` |
| Accent | `#8EFCDB` |
| Dim accent | `#2F5F50` |

- **Near-black charcoal, not blue-black.** Monitors are pure black wells, so video and the alpha
  checkerboard read cleanly.
- **Square and flat.** Zero corner radius, 1px hairlines, no shadows, no gradients, no gloss. The
  only softness is native window chrome and the circular transform handles.
- **One accent, used as a fill.** Active states are solid mint with black text: clip name tags,
  column headers, layer bars, selected segments. Selection is a 1px mint outline. That inversion —
  bright fill, dark text — is the signature.
- **Colour belongs to content.** Users colour clips, layers, columns, decks and effects. The chrome
  itself stays grey. Mint is state, never decoration.
- **Type is small and quiet.** Roughly 10–12px on 20–24px rows, one compact neo-grotesque, sentence
  case, tabular numerals. Panel titles are centred and low-contrast. Hierarchy comes from surface
  steps and hairlines, not font sizes.
- **Labels are right-aligned** in property rows, so the eye lands on values and the label column
  stays narrow. Values are white; labels are grey.
- **Icons are thin monochrome line work** — gear, chevron, magnifier, play, loop, X — with single
  letters used as controls: M, S, A, V, B, R.
- **Density is intentional.** Elements butt together; separation is a 1px rule or a border, not a
  gap. Row action buttons fill the full row height, so the row — not a small chip — is the target.
  About 15–20 parameter rows fit in a panel. Large targets are reserved
  for performance gestures: clip tiles, transport buttons, transform handles. Setup controls are
  small and collapsible.
- **Almost no motion.** No decorative transitions; only live content, meters and playheads move.

Earlier 6.x captures show a cyan accent and slightly softer corners. The 7.x direction is less
gloss, less colour, more content.

## Control grammar

Everything is built from three repeated units:

1. **The parameter row** — right-aligned label, value, minus/plus steppers, slider, optional reset.
   The same row is used for opacity, position, BPM, audio, colour — everything. Right-click resets a
   parameter and opens animation/mapping options.
2. **The panel frame** — title bar, body, gear at the right, context menu on the title. Every panel
   behaves the same way.
3. **The monitor** — title bar, viewport, source/resolution footer, gear. Every monitor is the same
   assignable viewport.

That uniformity is why the app scales. It also enables universal mapping: almost any parameter can
be driven by MIDI, OSC, DMX, keyboard, FFT or an envelope.

Interaction signatures:

- **Two-target clips** — the tile body fires the clip live; the header strip loads it to preview.
  Browse and fire are different gestures.
- **Explicit triggers** — since 7.22, selecting a column no longer fires it; a play button on the
  column header does. Separating selection from action is a mature live-tool decision.
- **Drag-and-drop composition** — effects and sources are dragged onto a clip, layer or the
  composition; the target highlights with four coloured corner brackets.
- **Direct manipulation** — since 7.21, a transform widget sits over the preview monitor for
  move/scale/rotate instead of forcing the operator into numeric fields.
- **Search and settings live in the panel header**, not in a separate dialog.

## State language

| State | Encoding |
| --- | --- |
| Live / triggered | Solid mint fill + black text (clip name, column header, layer bar, active segment) |
| Selected / editing | 1px mint outline; white value text; brighter panel header |
| Preview | Only in a monitor, labelled with source and resolution in the footer |
| Idle | Mid-grey text on a dark surface |
| Empty | Literal “empty”, plus instructional drop-zone text |
| User colour | Layer/clip/column fills; data, not app state |
| Disabled / unavailable | Low-contrast grey |

The whole state model is essentially **fill = live, outline = current**. It is fast once learned,
but subtle at a glance under pressure.

## Why it works

- **Figure/ground is excellent.** Black wells and neutral chrome make thumbnails, waveforms and
  output pop.
- **The accent is scarce and meaningful.** One colour does one job; user colour is data.
- **Uniformity beats variety.** One row, one frame, one monitor. A thousand parameters feel like one
  system.
- **Context follows selection.** Inspectors and monitors change with the selected clip/layer/group;
  there is no page navigation.
- **The output is always visible.** Controls sit beside the result, and the result can be
  manipulated directly.
- **It is a cockpit, not a template.** Layout presets, monitor assignment, colour coding and mapping
  let each operator build their own surface.
- **Live-safe feedback.** Explicit triggers, undo next to pause, and persistent state on screen.

## Where it costs

- **Expert-only.** Tiny type, abbreviations and hidden right-click affordances are hostile to
  newcomers.
- **Accessibility is weak.** Small hit targets, low-contrast secondary text, state often encoded by
  colour alone, mouse required, no touch or responsive path.
- **The accent is overloaded.** Live, selected and active-segment all use mint, separated only by
  fill versus outline.
- **Density becomes noise** when the content is busy; it relies on the operator’s colour discipline.
- **Editing and performing can collide.** The old column-select-fires behaviour is the clearest
  example; 7.22 fixed it, which shows the model needed explicit action boundaries.

## What Studio Hub takes from it

The parts that fit this codebase:

- **Output first.** Monitors/output views are the hero; chrome is a frame around them.
- **One chrome accent.** Blue is Studio Hub’s interaction/selection accent (the live-state
  vocabulary keeps red = on air, green = next up). No decorative colour; user colours are data.
- **Square, flat surfaces.** Zero radius, 1px hairlines, no shadows, no gradients, no gloss.
- **One repeated field row.** Right-aligned label, value and control on one line, collapsible
  groups. The schema form is the shared implementation.
- **One icon language.** Monochrome shared line icons for every panel and action, not per-panel
  glyphs or emoji.
- **Density with purpose.** Change the chrome heights and paddings, not the size of the controls an
  operator presses all service.
- **Explicit state vs action.** Browsing/preview must never fire the show; destructive controls keep
  press-and-hold.
- **A cockpit.** Layout presets, per-role panels and per-monitor assignment.

The parts not to copy: 10–11px type, low-contrast secondary text, colour-only state, and
right-click-only access to important actions. Studio Hub’s accessibility bar is higher.

## References

- [Resolume 7.21 full interface with transform widget](https://resolume.com/forum/download/file.php?id=7516&mode=view)
- [7.6 custom layout](https://s3-eu-west-1.amazonaws.com/support.resolume.com/2024/01/22ca5710b05eef45ee538a39797b316b71944ab6.PNG)
- [7.7 multiple monitors](https://s3-eu-west-1.amazonaws.com/support.resolume.com/2024/01/37184bedcc4b3108eae82e9ee7a649347e990729.png)
- [Interface Layouts manual](https://resolume.com/support/en/layouts)
- [Quickstart tutorial](https://resolume.com/support/en/quickstart-tutorial)
- [Resolume 7.21 release notes](https://resolume.com/blog/24836)
