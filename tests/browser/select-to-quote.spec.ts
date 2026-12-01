/// <reference lib="dom" />

// Select-to-quote E2E against the real App (same fixture harness as
// app-panel-reshow / terminal / file-reference / preview-polish / pdf-preview:
// real Hono REST/WS + SessionManager; only the provider process boundary is a
// fake handle). The dedicated quote session's sidecar seeds the quotable
// surfaces (see app-panel-state-server.mjs): user prose, assistant markdown
// (two prose paragraphs + a fenced ts code block + CJK), a Read tool result
// (tool-output code — the primary code-quoting surface) and a Bash tool result
// whose body is a LITERAL upload file-handle string (parser opacity).
//
// The first test proves the pointer gesture end to end with a REAL mouse drag
// over the rendered transcript AND a physical Playwright click on the floating
// Quote button (hit target, z-index, pointer-events, placement). The remaining
// selections use a real browser Range over the exact character span (rangeSelect)
// and dispatch the toolbar click: a mouse drag needs the target scrolled into the
// viewport, and dragSelect's pixel coords come from getBoundingClientRect — for a
// row resting outside the scroll viewport those coords land on the panel header
// (the opaque normal-flow panel-swap drag handle, cursor:grab), so mousedown grabs
// the header and builds no text selection. A Range selects the span regardless of
// scroll position and feeds the SAME readTextSelection / selectedText projection.
//
// The composer chip is a PLACEHOLDER: the draft string carries an inline
// `[Quote #N]` label, the exact blockquote run lives in the draft-bodies side
// map, and the Markdown line rules (line-leading marker, blank-line isolation)
// are applied at send-time expansion. So typing beside a settled chip stays on
// the same line, and the sent-text oracle is the server's own seq-store read
// (`GET /sessions/:id/messages`) — independent of the rendered DOM, so it pins
// what the MODEL receives, not just what the chip shows.
//
// Also proved on a real engine: the composer chip's ×-button whole-chip removal,
// arrow-key atomic crossing, same-line typing immediately after a settled chip,
// the remembered mid-draft caret insert, draft-bodies persistence across reload,
// and quoted file-handle / paste-ref opacity.

import { expect, test as base, type APIRequestContext, type Locator, type Page } from '@playwright/test'

// Collect uncaught page errors from BEFORE the beforeEach navigation/openSession,
// so initial-load and subscribe errors are covered by the zero-pageerror claim.
// Fixture setup runs before beforeEach hooks, so the listener is attached first.
const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: async ({ page }, use) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(String(err)))
    await use(errors)
  },
})

const Q = '77777777-7777-4777-8777-777777777777'
const DRAFT_KEY = `claude-react-web:draft:${Q}`
const BODIES_KEY = `claude-react-web:draft-bodies:${Q}`

const HANDLE =
  '[File "quote-sample.ts" (96 bytes, upload:up-quote-fixture): verbatim read-only copy saved at ' +
  '"/tmp/quote-sample.ts". Read that path with your file tools when its contents are needed; ' +
  'copy it to a writable location before modifying it. When delegating file work, include this ' +
  'saved path in the delegation prompt; only subagents sharing this execution environment can read it.]'

async function openSession(page: Page, id: string) {
  const panel = page.locator(`[data-panel-id="${id}"]`)
  if (!(await panel.isVisible())) {
    await page.locator(`[data-session-card-id="${id}"] [role="button"]`).dispatchEvent('click')
  }
  await expect(panel).toBeVisible()
  await panel.locator('.chat-panel-header').click()
}

const panel = (page: Page) => page.locator(`[data-panel-id="${Q}"]`)
const editor = (page: Page) => panel(page).locator('.rich-prompt')
const quoteToolbar = (page: Page) => page.locator('.quote-selection-toolbar')

/** The text the model actually receives: the newest text-bearing user frame in
 *  the server's seq store (tool_result user frames carry no text). This is the
 *  independent oracle for the outgoing blockquote composition. A plain-text
 *  send records `message.content` as a STRING (session-manager.send); the
 *  sidecar-seeded fixture frames use the array form — both are read here. */
