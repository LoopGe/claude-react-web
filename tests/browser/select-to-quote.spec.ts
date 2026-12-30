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
// Quotes are composer CARDS now (the opencode composer model): selecting text
// opens the shared comment popover; Save adds a pending quote card to the
// strip above the editor (the draft text holds no quote token). At send time
// the quote blocks are prepended to the prose (`> …` + blank line + comment,
// then a blank line + the body) and carried as `metadata.comments`; the sent
// bubble renders the prose + a one-piece comment card. The sent-text oracle is
// the server's own seq-store read (`GET /sessions/:id/messages`), independent
// of the rendered DOM, so it pins what the MODEL receives.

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
const QUOTES_KEY = `claude-react-web:draft-quotes:${Q}`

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
const commentPopover = (page: Page) => page.locator('.annotation-popover')
const quoteCards = (page: Page) => panel(page).locator('.composer-quote-card')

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

async function draftQuotes(page: Page): Promise<Array<{ text: string; comment?: string }>> {
  return page.evaluate((key) => {
    const raw = window.sessionStorage.getItem(key)
    return raw ? JSON.parse(raw) as Array<{ text: string; comment?: string }> : []
  }, QUOTES_KEY)
}

/** Seed the composer draft (and optional paste bodies / quote cards) through
 *  the SAME sessionStorage keys the app persists, then reload the shipped
 *  draft-restore path. */
async function seedDraft(
  page: Page,
  text: string,
  bodies?: Record<string, { id: number; content: string; kind?: 'paste' | 'quote' }>,
  quotes?: Array<{ text: string; comment?: string }>,
) {
  await page.evaluate(([k, b, q, t, bs, qs]) => {
    window.sessionStorage.setItem(k as string, t as string)
    if (bs) window.sessionStorage.setItem(b as string, JSON.stringify(bs))
    else window.sessionStorage.removeItem(b as string)
    if (qs) window.sessionStorage.setItem(q as string, JSON.stringify(qs))
    else window.sessionStorage.removeItem(q as string)
  }, [DRAFT_KEY, BODIES_KEY, QUOTES_KEY, text, bodies ?? null, quotes ?? null] as const)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, Q)
}

/** A real mouse drag selecting from one character position to another. */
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
 *  Range instead of a mouse drag (robust to scroll states). The toolbar reads
 *  this selection on `selectionchange` through the SAME readTextSelection /
 *  selectedText projection a mouse selection uses. */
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

/** Select a transcript surface (Range), invoke the floating Quote button, fill
 *  the shared comment popover (optional) and Save. Returns the new quote card. */
async function quoteSelection(
  page: Page,
  from: Locator,
  to: Locator = from,
  fromOffset = 0,
  toOffset = -1,
  opts: { comment?: string; save?: boolean } = {},
) {
  await rangeSelect(page, from, to, fromOffset, toOffset)
  const toolbar = quoteToolbar(page)
  await expect(toolbar).toHaveCount(1, { timeout: 5_000 })
  await toolbar.dispatchEvent('click')
  await expect(toolbar).toHaveCount(0)
  const popover = commentPopover(page)
  await expect(popover).toHaveCount(1)
  if (opts.comment !== undefined) {
    await popover.locator('textarea').fill(opts.comment)
  }
  if (opts.save !== false) {
    await popover.getByRole('button', { name: 'Save' }).click()
    await expect(popover).toHaveCount(0)
  }
  const card = quoteCards(page).last()
  await expect(card).toBeVisible()
  return card
}

/** Open the folded tool group (member cards mount only on first open), then
 *  click the named card to expand its summary-less tool-result section and
 *  return its quotable body. */
async function openToolResult(page: Page, cardClass: string): Promise<Locator> {
  const group = panel(page).locator('.tool-group-card')
  await group.scrollIntoViewIfNeeded()
  if ((await group.getAttribute('data-state')) !== 'open') {
    await group.locator('.tool-group-toggle').click()
  }
  await expect(group).toHaveAttribute('data-state', 'open')
  const card = group.locator(`.tool-card.${cardClass}`)
  await expect(card).toBeVisible({ timeout: 5_000 })
  if ((await card.getAttribute('aria-expanded')) !== 'true') {
    await card.locator('.tool-card-header').click()
  }
  await expect(card).toHaveAttribute('aria-expanded', 'true')
  const body = card.locator('.tool-card-result .tool-input')
  await expect(body).toBeVisible()
  // The fold animates its height; wait for a real layout box before dragging.
  await expect.poll(async () => (await body.boundingBox())?.height ?? 0).toBeGreaterThan(0)
  return body
}

