# CUA Testbench

A single-file, dependency-free timed capability testbench for desktop agents
(`plugins/computer-use`): 15 levels, one level per page, with controls placed
at randomized positions. Open `testbench/index.html` directly (`file://`) or
serve the repository root (for example `python -m http.server 8000` and visit
`http://localhost:8000/testbench/`).

## Flow

1. The start page shows a single **Start** button. Clicking it begins the
   run timer (shown in the header).
2. Each level appears on its own page: a short instruction and a fixed-size
   **stage** whose interactive controls are positioned randomly (also
   randomized per run: option order, target values, letters, words).
3. The page checks the level's goal after every event. When it matches, the
   level turns **PASS**, its elapsed time (from the level being shown until
   the goal matched) is recorded, and **Next level →** appears. The stage is
   disabled so the level cannot be changed after passing.
4. After the last level, **Show results** displays a table with every
   level's time and the total run time.

## Scoring

- Levels are latched: once PASS, a level stays PASS until the run restarts.
  No Reset button is needed because each level starts clean.
- **Trusted input**: pointer/key-gated tasks ignore untrusted events
  (`event.isTrusted === false`), so scripted `element.click()` does not count;
  real OS input from computer-use `cua_*` tools and browser-automation input
  such as Playwright/CDP do. This applies to `t1`, `t6`, `t7`, `t8` target
  click, `t9`, `t10`, `t11`, `t12`, `t13` Ctrl+A, `t14`. State-based tasks
  (`t2` text, `t3` checkbox/radio, `t4` select, `t5` slider, `t15` selection)
  inspect page state only — a scripted value assignment would also satisfy
  them. `t9` requires trusted `pointerdown` and `pointerup` (moves are gated
  by the press) and cancels on `pointercancel`/window blur.
- Task-specific rules: `t13` requires `Ctrl+A` to happen **before** the typed
  replacement; `t14` only reveals when the inner box is scrolled to the
  bottom at click time; `t15` requires the selected text to be exactly
  `select me` (trimmed).
- The event log (sidebar) lists trusted/untrusted events inside the stage
  with time and target; key events add the key and modifiers and
  pointer/click events add the screen point.

## Results and JSON export

- Header: `Level N / 15` and a running total timer.
- Sidebar: the level list fills in each level's time as it passes.
- Results screen: **Export JSON** reveals `{ generatedAt, page, phase, score,
  totalMs, levels }` in a `<textarea>` and tries to copy it to the clipboard,
  where `levels` is `[{ id, title, passed, timeMs }]`.
- Script API: `window.__testbench.results()` returns
  `{ phase, score: { passed, total }, totalMs, levels }`; `start()`, `next()`
  and `reset()` drive the same flow as the buttons.

## Levels

| ID | Level | What it exercises |
| --- | --- | --- |
| t1 | Click a button | trusted click on a native button |
| t2 | Type `hello 世界` | Unicode text input (`cua_type`) |
| t3 | Check a checkbox and pick a random Option | native checkbox + radio (`change`) |
| t4 | Pick a random color in a dropdown | native `<select>` (expand / SelectionItem) |
| t5 | Set a slider to a random multiple of 10 (+5) | `RangeValue` / keyboard on `<input type="range">` |
| t6 | Click Add item twice | dynamic DOM additions for `show_diff` |
| t7 | Cycle the status until Done | repeated clicks + changed text (`show_diff` update) |
| t8 | Hover or focus "Hover me" then click the revealed target | `cua_move` hover (`:hover`) or keyboard focus (`:focus-within`) menu |
| t9 | Drag the chip into the drop zone | trusted pointerdown/move/up drag |
| t10 | Click the red canvas target | screenshot-coordinate click (target position random) |
| t11 | Hold the button for 600 ms | `click hold_ms` or `toggle_mouse` down/wait/up |
| t12 | Select two random letters with Ctrl+click | modifier clicks / multi-select |
| t13 | Ctrl+A then type a random word | key chords (`cua_key`) + replacement typing |
| t14 | Scroll the inner box and click Reveal | scrolling inside a container |
| t15 | Select the words `select me` | `TextPattern` selection or drag-select |

## Suggested run

1. Open the page in a browser window (wide enough for the two-column run
   layout; the sidebar stacks below ~1040 px).
2. Ask the agent to click Start and complete all 15 levels using its
   computer-use tools.
3. Check the results table (or Export JSON) for per-level and total times;
   use the event log to see whether the agent's input was trusted and where
   it landed.
4. **Run again** restarts from the start page for the next run.

## Extending

Levels live in the script's `LEVELS` array: each entry has an `id`, `title`
and `build()` that sets the instruction, appends nodes with `placeRandom`,
wires trusted-event handlers, and returns `{ check }`. Good next additions:
iframes, shadow DOM controls, contenteditable rich text, custom dropdowns,
sticky headers covering a target, disabled buttons beside enabled ones, a
second window minimize/show cycle, and multi-monitor/DPI variants.