async function lastSentText(request: APIRequestContext): Promise<string> {
  const res = await request.get(`/api/sessions/${Q}/messages?limit=500`)
  expect(res.ok(), 'seq-store read').toBeTruthy()
  const page = (await res.json()) as {
    messages: Array<{ msg: { type?: string; message?: { content?: unknown } } }>
  }
  const frameText = (m: { msg: { type?: string; message?: { content?: unknown } } }): string | null => {
    if (m.msg?.type !== 'user') return null
    const content = m.msg.message?.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      const texts = (content as Array<{ type?: string; text?: string }>)
        .filter((b) => b.type === 'text').map((b) => b.text ?? '')
      return texts.length > 0 ? texts.join('') : null
    }
    return null
  }
  const texts = page.messages.map(frameText).filter((t): t is string => t !== null)
  const last = texts[texts.length - 1]
  expect(last, 'a sent user text frame exists').toBeTruthy()
  return last!
}

/** Read the persisted composer draft (the canonical raw string). The persist is
 *  debounced (400 ms), so callers assert with `expect.poll(() => draftValue(page))`
 *  rather than a fixed sleep — load-tolerant. */
async function draftValue(page: Page): Promise<string> {
  return page.evaluate((key) => window.sessionStorage.getItem(key) ?? '', DRAFT_KEY)
}

/** Seed the composer draft (and optional paste/quote bodies) through the SAME
 *  sessionStorage keys the app persists, then reload so `tokenize` restores the
 *  chips — the shipped draft-restore path, not a synthetic editor mutation. */
async function seedDraft(
  page: Page,
  text: string,
  bodies?: Record<string, { id: number; content: string; kind?: 'paste' | 'quote' }>,
) {
  await page.evaluate(([k, b, t, bs]) => {
    window.sessionStorage.setItem(k as string, t as string)
    if (bs) window.sessionStorage.setItem(b as string, JSON.stringify(bs))
    else window.sessionStorage.removeItem(b as string)
  }, [DRAFT_KEY, BODIES_KEY, text, bodies ?? null] as const)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, Q)
}

/** A real mouse drag selecting from one character position to another. The
 *  endpoints are pixel coordinates of the start/end character rects (computed
 *  from the live DOM); the browser's native drag builds the selection, which
 *  the toolbar reads on pointerup. `fromOffset`/`toOffset` are UTF-16 offsets
 *  into the first/last text node of the respective element (-1 = last char). */
async function dragSelect(page: Page, from: Locator, to: Locator, fromOffset = 0, toOffset = -1) {
  const fromEl = await from.elementHandle()
  const toEl = await to.elementHandle()
  expect(fromEl && toEl, 'drag endpoints resolve').toBeTruthy()
  const pts = await page.evaluate(([fe, te, fo, to]) => {
    const point = (el: Element, offset: number, end: boolean) => {
      const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const texts: Text[] = []
      let n: Node | null
      while ((n = walker.nextNode())) texts.push(n as Text)
      const node = (end ? texts[texts.length - 1] : texts[0])!
      const len = node.data.length
      const at = offset < 0 ? len + offset + 1 : offset
      const i = Math.max(0, Math.min(at, len - 1))
      const r = el.ownerDocument.createRange()
      r.setStart(node, i)
      r.setEnd(node, Math.min(i + 1, len))
      const rect = r.getBoundingClientRect()
      return { x: end ? rect.right - 1 : rect.left + 1, y: rect.top + rect.height / 2 }
    }
    return { a: point(fe as Element, fo as number, false), b: point(te as Element, to as number, true) }
  }, [fromEl, toEl, fromOffset, toOffset] as const)
  await page.mouse.move(pts.a.x, pts.a.y)
  await page.mouse.down()
  await page.mouse.move(pts.b.x, pts.b.y, { steps: 15 })
  await page.mouse.up()
}

/** Select the same character span as {@link dragSelect}, but with a real browser
 *  Range instead of a mouse drag. dragSelect's pixel coords come from
 *  getBoundingClientRect and it does not scroll the target into view: for a row
 *  resting outside the scroll viewport those coords land on the panel header (the
 *  opaque normal-flow panel-swap drag handle), so mousedown grabs the header and
 *  builds no text selection. A Range selects the exact span regardless of scroll
 *  position. The toolbar reads this selection on `selectionchange` through the
 *  SAME readTextSelection / selectedText projection a mouse selection uses — the
 *  feature under test runs unchanged. (The physical pointer gesture — drag AND
 *  click hit target — is proved by the first test.) */