async function sendAndRead(page: Page, request: APIRequestContext, sentHasText: string): Promise<string> {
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
  test('quote: a real mouse drag and physical click on the Quote button → popover → quote card', async ({ page, pageErrors }) => {
    // The pointer gesture, end to end: a native mouse drag over rendered prose
    // builds a selection the toolbar reads on pointerup, a PHYSICAL Playwright
    // click on the button opens the comment popover, and Save drops a quote
    // card above the editor. Center-scroll brings the prose into the scroll
    // viewport so the drag coords land on text, not the panel-header handle.
    const para = panel(page).locator('.msg.assistant .md p', { hasText: 'Second paragraph with 中文内容 preserved.' }).first()
    await para.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await page.waitForTimeout(150)
    await dragSelect(page, para, para)
    const toolbar = quoteToolbar(page)
    await expect(toolbar).toBeVisible({ timeout: 5_000 })
    await toolbar.click()
    await expect(toolbar).toHaveCount(0)
    const popover = commentPopover(page)
    await expect(popover).toHaveCount(1)
    await popover.getByRole('button', { name: 'Save' }).click()
    await expect(popover).toHaveCount(0)
    const card = quoteCards(page)
    await expect(card).toHaveCount(1)
    await expect(card.locator('.composer-quote-title')).toHaveText('Second paragraph with 中文内容 preserved.')
    // No inline quote token/placeholder in the draft text.
    await expect(editor(page).locator('.quote-chip')).toHaveCount(0)

    expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
  })
})

