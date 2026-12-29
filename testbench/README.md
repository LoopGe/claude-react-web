# CUA Testbench

A single-file, dependency-free capability testbench for desktop agents
(`plugins/computer-use`): 15 deterministic tasks arranged as cards, each with
its own Reset button, a live PASS/PENDING badge, an in-page event log, and a
JSON export. Open `testbench/index.html` directly (`file://`) or serve the
repository root (for example `python -m http.server 8000` and visit
`http://localhost:8000/testbench/`).

## Scoring

- Each task flips to **PASS** when the page state matches its goal; the header
  shows `X / 15 passed`. Live tasks (`t3`, `t4`, `t5`, `t6`, `t7`, `t12`, `t13`)
  return to PENDING if their state changes again (for example unchecking a
  box). Latching tasks (`t1`, `t8`, `t9`, `t10`, `t11`, `t14`, `t15`) stay PASS
  until Reset once achieved.
- **Trusted input**: pointer/key-gated tasks (`t1`, `t6`, `t7`, `t8` target
  click, `t9`, `t10`, `t11`, `t12`, `t13` Ctrl+A, `t14`) ignore untrusted events
  (`event.isTrusted === false`), so scripted `element.click()` does not count;
  real OS input from computer-use `cua_*` tools and browser-automation input
  such as Playwright/CDP do. State-based tasks (`t2` text, `t3` checkbox/radio,
  `t4` select, `t5` slider, `t15` selection) inspect page state only — a
  scripted value assignment would also satisfy them. `t9` requires trusted
  `pointerdown` and `pointerup` (moves are gated by the press) and cancels on
  `pointercancel`/window blur.
- Task-specific rules: `t13` requires `Ctrl+A` to happen **before** the typed
  replacement (`abc`); `t14` only reveals when the inner box is scrolled to the
  bottom at click time; `t15` requires the selected text to be exactly
  `select me` (trimmed).
- The event log lists trusted/untrusted events inside task cards with time and
  target; key events add the key and modifiers and pointer/click events add the
  screen point.
- **Export JSON** reveals `{ generatedAt, page, score, tasks }` in a
  `<textarea>` and tries to copy it to the clipboard;
  `window.__testbench.results()` returns `{ score, tasks }` and
  `window.__testbench.reset()` resets all tasks. A manual `refresh()` is also
  exposed for scripted checks after programmatic changes.

## Tasks

| ID | Task | What it exercises |
| --- | --- | --- |
| t1 | Click a button | trusted click on a native button |
| t2 | Type `hello 世界` | Unicode text input (`cua_type`) |
| t3 | Check a checkbox and select Option B | native checkbox + radio (`change`) |
| t4 | Pick Green in a dropdown | native `<select>` (expand / SelectionItem) |
| t5 | Set a slider to 70 | `RangeValue` / keyboard on `<input type="range">` |
| t6 | Click Add item twice | dynamic DOM additions for `show_diff` |
| t7 | Cycle the status until Done | repeated clicks + changed text (`show_diff` update) |
| t8 | Hover "Hover me" then click the revealed target | `cua_move` hover + CSS `:hover` menu |
| t9 | Drag the chip into the drop zone | trusted pointerdown/move/up drag |
| t10 | Click the red canvas target | screenshot-coordinate click (also `relative`: target ≈ 75% × 60%) |
| t11 | Hold the button for 600 ms | `click hold_ms` or `toggle_mouse` down/wait/up |
| t12 | Select exactly A and C with Ctrl+click | modifier clicks / multi-select |
| t13 | Ctrl+A then type `abc` | key chords (`cua_key`) + replacement typing |
| t14 | Scroll the inner box and click Reveal | scrolling inside a container |
| t15 | Select the words `select me` | `TextPattern` selection or drag-select |

## Suggested run

1. Open the page in a browser window (maximized or at least wide enough for
   the cards; the event log sits to the right above ~1020 px).
2. Ask the agent to complete all 15 tasks using its computer-use tools and
   report the score.
3. Check the header score (or Export JSON) and note anything left PENDING;
   use the event log to see whether the agent's input was trusted and where it
   landed.
4. `Reset all` (or a single card's Reset) before the next run.

## Extending

Tasks live in static HTML cards (`article.card.task[data-task]`) plus the
`TASKS` registry in the script (`check` / `reset`). Good next additions:
iframes, shadow DOM controls, contenteditable rich text, custom dropdowns,
sticky headers covering a target, disabled buttons beside enabled ones, a
second window minimalize/show cycle, and multi-monitor/DPI variants.