async function rangeSelect(page: Page, from: Locator, to: Locator, fromOffset = 0, toOffset = -1) {
  const fromEl = await from.elementHandle()
  const toEl = await to.elementHandle()
  expect(fromEl && toEl, 'selection endpoints resolve').toBeTruthy()
  await page.evaluate(([fe, te, fo, to]) => {
    const edge = (el: Element, offset: number, end: boolean) => {
      const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const texts: Text[] = []
      let n: Node | null
      while ((n = walker.nextNode())) texts.push(n as Text)
      const node = (end ? texts[texts.length - 1] : texts[0])!
      const at = offset < 0 ? node.data.length + offset + 1 : offset
      return { node, off: Math.max(0, Math.min(at, node.data.length)) }
    }
    const a = edge(fe as Element, fo as number, false)
    const b = edge(te as Element, to as number, true)
    const range = document.createRange()
    range.setStart(a.node, a.off)
    range.setEnd(b.node, b.off)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
  }, [fromEl, toEl, fromOffset, toOffset] as const)
}

/** Select a transcript surface (Range), invoke the floating Quote button, and
 *  return the composer chip locator. Asserts the toolbar attaches for the valid
 *  selection and dismisses on click. The click is dispatched (the handler reads
 *  the captured target) so these tests need not scroll the target into a physical
 *  hit position; the first test proves the physical click hit target separately. */
async function quoteSelection(page: Page, from: Locator, to: Locator = from, fromOffset = 0, toOffset = -1) {
  await rangeSelect(page, from, to, fromOffset, toOffset)
  const toolbar = quoteToolbar(page)
  await expect(toolbar).toHaveCount(1, { timeout: 5_000 })
  await toolbar.dispatchEvent('click')
  await expect(toolbar).toHaveCount(0)
  const chip = editor(page).locator('.quote-chip')
  await expect(chip).toHaveCount(1)
  return chip
}

/** Open the folded tool group (member cards mount only on first open), then
 *  expand the named card's collapsed tool-result <details> and return its
 *  quotable body. */
async function openToolResult(page: Page, cardClass: string): Promise<Locator> {
  const group = panel(page).locator('.tool-group-card')
  await group.scrollIntoViewIfNeeded()
  if ((await group.getAttribute('data-state')) !== 'open') {
    await group.locator('.tool-group-toggle').click()
  }
  await expect(group).toHaveAttribute('data-state', 'open')
  const card = group.locator(`.tool-card.${cardClass}`)
  await expect(card).toBeVisible({ timeout: 5_000 })
  const details = card.locator('.tool-result-details')
  if ((await details.getAttribute('data-state')) !== 'open') {
    await details.locator('.tool-result-summary').click()
  }
  await expect(details).toHaveAttribute('data-state', 'open')
  const body = details.locator('.tool-input')
  await expect(body).toBeVisible()
  // The fold animates its height; wait for a real layout box before dragging.
  await expect.poll(async () => (await body.boundingBox())?.height ?? 0).toBeGreaterThan(0)
  return body
}

async function sendAndRead(page: Page, request: APIRequestContext, sentHasText: string): Promise<string> {
  // Focus (not click) so the pointer never lands on the chip's × button.
  await editor(page).focus()
  await page.keyboard.press('Enter')
  const sent = panel(page).locator('.msg.user', { hasText: sentHasText }).last()
  await expect(sent).toBeVisible({ timeout: 10_000 })
  return lastSentText(request)
}

test.beforeEach(async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, Q)
})

// When this spec runs in ISOLATION, its first navigation bears the vite dev
// server's cold on-demand transform of the whole app module graph (DCL waits
// for the deferred module scripts), which exceeds the default 90s on this
// machine. In the full app-config suite an earlier spec warms the graph first.
// The describe-level timeout extends the test's budget INCLUDING its beforeEach
// hook (an in-body test.setTimeout would not — the hook runs first).
test.describe('pointer gesture (cold-start budget)', () => {
  test.setTimeout(240_000)
  test('quote: a real mouse drag and physical click on the Quote button (pointer gesture)', async ({ page, pageErrors }) => {
    // The pointer gesture, end to end: a native mouse drag over rendered prose
    // builds a selection the toolbar reads on pointerup, and a PHYSICAL Playwright
    // click on the button (hit target, z-index, pointer-events, placement) inserts
    // the composer chip. Center-scroll brings the prose into the scroll viewport so
    // the drag coords land on text, not the panel-header drag handle. Runs first on
    // a fresh transcript. (The remaining tests select via a real Range — rangeSelect
    // — which is robust to the scroll states they inherit.)
    const para = panel(page).locator('.msg.assistant .md p', { hasText: 'Second paragraph with 中文内容 preserved.' }).first()
    await para.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await page.waitForTimeout(150)
    await dragSelect(page, para, para)
    const toolbar = quoteToolbar(page)
    await expect(toolbar).toBeVisible({ timeout: 5_000 })
    await toolbar.click()
    await expect(toolbar).toHaveCount(0)
    const chip = editor(page).locator('.quote-chip')
    await expect(chip).toHaveCount(1)
    // The chip is a placeholder: id attr + decoded-excerpt display; the exact run
    // lives in the draft-bodies side map (pinned by the send oracle below).
    await expect(chip).toHaveAttribute('data-quote-ref', '1')
    await expect(chip.locator('.quote-chip-text')).toHaveText('Second paragraph with 中文内容 preserved.')

    expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
  })
})