test('quote: assistant prose — quote + comment card → send prepends the quote block → sent comment card', async ({ page, request, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const card = await quoteSelection(page, para, para, 0, -1, { comment: 'why this?' })
  // Comment becomes the card title; the quote preview is the subtitle.
  await expect(card.locator('.composer-quote-title')).toHaveText('why this?')
  await expect(card.locator('.composer-quote-line-quote')).toContainText('First paragraph about the tokenizer.')
  // The pending quote persists in its own draft key; the draft text stays empty.
  await expect.poll(() => draftQuotes(page)).toEqual([
    { text: 'First paragraph about the tokenizer.', comment: 'why this?' },
  ])
  await expect.poll(() => draftValue(page)).toBe('')

  // Type the prose beside the card and send: the model text is quote block +
  // comment + blank line + prose (opencode model_text layout).
  await editor(page).click()
  await page.keyboard.type('please check')
  const wire = await sendAndRead(page, request, 'please check')
  expect(wire).toBe('> First paragraph about the tokenizer.\n\nwhy this?\n\nplease check')

  // The sent message renders the display body + a one-piece comment card (not
  // the legacy text-parsed quote chip).
  const sent = panel(page).locator('.msg.user', { hasText: 'please check' }).last()
  await expect(sent.locator('.prompt-comment-card')).toHaveCount(1)
  await expect(sent.locator('.prompt-comment-card')).toContainText('First paragraph about the tokenizer.')
  await expect(sent.locator('.prompt-comment-card')).toContainText('why this?')
  await expect(sent.locator('.quote-chip')).toHaveCount(0)
  // Sending consumed the pending cards.
  await expect(quoteCards(page)).toHaveCount(0)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: multi-line + CJK selection preserves block structure', async ({ page, request, pageErrors }) => {
  const first = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const second = panel(page).locator('.msg.assistant .md p', { hasText: 'Second paragraph with 中文内容 preserved.' }).first()
  const card = await quoteSelection(page, first, second)
  await expect(card.locator('.composer-quote-title')).toContainText('First paragraph about the tokenizer.')

  const wire = await sendAndRead(page, request, 'First paragraph')
  expect(wire).toBe('> First paragraph about the tokenizer.\n> Second paragraph with 中文内容 preserved.')
  // Every transmitted line is line-leading blockquote; CJK survives verbatim.
  expect(wire.split('\n').every((l) => l.startsWith('> '))).toBe(true)
  expect(wire).toContain('中文内容 preserved.')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: fenced code-block selection preserves every line', async ({ page, request, pageErrors }) => {
  const code = panel(page).locator('.msg.assistant .code-block pre code').first()
  await quoteSelection(page, code)
  const run = '> export function add(a: number, b: number): number {\n>   return a + b\n> }'
  const wire = await sendAndRead(page, request, 'return a + b')
  expect(wire).toBe(run)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: tool-output code (Read result) — the primary code-quoting surface', async ({ page, request, pageErrors }) => {
  const body = await openToolResult(page, 'tool-card-read')
  const card = await quoteSelection(page, body)
  await expect(card.locator('.composer-quote-title')).toContainText('export function greet')
  const wire = await sendAndRead(page, request, 'greet')
  expect(wire).toBe("> export function greet(name: string): string {\n>   return '你好, ' + name\n> }")

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: tool-output file handle stays literal — no attachment resurrection (opacity)', async ({ page, request, pageErrors }) => {
  const body = await openToolResult(page, 'tool-card-bash')
  await quoteSelection(page, body)

  const wire = await sendAndRead(page, request, 'upload:up-quote-fixture')
  // The handle ships verbatim inside one line-leading blockquote line.
  expect(wire).toBe(`> ${HANDLE}`)
  expect(wire.startsWith('> [File ')).toBe(true)

  // The sent message renders the comment card, NOT a file attachment chip.
  const sent = panel(page).locator('.msg.user', { hasText: 'upload:up-quote-fixture' }).last()
  await expect(sent.locator('.prompt-comment-card')).toHaveCount(1)
  await expect(sent.locator('.msg-file-chip')).toHaveCount(0)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: own earlier user message', async ({ page, request, pageErrors }) => {
  const mine = panel(page).locator('.msg.user', { hasText: 'How does the tokenizer treat CJK input?' }).first()
  const body = mine.locator('.msg-body p', { hasText: 'How does the tokenizer' }).first()
  await quoteSelection(page, body)

  const wire = await sendAndRead(page, request, 'How does the tokenizer treat CJK input?')
  expect(wire).toBe('> How does the tokenizer treat CJK input?')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: draft reload restores the quote card from the draft-quotes store', async ({ page, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  await quoteSelection(page, para, para, 0, -1, { comment: 'keep me' })
  await expect.poll(() => draftQuotes(page)).toEqual([
    { text: 'First paragraph about the tokenizer.', comment: 'keep me' },
  ])

  await page.reload({ waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, Q)

  const card = quoteCards(page)
  await expect(card).toHaveCount(1)
  await expect(card.locator('.composer-quote-title')).toHaveText('keep me')
  await expect(card.locator('.composer-quote-line-quote')).toContainText('First paragraph about the tokenizer.')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: card × removes the whole quote card', async ({ page, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const card = await quoteSelection(page, para)
  await card.hover()
  await card.locator('.composer-quote-remove').click()
  await expect(quoteCards(page)).toHaveCount(0)
  await expect.poll(() => draftQuotes(page)).toEqual([])
  await expect.poll(() => draftValue(page)).toBe('')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: clicking a card reopens its comment editor; Delete removes the card', async ({ page, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  const card = await quoteSelection(page, para, para, 0, -1, { comment: 'first note' })
  await expect(card.locator('.composer-quote-title')).toHaveText('first note')

  await card.locator('.composer-quote-body').click()
  const popover = commentPopover(page)
  await expect(popover).toHaveCount(1)
  await expect(popover.locator('textarea')).toHaveValue('first note')
  await popover.locator('textarea').fill('edited note')
  await popover.getByRole('button', { name: 'Save' }).click()
  await expect(popover).toHaveCount(0)
  await expect(card.locator('.composer-quote-title')).toHaveText('edited note')
  await expect.poll(() => draftQuotes(page)).toEqual([
    { text: 'First paragraph about the tokenizer.', comment: 'edited note' },
  ])

  await card.locator('.composer-quote-body').click()
  await expect(commentPopover(page)).toHaveCount(1)
  await commentPopover(page).getByRole('button', { name: 'Delete' }).click()
  await expect(commentPopover(page)).toHaveCount(0)
  await expect(quoteCards(page)).toHaveCount(0)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: quote-only send ships just the quote block (empty body)', async ({ page, request, pageErrors }) => {
  const para = panel(page).locator('.msg.assistant .md p', { hasText: 'First paragraph about the tokenizer.' }).first()
  await quoteSelection(page, para, para, 0, -1, { comment: 'only a comment' })

  const wire = await sendAndRead(page, request, 'only a comment')
  expect(wire).toBe('> First paragraph about the tokenizer.\n\nonly a comment')
  // Sent card only — no prose block and no legacy quote chip.
  const sent = panel(page).locator('.msg.user', { hasText: 'only a comment' }).last()
  await expect(sent.locator('.prompt-comment-card')).toHaveCount(1)
  await expect(sent.locator('.quote-chip')).toHaveCount(0)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: legacy [Quote #N] draft migrates to a quote card on load', async ({ page, request, pageErrors }) => {
  // Pre-card drafts stored a `[Quote #1]` label in the text + a kind:'quote'
  // bodies entry. Loading one migrates it into a pending card (labels removed,
  // quote entries dropped from the paste bodies map) and persists the cleaned
  // shape.
  await seedDraft(
    page,
    'hello [Quote #1] world',
    { '1': { id: 1, content: '> quoted line', kind: 'quote' } },
  )
  const card = quoteCards(page)
  await expect(card).toHaveCount(1)
  await expect(card.locator('.composer-quote-title')).toHaveText('quoted line')
  await expect(editor(page)).not.toContainText('[Quote #1]')
  await expect.poll(() => draftQuotes(page)).toEqual([{ text: 'quoted line' }])

  const wire = await sendAndRead(page, request, 'hello')
  expect(wire).toBe('> quoted line\n\nhello world')

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})

test('quote: hand-typed blockquote text stays plain in the composer (no card)', async ({ page, request, pageErrors }) => {
  // Typed blockquote lines are ordinary editable text; only the selection →
  // popover flow produces quote cards. The SENT side still recognizes a
  // hand-typed run (no metadata) and renders the legacy inert quote chip.
  await editor(page).click()
  await page.keyboard.type('> hello')
  await expect(quoteCards(page)).toHaveCount(0)
  await expect.poll(() => draftValue(page)).toBe('> hello')

  const wire = await sendAndRead(page, request, 'hello')
  expect(wire).toBe('> hello')
  const sent = panel(page).locator('.msg.user', { hasText: 'hello' }).last()
  await expect(sent.locator('.quote-chip[data-quote-preview]')).toHaveCount(1)

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})