test('quote: assistant prose — Quote button → composer chip → send ships line-leading blockquote → inert sent chip', async ({ page, request, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const chip = await quoteSelection(page, para)
  // The chip's value is the `[Quote #1]` label; its visible text is the decoded
  // excerpt resolved from the side map.
  await expect(chip).toHaveAttribute('data-quote-ref', '1')
  await expect(chip.locator('.quote-chip-text')).toHaveText('First paragraph about the tokenizer.')
  await expect.poll(() => draftValue(page)).toBe('[Quote #1] ')
  // Composer chip is removable (× button present).
  await expect(chip.locator('.quote-chip-remove')).toHaveCount(1)

  const wire = await sendAndRead(page, request, 'First paragraph about the tokenizer.')
  expect(wire).toBe('> First paragraph about the tokenizer.')

  // The sent message renders an INERT quote chip (no removal), not a blockquote.
  const sent = panel(page).locator('.msg.user', { hasText: 'First paragraph about the tokenizer.' }).last()
  const sentChip = sent.locator('.quote-chip[data-quote-preview]')
  await expect(sentChip).toHaveCount(1)
  await expect(sentChip.locator('.quote-chip-remove')).toHaveCount(0)
  await expect(sentChip.locator('.quote-chip-text')).toHaveText('First paragraph about the tokenizer.')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: multi-line + CJK selection preserves block structure', async ({ page, request, pageErrors }) => {
  const first = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const second = panel(page).locator('.msg.assistant .md p', { hasText: 'Second paragraph with 中文内容 preserved.' }).first()
  const chip = await quoteSelection(page, first, second)
  const run = '> First paragraph about the tokenizer.\n> Second paragraph with 中文内容 preserved.'
  await expect(chip.locator('.quote-chip-text')).toHaveText('First paragraph about the tokenizer.\nSecond paragraph with 中文内容 preserved.')

  const wire = await sendAndRead(page, request, '中文内容 preserved.')
  expect(wire).toBe(run)
  // Every transmitted line is line-leading blockquote; CJK survives verbatim.
  expect(wire.split('\n').every((l) => l.startsWith('> '))).toBe(true)
  expect(wire).toContain('中文内容 preserved.')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: fenced code-block selection preserves every line', async ({ page, request, pageErrors }) => {
  const code = panel(page).locator('.msg.assistant .code-block pre code').first()
  const chip = await quoteSelection(page, code)
  const run = '> export function add(a: number, b: number): number {\n>   return a + b\n> }'
  await expect(chip.locator('.quote-chip-text')).toHaveText('export function add(a: number, b: number): number {\n  return a + b\n}')

  const wire = await sendAndRead(page, request, 'return a + b')
  expect(wire).toBe(run)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: tool-output code (Read result) — the primary code-quoting surface', async ({ page, request, pageErrors }) => {
  const body = await openToolResult(page, 'tool-card-read')
  const chip = await quoteSelection(page, body)
  const run = "> export function greet(name: string): string {\n>   return '你好, ' + name\n> }"
  await expect(chip.locator('.quote-chip-text')).toHaveText("export function greet(name: string): string {\n  return '你好, ' + name\n}")

  const wire = await sendAndRead(page, request, '你好, ')
  expect(wire).toBe(run)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: tool-output file handle stays literal — no attachment resurrection (opacity)', async ({ page, request, pageErrors }) => {
  const body = await openToolResult(page, 'tool-card-bash')
  const chip = await quoteSelection(page, body)
  await expect(chip.locator('.quote-chip-text')).toHaveText(HANDLE)

  const wire = await sendAndRead(page, request, 'upload:up-quote-fixture')
  // The handle ships verbatim inside one line-leading blockquote line.
  expect(wire).toBe(`> ${HANDLE}`)
  expect(wire.startsWith('> [File ')).toBe(true)

  // The sent message renders a quote chip, NOT a file attachment chip.
  const sent = panel(page).locator('.msg.user', { hasText: 'upload:up-quote-fixture' }).last()
  await expect(sent.locator('.quote-chip[data-quote-preview]')).toHaveCount(1)
  await expect(sent.locator('.msg-file-chip')).toHaveCount(0)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: own earlier user message', async ({ page, request, pageErrors }) => {
  const mine = panel(page).locator('.msg.user', { hasText: 'How does the tokenizer treat CJK input?' }).first()
  const body = mine.locator('.msg-body p', { hasText: 'How does the tokenizer' }).first()
  const chip = await quoteSelection(page, body)
  await expect(chip.locator('.quote-chip-text')).toHaveText('How does the tokenizer treat CJK input?')

  const wire = await sendAndRead(page, request, 'How does the tokenizer treat CJK input?')
  expect(wire).toBe('> How does the tokenizer treat CJK input?')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: draft reload restores the chip from the label + bodies map', async ({ page, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  await quoteSelection(page, para)
  // The persist is debounced; poll until the label lands in the draft and the
  // exact run (tagged kind:'quote') lands in the bodies map.
  await expect.poll(() => draftValue(page)).toBe('[Quote #1] ')
  await expect.poll(() => page.evaluate((key) => window.sessionStorage.getItem(key) ?? '', BODIES_KEY))
    .toContain('"kind":"quote"')

  await page.reload({ waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, Q)

  // The restored draft re-tokenizes the label → settled chip, excerpt resolved
  // from the restored bodies map.
  const chip = editor(page).locator('.quote-chip')
  await expect(chip).toHaveCount(1)
  await expect(chip).toHaveAttribute('data-quote-ref', '1')
  await expect(chip.locator('.quote-chip-text')).toHaveText('First paragraph about the tokenizer.')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: composer chip ×-button removes the whole chip on a real engine', async ({ page, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const chip = await quoteSelection(page, para)
  await expect(chip).toHaveAttribute('data-quote-ref', '1')

  // Hover reveals the ×; clicking it splices the label out atomically.
  await chip.hover()
  await chip.locator('.quote-chip-remove').click()
  await expect(editor(page).locator('.quote-chip')).toHaveCount(0)
  // Only the auto trailing space survives the label splice — ordinary text.
  await expect.poll(() => draftValue(page)).toBe(' ')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: arrow key crosses a settled chip as one atomic unit', async ({ page, pageErrors }) => {
  // Leading prose + quote label + trailing prose: the caret can sit OUTSIDE the
  // label on both sides, so the chip is settled and the crossing is observable.
  await seedDraft(page, 'before[Quote #1]after', { '1': { id: 1, content: '> q', kind: 'quote' } })
  const chip = editor(page).locator('.quote-chip')
  await expect(chip).toHaveCount(1)
  await expect(chip).toHaveAttribute('data-quote-ref', '1')

  const caret = () => editor(page).evaluate((el) => (el as unknown as { selectionOffsets(): { start: number } | null }).selectionOffsets()?.start ?? -1)
  const placeCaret = (off: number) => editor(page).evaluate((el, o) => (el as unknown as { placeCaretIn(n: number): void }).placeCaretIn(o), off)
  // Park the caret at the chip START (offset 6 = 'before'.length). Quotes are
  // atomic placeholders — no caret-gate demotion — so the chip stays settled.
  await placeCaret(6)
  expect(await caret()).toBe(6)
  await expect(chip).toHaveCount(1)
  // ONE ArrowRight crosses the WHOLE atomic chip — the caret jumps past the
  // label end (6 + '[Quote #1]'.length = 16) in a single keypress. A chip with
  // interior caret stops would advance only one character, so the full jump
  // proves the label is crossed as one unit.
  await page.keyboard.press('ArrowRight')
  expect(await caret()).toBe(16)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: typing immediately after a settled chip stays on the same line', async ({ page, request, pageErrors }) => {
  // The headline placeholder-model behavior: a space (or any text) typed right
  // after the chip appends INLINE — no newline jump, no inserted separators.
  // The Markdown blank-line isolation appears only in the SENT text.
  await seedDraft(page, '[Quote #1]', { '1': { id: 1, content: '> q', kind: 'quote' } })
  const chip = editor(page).locator('.quote-chip')
  await expect(chip).toHaveCount(1)
  // Caret at the draft end (value offset 10 = '[Quote #1]'.length).
  await editor(page).evaluate((el) => (el as unknown as { placeCaretIn(n: number): void }).placeCaretIn(10))
  await page.keyboard.type(' xy')
  // Exact draft: the chars append in typed order on the SAME line, and the chip
  // stays settled throughout.
  await expect.poll(() => draftValue(page)).toBe('[Quote #1] xy')
  await expect(chip).toHaveCount(1)

  // Send-time expansion applies the line rules: line-leading run + blank line
  // before the following prose.
  const wire = await sendAndRead(page, request, 'xy')
  expect(wire).toBe('> q\n\n xy')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: a non-empty draft inserts at the remembered mid-text caret', async ({ page, request, pageErrors }) => {
  await editor(page).click()
  await page.keyboard.type('hello world')
  // Caret to offset 5 (between 'hello' and ' world') via real keyboard nav.
  await page.keyboard.press('End')
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft')

  // Selecting transcript text blurs the editor; the insert must honour the
  // remembered caret, not append at the draft end.
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const chip = await quoteSelection(page, para)
  await expect(chip.locator('.quote-chip-text')).toHaveText('First paragraph about the tokenizer.')
  // The label splices INLINE at the remembered caret — no separators in the draft.
  await expect.poll(() => draftValue(page)).toBe('hello[Quote #1] world')

  // Expansion restores the line rules around the mid-line label.
  const wire = await sendAndRead(page, request, 'First paragraph about the tokenizer.')
  expect(wire).toBe('hello\n> First paragraph about the tokenizer.\n\n world')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: a quoted paste-ref is not expanded while a live ref expands (opacity)', async ({ page, request, pageErrors }) => {
  // A live collapsed paste (#1, with a body) AND a quote (#2) whose stored run
  // contains the same ref string literally. The quote's content is opaque: the
  // live ref expands, the quoted one stays literal (spliced content is never
  // re-scanned by the combined reverse-walk expansion).
  const body = 'line one\nline two\nline three'
  await seedDraft(
    page,
    '[Pasted text #1 +3 lines][Quote #2]',
    {
      '1': { id: 1, content: body },
      '2': { id: 2, content: '> [Pasted text #1 +3 lines]', kind: 'quote' },
    },
  )
  // Both chips restore: the paste-ref chip and the quote chip.
  await expect(editor(page).locator('.pasted-text-chip')).toHaveCount(1)
  await expect(editor(page).locator('.quote-chip')).toHaveCount(1)
  await expect(editor(page).locator('.quote-chip')).toHaveAttribute('data-quote-ref', '2')
  await expect(editor(page).locator('.quote-chip .quote-chip-text')).toHaveText('[Pasted text #1 +3 lines]')

  const wire = await sendAndRead(page, request, 'line one')
  // The quote's leading guard inserts one `\n` after the mid-line paste body;
  // its trailing remainder is empty, so no blank line is appended.
  expect(wire).toBe(`${body}\n> [Pasted text #1 +3 lines]`)
  // The quoted ref is NOT expanded into the body a second time.
  expect(wire.split('line one').length - 1).toBe(1)

  // The sent message renders the expanded prose + an inert quote chip whose
  // excerpt is the literal ref string (no paste expansion inside the quote).
  const sent = panel(page).locator('.msg.user', { hasText: 'line one' }).last()
  const sentChip = sent.locator('.quote-chip[data-quote-preview]')
  await expect(sentChip).toHaveCount(1)
  await expect(sentChip.locator('.quote-chip-text')).toHaveText('[Pasted text #1 +3 lines]')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: hand-typed blockquote text stays plain in the composer (no chip)', async ({ page, request, pageErrors }) => {
  // The placeholder model deliberately drops hand-typed `> …` chipification:
  // typed blockquote lines are ordinary editable text in the draft. The SENT
  // side still recognizes the run and renders the inert quote chip.
  await editor(page).click()
  await page.keyboard.type('> hello')
  await expect(editor(page).locator('.quote-chip')).toHaveCount(0)
  await expect.poll(() => draftValue(page)).toBe('> hello')

  const wire = await sendAndRead(page, request, 'hello')
  expect(wire).toBe('> hello')
  const sent = panel(page).locator('.msg.user', { hasText: 'hello' }).last()
  await expect(sent.locator('.quote-chip[data-quote-preview]')).toHaveCount(1)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})
