import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { ProfilesSettingsTab } from './ProfilesSettingsTab'
import * as useProfiles from '../hooks/useProfiles'
import type { ProviderProfile } from '../types/config'

vi.mock('../hooks/useProfiles', () => ({ useProfiles: vi.fn() }))

// AnimatedCollapse (the fold animation) probes matchMedia/ResizeObserver,
// neither of which jsdom provides.
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})

afterEach(() => {
  cleanup()
})

const profiles: ProviderProfile[] = [
  {
    id: 'a',
    name: 'A',
    isActive: true,
    authTokenMasked: '****cdef',
    baseUrl: 'https://gw1',
    modelList: ['ma'],
    recapModel: 'r',
  },
  {
    id: 'b',
    name: 'B',
    isActive: false,
    authTokenMasked: undefined,
    baseUrl: 'https://gw2',
    modelList: ['mb'],
    recapModel: 'r',
  },
]

function mockUseProfiles() {
  vi.mocked(useProfiles.useProfiles).mockReturnValue({
    profiles,
    activeProfileId: 'a',
    refresh: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    activate: vi.fn(),
  })
}

describe('ProfilesSettingsTab', () => {
  /** Model ids of the expanded cards' model-list rows. Folded cards unmount
   *  their body, so this also tells whether a card is expanded. Inputs only
   *  render their value as a property, not as text, hence the DOM query. */
  const renderedModelIds = () =>
    [...document.querySelectorAll<HTMLInputElement>('input[aria-label^="Model ID"]')]
      .map((el) => el.value)

  /** The template dialog gates every "+ Add profile" flow. The dialog's own
   *  buttons must be scoped with `within` — the cards behind the modal also
   *  contain an "Add" button (the model-list row), which an unscoped query
   *  would happily hit and make the test pass for the wrong reason. */
  const openAddDialog = () => {
    fireEvent.click(screen.getByRole('button', { name: '+ Add profile' }))
    return screen.getByRole('dialog', { name: 'Add profile' })
  }
  const confirmAddDialog = () => {
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Add profile' })).getByRole('button', { name: 'Add' }))
  }

  it('renders one card per profile with the active badge', () => {
    mockUseProfiles()
    render(<ProfilesSettingsTab />)
    expect(screen.getByText('A')).toBeTruthy()
    expect(screen.getByText('B')).toBeTruthy()
    expect(screen.getByText('Active')).toBeTruthy()
  })

  it('expands the active profile by default and folds to the clicked one', () => {
    mockUseProfiles()
    render(<ProfilesSettingsTab />)
    // Active profile A is expanded by default (its model 'ma' is rendered);
    // inactive profile B is folded (its model 'mb' is not in the document).
    expect(renderedModelIds()).toEqual(['ma'])
    // Clicking B's header toggles the accordion: A folds, B opens.
    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    expect(renderedModelIds()).toEqual(['mb'])
  })

  it('lets a profile switch its wire protocol and saves the choice', async () => {
    const update = vi.fn().mockResolvedValue(undefined)
    vi.mocked(useProfiles.useProfiles).mockReturnValue({
      profiles,
      activeProfileId: 'a',
      refresh: vi.fn(),
      create: vi.fn(),
      update,
      remove: vi.fn(),
      activate: vi.fn(),
    })
    render(<ProfilesSettingsTab />)
    const protocol = screen.getByLabelText('Protocol') as HTMLSelectElement
    expect(protocol.value).toBe('anthropic')
    fireEvent.change(protocol, { target: { value: 'openai-chat' } })
    expect(screen.getByPlaceholderText('https://api.openai.com/v1')).toBeTruthy()
    fireEvent.click(within(document.querySelector('[data-profile-card="a"]')!).getByRole('button', { name: /^Save( changes)?$/i }))
    await vi.waitFor(() => {
      expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ protocol: 'openai-chat' }))
    })
  })

  describe('drag-reorder (dnd-kit)', () => {
    const multi: ProviderProfile[] = [
      {
        id: 'a',
        name: 'A',
        isActive: true,
        authTokenMasked: '****cdef',
        baseUrl: '',
        modelList: ['ma', 'mb', 'mc'],
        recapModel: '',
      },
    ]

    function mockMulti() {
      const update = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles: multi,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create: vi.fn(),
        update,
        remove: vi.fn(),
        activate: vi.fn(),
      })
      return update
    }

    /** Give the sortable rows real geometry — jsdom reports every rect
     *  as 0×0, which would collapse dnd-kit's closestCenter collision
     *  detection. Rows stack at 40px. */
    function primeRects(container: HTMLElement) {
      const list = container.querySelector<HTMLElement>('.settings-model-list')!
      list.querySelectorAll<HTMLElement>(':scope > .settings-model-row').forEach((el, i) => {
        el.getBoundingClientRect = () => rect(0, i * 40, 300, 38)
      })
    }

    function rect(x: number, y: number, w: number, h: number): DOMRect {
      return {
        x, y, width: w, height: h,
        top: y, left: x, right: x + w, bottom: y + h,
        toJSON: () => ({}),
      } as DOMRect
    }

    /** Pointer-press the grip, drag `toY`, release. ≥5px of travel activates
     *  dnd-kit's PointerSensor (see dnd/sensors.ts). TWO moves: the first
     *  crosses the activation distance, but droppable rects are measured
     *  asynchronously (rAF) after activation — the second move is what
     *  collision detection sees with real geometry. On release, dnd-kit
     *  removes its document-level click stopper on a 50ms timer, so callers
     *  must await this before firing further clicks. */
    async function dragGripTo(grip: HTMLElement, toY: number) {
      fireEvent.pointerDown(grip, { pointerId: 1, button: 0, buttons: 1, isPrimary: true, clientX: 150, clientY: 20 })
      act(() => {
        fireEvent.pointerMove(document, { pointerId: 1, buttons: 1, clientX: 150, clientY: toY })
        fireEvent.pointerMove(document, { pointerId: 1, buttons: 1, clientX: 150, clientY: toY })
      })
      fireEvent.pointerUp(document, { pointerId: 1, buttons: 0 })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
    }

    /** Model order, scoped to the list container — the DragOverlay ghost
     *  clone also renders a `.settings-model-row` and must not count. */
    const modelOrder = (container: HTMLElement) => {
      const list = container.querySelector<HTMLElement>('.settings-model-list')!
      return [...list.querySelectorAll<HTMLInputElement>(':scope > .settings-model-row > input[aria-label^="Model ID"]')].map((el) => el.value)
    }

    /** Grip (rank badge) of each row in the Available-Models list. */
    const modelGrips = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLElement>('.settings-model-list > .settings-model-row > .settings-model-rank')]

    it('reorders model rows via drag (drop below → insert after)', async () => {
      mockMulti()
      const { container } = render(<ProfilesSettingsTab />)
      primeRects(container)
      // The rank badge is the drag grip; drag 'ma' (y≈20) down to 'mc' (y≈100).
      const grips = modelGrips(container)
      expect(grips.length).toBe(3)
      await dragGripTo(grips[0], 100)
      expect(modelOrder(container)).toEqual(['mb', 'mc', 'ma'])
    })

    it('ignores a no-op drag (item back onto its own slot) and stays clean', async () => {
      const update = mockMulti()
      const { container } = render(<ProfilesSettingsTab />)
      primeRects(container)
      const grips = modelGrips(container)
      // Drag 'ma' and release back over its own row — order must not change.
      await dragGripTo(grips[0], 10)
      expect(modelOrder(container)).toEqual(['ma', 'mb', 'mc'])
      fireEvent.click(screen.getByRole('button', { name: /^Save( changes)?$/i }))
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith(
          'a',
          expect.objectContaining({ modelList: ['ma', 'mb', 'mc'] }),
        )
      })
    })

    it('marks the list dirty so Save flushes the new order', async () => {
      const update = mockMulti()
      const { container } = render(<ProfilesSettingsTab />)
      primeRects(container)
      const grips = modelGrips(container)
      await dragGripTo(grips[0], 100)
      expect(modelOrder(container)).toEqual(['mb', 'mc', 'ma'])
      // Unified Save in the modal calls the registered dirty callback, which
      // PUTs the profile. Click the card-level Save that appears when dirty.
      fireEvent.click(screen.getByRole('button', { name: /^Save( changes)?$/i }))
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith(
          'a',
          expect.objectContaining({ modelList: ['mb', 'mc', 'ma'] }),
        )
      })
    })

    it('exposes keyboard-sortable grips (a11y contract of dnd-kit)', () => {
      mockMulti()
      const { container } = render(<ProfilesSettingsTab />)
      const grips = modelGrips(container)
      expect(grips[0].getAttribute('aria-roledescription')).toBe('sortable')
      expect(grips[0].getAttribute('role')).toBe('button')
    })
  })

  describe('add profile focus', () => {
    const createdProfile: ProviderProfile = {
      id: 'new',
      name: 'New profile 3',
      isActive: false,
      authTokenMasked: undefined,
      baseUrl: '',
      modelList: [],
      recapModel: '',
    }

    function mockWithCreated() {
      const create = vi.fn().mockResolvedValue(createdProfile)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles: [...profiles, createdProfile],
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      return create
    }

    // happy-dom implements scrollIntoView natively; the focus test replaces it
    // with a spy, and this puts the real method back so nothing leaks.
    const originalScrollIntoView = Element.prototype.scrollIntoView
    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView
    })

    it('expands the newly created card (collapsing the others) and focuses its Name input', async () => {
      mockWithCreated()
      const scrollIntoView = vi.fn()
      ;(Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = scrollIntoView
      render(<ProfilesSettingsTab />)
      // Default state: the active card A is open, everything else folded.
      expect(renderedModelIds()).toEqual(['ma'])
      // The template dialog gates the create; the preselected active profile
      // is what the historic behavior used, so confirming unchanged works.
      openAddDialog()
      confirmAddDialog()
      const input = await vi.waitFor(() => {
        const el = document.querySelector<HTMLInputElement>('[data-profile-card="new"] [data-profile-name-input]')
        expect(el).not.toBeNull()
        expect(document.activeElement).toBe(el)
        return el!
      })
      // The default name is selected so typing replaces it outright.
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe(input.value.length)
      // The fresh card scrolled into view…
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView.mock.instances[0]).toBe(input.closest('[data-profile-card="new"]'))
      // …and every other card folded.
      expect(renderedModelIds()).toEqual([])
    })

    it('guards against a double-click creating two profiles', async () => {
      // Never-resolving create: the request stays in flight for the whole test.
      const create = vi.fn(() => new Promise<ProviderProfile>(() => {}))
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      const add = screen.getByRole('button', { name: '+ Add profile' })
      // The template dialog gates the create; confirm starts it in flight and
      // the dialog STAYS OPEN (busy) until the create settles.
      openAddDialog()
      confirmAddDialog()
      const dialog = screen.getByRole('dialog', { name: 'Add profile' })
      const confirm = within(dialog).getByRole('button', { name: 'Adding...' }) as HTMLButtonElement
      expect(confirm.disabled).toBe(true)
      // jsdom still dispatches clicks to disabled buttons — the handler guard
      // is the real protection; disabled is the affordance.
      fireEvent.click(confirm)
      expect(create).toHaveBeenCalledTimes(1)
      expect((add as HTMLButtonElement).disabled).toBe(true)
    })

    it('keeps the dialog open with the error on a failed create, so the choice survives for a retry', async () => {
      const create = vi.fn().mockRejectedValue(new Error('profile not found'))
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      openAddDialog()
      confirmAddDialog()
      // Failure: the dialog must still be there, the server error shown
      // inside it — closing it would throw away the picked template.
      await vi.waitFor(() => {
        expect(within(screen.getByRole('dialog', { name: 'Add profile' })).getByText('profile not found')).toBeTruthy()
      })
    })

    it('does not show the previous attempt error when the dialog is reopened', async () => {
      const create = vi.fn()
        .mockRejectedValueOnce(new Error('stale error'))
        .mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      // First attempt fails; the error shows in the dialog.
      openAddDialog()
      confirmAddDialog()
      await vi.waitFor(() => {
        expect(within(screen.getByRole('dialog', { name: 'Add profile' })).getByText('stale error')).toBeTruthy()
      })
      // Cancel, then reopen — the fresh dialog must not carry the old error.
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Add profile' })).getByRole('button', { name: 'Cancel' }))
      const dialog = openAddDialog()
      expect(within(dialog).queryByText('stale error')).toBeNull()
    })

    // NOTE: the pre-dialog test "accordion toggle during the in-flight create
    // wins over the focus hand-off" was removed with the takeover machinery:
    // the create only starts from the template dialog now, which holds a
    // full-viewport busy modal (Escape/backdrop blocked) for the whole
    // in-flight window, so nothing can toggle the accordion mid-create.

    it('does not fold every card when the created profile never lands (refresh failed)', async () => {
      // POST succeeds but the follow-up refresh never adds the card (its id is
      // absent from `profiles`): the accordion must fall back to the active
      // card instead of pinning a phantom and folding everything shut.
      const create = vi.fn().mockResolvedValue({ ...createdProfile, id: 'phantom' })
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      openAddDialog()
      confirmAddDialog()
      await vi.waitFor(() => {
        expect(create).toHaveBeenCalledTimes(1)
        expect(renderedModelIds()).toEqual(['ma'])
      })
    })

    it('drops the focus hand-off after 10s so a late-landing refresh cannot yank the UI', async () => {
      vi.useFakeTimers()
      try {
        let resolveCreate!: (p: ProviderProfile) => void
        const create = vi.fn(() => new Promise<ProviderProfile>((r) => { resolveCreate = r }))
        vi.mocked(useProfiles.useProfiles).mockReturnValue({
          profiles, // the card is NOT in the list — the follow-up refresh failed
          activeProfileId: 'a',
          refresh: vi.fn(),
          create,
          update: vi.fn(),
          remove: vi.fn(),
          activate: vi.fn(),
        })
        const { rerender } = render(<ProfilesSettingsTab />)
        openAddDialog()
        confirmAddDialog()
        await act(async () => {
          resolveCreate(createdProfile)
          await Promise.resolve()
        })
        // The hand-off expires before the card ever lands…
        vi.advanceTimersByTime(10_000)
        // …then a much later refresh finally lands it.
        vi.mocked(useProfiles.useProfiles).mockReturnValue({
          profiles: [...profiles, createdProfile],
          activeProfileId: 'a',
          refresh: vi.fn(),
          create,
          update: vi.fn(),
          remove: vi.fn(),
          activate: vi.fn(),
        })
        rerender(<ProfilesSettingsTab />)
        // The card joins folded — no accordion jump, no stolen focus.
        expect(renderedModelIds()).toEqual(['ma'])
        expect(document.querySelector('[data-profile-card="new"] [data-profile-name-input]')).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('add profile dialog', () => {
    it('opens the template dialog on + Add profile, preselected to the active profile', () => {
      mockUseProfiles()
      render(<ProfilesSettingsTab />)
      const dialog = openAddDialog()
      // The active profile is preselected — the historic default — and Blank
      // is offered alongside it.
      expect((within(dialog).getByRole('radio', { name: /^A / }) as HTMLInputElement).checked).toBe(true)
      expect((within(dialog).getByRole('radio', { name: /^Blank/ }) as HTMLInputElement).checked).toBe(false)
    })

    it('cancels without creating', () => {
      const create = vi.fn()
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      openAddDialog()
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Add profile' })).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('dialog', { name: 'Add profile' })).toBeNull()
      expect(create).not.toHaveBeenCalled()
    })

    it('creates with template "blank" when Blank is picked and confirmed', async () => {
      const create = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      openAddDialog()
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Add profile' })).getByRole('radio', { name: /^Blank/ }))
      confirmAddDialog()
      await vi.waitFor(() => {
        expect(create).toHaveBeenCalledWith({ name: 'New profile 3', template: 'blank' })
      })
    })

    it('creates with the preselected active profile id when confirmed unchanged', async () => {
      const create = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create,
        update: vi.fn(),
        remove: vi.fn(),
        activate: vi.fn(),
      })
      render(<ProfilesSettingsTab />)
      openAddDialog()
      confirmAddDialog()
      await vi.waitFor(() => {
        expect(create).toHaveBeenCalledWith({ name: 'New profile 3', template: 'a' })
      })
    })
  })

  describe('recap model select', () => {
    const stored: ProviderProfile[] = [
      {
        id: 'a',
        name: 'A',
        isActive: true,
        authTokenMasked: '****cdef',
        baseUrl: 'https://gw1',
        modelList: ['vendor/listed'],
        // Stored, but NOT in this profile's model list (e.g. carried over
        // from another subscription).
        recapModel: 'vendor/unlisted',
      },
    ]

    function mockStored() {
      const update = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles: stored,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create: vi.fn(),
        update,
        remove: vi.fn(),
        activate: vi.fn(),
      })
      return update
    }

    it('renders a stored model that is absent from the list, rather than blank', () => {
      mockStored()
      render(<ProfilesSettingsTab />)
      const select = screen.getByLabelText('Recap Model') as HTMLSelectElement
      // Without a matching <option> the select renders blank while still
      // holding a model id — the invisible state that hid this bug.
      expect(select.value).toBe('vendor/unlisted')
      expect(screen.getByRole('option', { name: /vendor\/unlisted/ })).toBeTruthy()
    })

    it('sends null when (default) is picked, so the server clears the stored model', async () => {
      const update = mockStored()
      render(<ProfilesSettingsTab />)
      fireEvent.change(screen.getByLabelText('Recap Model'), { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: /^Save( changes)?$/i }))
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ recapModel: null }))
      })
    })
  })

  describe('inline model-id editing', () => {
    /** Three models; the recap model points at one of them so rename/remove
     *  reference-following is observable. */
    const editable: ProviderProfile[] = [
      {
        id: 'a',
        name: 'A',
        isActive: true,
        authTokenMasked: '****cdef',
        baseUrl: 'https://gw1',
        modelList: ['ma', 'mb', 'mc'],
        recapModel: 'ma',
      },
    ]

    function mockEditable() {
      const update = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles: editable,
        activeProfileId: 'a',
        refresh: vi.fn(),
        create: vi.fn(),
        update,
        remove: vi.fn(),
        activate: vi.fn(),
      })
      return update
    }

    /** Row inputs of the Available-Models list, in order. The add-row's
     *  "New model ID" input is excluded by the accessible name. */
    const rowInputs = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLInputElement>('.settings-model-list > .settings-model-row input[aria-label^="Model ID"]')]

    const saveAll = () => fireEvent.click(screen.getByRole('button', { name: /^Save( changes)?$/i }))

    it('renders each model id as an editable input, not a static chip', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb', 'mc'])
      expect(container.querySelector('.settings-model-list > .settings-model-row > code')).toBeNull()
    })

    it('commits a trimmed rename on Enter and flushes the new id on Save', async () => {
      const update = mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[1], { target: { value: '  mb-renamed  ' } })
      fireEvent.keyDown(rowInputs(container)[1], { key: 'Enter' })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb-renamed', 'mc'])
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ modelList: ['ma', 'mb-renamed', 'mc'] }))
      })
    })

    it('commits a rename on blur', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[0], { target: { value: 'ma2' } })
      fireEvent.blur(rowInputs(container)[0])
      expect(rowInputs(container)[0].value).toBe('ma2')
    })

    it('reverts on Escape — the keydown blur must not resurrect the edit', async () => {
      const update = mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = rowInputs(container)[0]
      // Focused so the Escape handler's synchronous blur() really fires blur
      // with the pre-Escape draft still in the handler's closure.
      act(() => { input.focus() })
      fireEvent.change(input, { target: { value: 'oops' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(rowInputs(container)[0].value).toBe('ma')
      // A later blur (clicking away) must not commit a cancelled draft either.
      fireEvent.blur(rowInputs(container)[0])
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb', 'mc'])
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ modelList: ['ma', 'mb', 'mc'] }))
      })
    })

    it('reverts an empty commit — removing a row stays the × button', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[1], { target: { value: '   ' } })
      fireEvent.keyDown(rowInputs(container)[1], { key: 'Enter' })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb', 'mc'])
    })

    it('reverts a commit that collides with another row', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[1], { target: { value: 'mc' } })
      fireEvent.keyDown(rowInputs(container)[1], { key: 'Enter' })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb', 'mc'])
    })

    it('rewrites the recap reference to the renamed id, leaving other ids alone', async () => {
      const update = mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      // recapModel points at 'ma'.
      fireEvent.change(rowInputs(container)[0], { target: { value: 'ma-new' } })
      fireEvent.keyDown(rowInputs(container)[0], { key: 'Enter' })
      expect((screen.getByLabelText('Recap Model') as HTMLSelectElement).value).toBe('ma-new')
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          recapModel: 'ma-new',
        }))
      })
    })

    it('keeps the default slot and row order when the first row is renamed', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[0], { target: { value: 'ma-default-new' } })
      fireEvent.keyDown(rowInputs(container)[0], { key: 'Enter' })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma-default-new', 'mb', 'mc'])
      const rows = [...container.querySelectorAll('.settings-model-list > .settings-model-row')]
      expect(rows[0].classList.contains('default')).toBe(true)
      expect(rows[1].classList.contains('default')).toBe(false)
    })

    it('keeps focus on the row input while typing', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = rowInputs(container)[1]
      act(() => { input.focus() })
      fireEvent.change(input, { target: { value: 'm' } })
      fireEvent.change(input, { target: { value: 'mb' } })
      fireEvent.change(input, { target: { value: 'mb!' } })
      // A remount mid-edit (row key tied to the uncommitted text) drops focus.
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe('mb!')
    })

    it('keeps focus on the row input through an Enter commit', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = rowInputs(container)[1]
      act(() => { input.focus() })
      fireEvent.change(input, { target: { value: 'mb-new' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      // Remounting the row on commit (key tied to the id string) drops focus.
      expect(rowInputs(container)[1].value).toBe('mb-new')
      expect(document.activeElement).toBe(rowInputs(container)[1])
    })

    it('ignores Enter while an IME composition is being confirmed', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = rowInputs(container)[0]
      // Surround with spaces so a commit (which trims) is observable: the
      // draft must survive the Enter untrimmed and uncommitted.
      fireEvent.change(input, { target: { value: '  合成中  ' } })
      // Enter confirms a CJK candidate; committing here would save a
      // half-composed id and steal the IME's confirm key. jsdom's
      // KeyboardEventInit doesn't reliably carry isComposing, so define it
      // on the instance (matching RichPromptInput.test.ts's pattern).
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      Object.defineProperty(event, 'isComposing', { value: true })
      // act() so any state from the handler flushes before asserting — a raw
      // dispatch outside act leaves the DOM one render behind.
      act(() => { input.dispatchEvent(event) })
      expect(rowInputs(container)[0].value).toBe('  合成中  ')
      // A plain Enter afterwards (composition ended) commits the trim.
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['合成中', 'mb', 'mc'])
    })

    it('ignores Enter on the add-row while an IME composition is being confirmed', () => {
      mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = screen.getByLabelText('New model ID')
      fireEvent.change(input, { target: { value: '合成中' } })
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      Object.defineProperty(event, 'isComposing', { value: true })
      act(() => { input.dispatchEvent(event) })
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mb', 'mc'])
      expect((screen.getByLabelText('New model ID') as HTMLInputElement).value).toBe('合成中')
    })

    it('commits a pending draft when the card folds (body unmounts without blur)', async () => {
      const update = vi.fn().mockResolvedValue(undefined)
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles: [
          ...editable,
          { ...editable[0], id: 'b', name: 'B', isActive: false, modelList: ['mb-only'], recapModel: '' },
        ],
        activeProfileId: 'a',
        refresh: vi.fn(),
        create: vi.fn(),
        update,
        remove: vi.fn(),
        activate: vi.fn(),
      })
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[0], { target: { value: '  ma-folded  ' } })
      // Clicking B's header folds A. AnimatedCollapse unmounts the body —
      // no blur ever fires (unlike a browser click, which blurs first), so
      // the draft must commit on unmount instead of being left behind.
      fireEvent.click(screen.getByRole('button', { name: 'B' }))
      // The active card's header button concatenates its name and the Active
      // badge ("A Active") into its accessible name.
      fireEvent.click(screen.getByRole('button', { name: 'A Active' }))
      // Committed (trimmed), not still sitting in the input as a draft.
      expect(rowInputs(container)[0].value).toBe('ma-folded')
      // Two cards are mounted — scope the Save to card A.
      fireEvent.click(
        within(container.querySelector('[data-profile-card="a"]')!).getByRole('button', { name: /^Save( changes)?$/i }),
      )
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ modelList: ['ma-folded', 'mb', 'mc'] }))
      })
    })

    it('a same-row Remove click after typing still removes the row', async () => {
      const update = mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      // Point the recap select at the row that is about to be removed, so the
      // unlink-on-remove behavior stays observable.
      fireEvent.change(screen.getByLabelText('Recap Model'), { target: { value: 'mb' } })
      const input = rowInputs(container)[1]
      act(() => { input.focus() })
      fireEvent.change(input, { target: { value: 'mb-new' } })
      const removeBtn = container
        .querySelectorAll('.settings-model-list > .settings-model-row')[1]
        .querySelector('button[aria-label="Remove"]')!
      // Browsers blur the input on the button's mousedown (focus moves). If
      // that blur's commit remounts the row (key = the id string), the button
      // dies before mouseup and the click never lands.
      fireEvent.mouseDown(removeBtn)
      fireEvent.blur(input)
      fireEvent.click(removeBtn)
      expect(rowInputs(container).map((el) => el.value)).toEqual(['ma', 'mc'])
      // The recap select pointed at 'mb' (the renamed 'mb-new'): removing the
      // row must unlink it too — not leave the card pointing at a model the
      // list no longer has.
      expect((screen.getByLabelText('Recap Model') as HTMLSelectElement).value).toBe('')
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelList: ['ma', 'mc'],
          recapModel: null,
        }))
      })
    })

    it('blur-commit flushes the renamed id like Enter does', async () => {
      const update = mockEditable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.change(rowInputs(container)[2], { target: { value: 'mc-new' } })
      fireEvent.blur(rowInputs(container)[2])
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelList: ['ma', 'mb', 'mc-new'],
        }))
      })
    })
  })

  describe('model capabilities', () => {
    /** One catalog route, one declared gateway route, and one declaration with
     *  no served id (the orphan bucket). */
    const capable: ProviderProfile[] = [
      {
        id: 'a',
        name: 'A',
        isActive: true,
        authTokenMasked: '****cdef',
        baseUrl: 'https://gw1',
        modelList: ['claude-opus-4-8', 'vendor/unknown'],
        modelCapabilities: {
          'vendor/unknown': { thinking: true, effort: ['low', 'high'] },
          'vendor/orphan': { fastMode: true },
        },
        modelContextWindows: {
          'claude-opus-4-8': 200_000,
          'vendor/unknown': 128_000,
          'vendor/orphan': 64_000,
        },
        maxOutputTokens: 96_000,
        modelMaxOutputTokens: {
          'claude-opus-4-8': 32_000,
          'vendor/unknown': 48_000,
          'vendor/orphan': 16_000,
        },
        recapModel: '',
      },
    ]

    function mockCapable(update = vi.fn().mockResolvedValue(undefined), profiles = capable) {
      vi.mocked(useProfiles.useProfiles).mockReturnValue({
        profiles,
        activeProfileId: 'a',
        globalMaxOutputTokens: 128_000,
        refresh: vi.fn(),
        create: vi.fn(),
        update,
        remove: vi.fn(),
        activate: vi.fn(),
      })
      return update
    }

    const capRow = (container: HTMLElement, model: string) =>
      container.querySelector<HTMLElement>(`[data-capability-row="${model}"]`)!
    /** The row carries its own expanded editor now, so scoping the controls to
     *  the row is enough (there is no sibling wrapper anymore). */
    const capWrap = (container: HTMLElement, model: string) =>
      capRow(container, model)
    /** Thinking and fast mode share option names ("On"/"Off"), so a query has
     *  to be scoped to the radiogroup by its label, not just the row. */
    const capGroup = (container: HTMLElement, model: string, name: 'Thinking' | 'Fast mode') =>
      within(capWrap(container, model)).getByRole('radiogroup', { name })
    const saveAll = () => fireEvent.click(screen.getByRole('button', { name: /^Save( changes)?$/i }))
    const openEditor = (container: HTMLElement, model: string) =>
      fireEvent.click(within(capRow(container, model)).getByRole('button', { name: 'Edit model settings' }))

    it('derives each row from the shared resolver and labels its source', () => {
      mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      const catalogRow = capRow(container, 'claude-opus-4-8')
      expect(within(catalogRow).getByText('catalog')).toBeTruthy()
      expect(within(catalogRow).getByText('Low / Medium / High / XHigh / Max · Default High')).toBeTruthy()
      const declaredRow = capRow(container, 'vendor/unknown')
      expect(within(declaredRow).getByText('declared')).toBeTruthy()
      expect(within(declaredRow).getByText('Low / High')).toBeTruthy()
      // The orphan declaration has no serveable row but must stay visible.
      expect(container.querySelector('[data-capability-orphan="vendor/orphan"]')).toBeTruthy()
    })

    it('shows the context size read-only in the summary until the editor opens', () => {
      mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      const row = capRow(container, 'claude-opus-4-8')
      // The summary carries the effective value as text…
      expect(within(row).getByText('200K')).toBeTruthy()
      // …and the input only exists once Edit opens the editor.
      expect(within(row).queryByLabelText('Context window for claude-opus-4-8')).toBeNull()
      openEditor(container, 'claude-opus-4-8')
      const input = within(row).getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement
      expect(input.value).toBe('200K')
      // The accepted formats are documented next to the input and linked to it
      // for assistive tech (the visible label also prefixes the accessible name).
      const hint = document.getElementById(input.getAttribute('aria-describedby')!)
      expect(hint?.textContent).toMatch(/Accepts 1M, 128K, 1.5M or a token count/)
    })

    it('shows each configured context size in human units', () => {
      mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      expect((screen.getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement).value)
        .toBe('200K')
      // Opening another row's editor closes the previous one.
      openEditor(container, 'vendor/unknown')
      expect((screen.getByLabelText('Context window for vendor/unknown') as HTMLInputElement).value)
        .toBe('128K')
    })

    it('leaves an unset context size blank with the 1M default in the placeholder', () => {
      const unset = [{ ...capable[0], modelContextWindows: undefined }]
      mockCapable(vi.fn(), unset as ProviderProfile[])
      const { container } = render(<ProfilesSettingsTab />)
      // The summary names the inherited default instead of leaving a blank.
      expect(within(capRow(container, 'claude-opus-4-8')).getByText('1M (default)')).toBeTruthy()
      openEditor(container, 'claude-opus-4-8')
      const input = screen.getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement
      expect(input.value).toBe('')
      expect(input.placeholder).toBe('1M (default)')
    })

    it('saves a typed context size as tokens and preserves unserved entries', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const input = screen.getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement
      fireEvent.change(input, { target: { value: '512K' } })
      fireEvent.blur(input)
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelContextWindows: {
            'claude-opus-4-8': 512_000,
            'vendor/unknown': 128_000,
            'vendor/orphan': 64_000,
          },
        }))
      })
    })

    it('clearing the field removes the override instead of writing zero', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const input = screen.getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement
      fireEvent.change(input, { target: { value: '' } })
      fireEvent.blur(input)
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelContextWindows: { 'vendor/unknown': 128_000, 'vendor/orphan': 64_000 },
        }))
      })
    })

    it('marks an unparseable context size while typing and reverts on commit', () => {
      mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const input = screen.getByLabelText('Context window for claude-opus-4-8') as HTMLInputElement
      fireEvent.change(input, { target: { value: '1.2.3M' } })
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(within(capRow(container, 'claude-opus-4-8')).getByText(/Unrecognized context size/))
        .toBeTruthy()
      // An unparseable draft is discarded on commit, not written.
      fireEvent.blur(input)
      expect(input.value).toBe('200K')
      expect(input.getAttribute('aria-invalid')).toBeNull()
    })

    it('starts a newly added model at 1M', async () => {
      const update = mockCapable()
      render(<ProfilesSettingsTab />)
      fireEvent.change(screen.getByLabelText('New model ID'), { target: { value: 'vendor/new' } })
      fireEvent.click(screen.getByRole('button', { name: 'Add' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelList: ['claude-opus-4-8', 'vendor/unknown', 'vendor/new'],
          modelContextWindows: {
            'claude-opus-4-8': 200_000,
            'vendor/unknown': 128_000,
            'vendor/orphan': 64_000,
            'vendor/new': 1_000_000,
          },
        }))
      })
    })

    it('spells out what Inherit would resolve to', () => {
      mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      // Thinking is inherited from the catalog (on), effort has 5 levels.
      expect(within(capGroup(container, 'claude-opus-4-8', 'Thinking')).getByRole('radio', { name: 'Inherit (on)' })).toBeTruthy()
      expect(within(wrap).getByRole('button', { name: 'Inherit (Low / Medium / High / XHigh / Max)' })).toBeTruthy()
    })

    it('saves only the fields the user actually declared', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      fireEvent.click(within(capGroup(container, 'claude-opus-4-8', 'Thinking')).getByRole('radio', { name: 'On' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: {
            'claude-opus-4-8': { thinking: true },
            // The untouched declaration rides along unchanged — a save is a
            // whole-map replacement, not a patch of one row.
            'vendor/unknown': { thinking: true, effort: ['low', 'high'] },
            'vendor/orphan': { fastMode: true },
          },
        }))
      })
    })

    it('refuses malformed declarations at the JSON door with the shared rule text', () => {
      const update = mockCapable()
      render(<ProfilesSettingsTab />)
      fireEvent.click(screen.getByRole('button', { name: 'Edit JSON' }))
      fireEvent.change(screen.getByLabelText('modelCapabilities JSON'), {
        target: { value: JSON.stringify({ 'claude-opus-4-8': { reasoningEfforts: { low: '   ' } } }) },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(screen.getByText(/claude-opus-4-8: level low needs a non-empty API value/)).toBeTruthy()
      expect(screen.getByLabelText('modelCapabilities JSON')).toBeTruthy()
      expect(update).not.toHaveBeenCalled()
    })

    it('keeps the section and its orphan on screen when the model list is empty', () => {
      const empty = [{ ...capable[0], modelList: [] as string[], modelCapabilities: { 'vendor/orphan': { fastMode: true } } }]
      mockCapable(vi.fn(), empty as ProviderProfile[])
      const { container } = render(<ProfilesSettingsTab />)
      // No model row, but the declarations are still reachable: an entry for an
      // id outside the list can be removed here.
      expect(screen.getByText(/This profile serves no models yet/)).toBeTruthy()
      expect(container.querySelectorAll('[data-capability-row]')).toHaveLength(0)
      expect(container.querySelector('[data-capability-orphan="vendor/orphan"]')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Edit JSON' })).toBeTruthy()
    })

    it('keeps an orphan declaration reachable without a model row', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      fireEvent.click(screen.getByRole('button', { name: 'Edit JSON' }))
      fireEvent.change(screen.getByLabelText('modelCapabilities JSON'), {
        target: { value: JSON.stringify({ 'vendor/orphan': { fastMode: true } }) },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalled()
        const orphan = container.querySelector<HTMLElement>('[data-capability-orphan="vendor/orphan"]')!
        expect(orphan).toBeTruthy()
      })
      expect(within(container.querySelector<HTMLElement>('[data-capability-orphan="vendor/orphan"]')!)
        .getByRole('button', { name: 'Remove' })).toBeTruthy()
    })

    it('shows an empty-id entry as an undeletable orphan, not as a blank row', () => {
      const withEmptyId = [{
        ...capable[0],
        modelCapabilities: { '': { thinking: true }, 'vendor/orphan': { fastMode: true } },
      }]
      mockCapable(vi.fn(), withEmptyId as ProviderProfile[])
      const { container } = render(<ProfilesSettingsTab />)
      const row = container.querySelector<HTMLElement>('[data-capability-orphan=""]')!
      expect(within(row).getByText('(empty id)')).toBeTruthy()
      // It cannot be promoted into the model list — there is no id to serve.
      expect(within(row).getByRole('button', { name: 'Add to model list' }).hasAttribute('disabled'))
        .toBe(true)
      expect(within(row).getByRole('button', { name: 'Remove' }).hasAttribute('disabled')).toBe(false)
    })

    it('edits custom reasoning levels, API values and the default level', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      fireEvent.click(within(wrap).getByRole('button', { name: 'Custom' }))
      // Inherited five levels seed the explicit rows with identity API values.
      const maxValue = within(wrap).getByLabelText('Max API value') as HTMLInputElement
      expect(maxValue.value).toBe('max')
      fireEvent.change(maxValue, { target: { value: 'ultra' } })
      const defaultSelect = within(wrap).getByLabelText('Default level') as HTMLSelectElement
      expect(defaultSelect.value).toBe('')
      fireEvent.change(defaultSelect, { target: { value: 'max' } })
      // Delete a level and add it back from the ladder.
      fireEvent.click(within(wrap).getByRole('button', { name: 'Delete level Medium' }))
      expect(within(wrap).queryByLabelText('Medium API value')).toBeNull()
      fireEvent.click(within(wrap).getByRole('button', { name: 'Add level' }))
      expect(within(wrap).getByLabelText('Medium API value')).toBeTruthy()
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: expect.objectContaining({
            'claude-opus-4-8': expect.objectContaining({
              reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'ultra' },
              defaultEffort: 'max',
            }),
          }),
        }))
      })
    })

    it('accepts opaque level ids, blank API values and blocks duplicate ids', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      fireEvent.click(within(wrap).getByRole('button', { name: 'Custom' }))
      fireEvent.change(within(wrap).getByLabelText('Level 1'), { target: { value: 'minimal' } })
      fireEvent.blur(within(wrap).getByLabelText('Level 1'))
      fireEvent.change(within(wrap).getByLabelText('Minimal API value'), { target: { value: '' } })
      fireEvent.click(within(wrap).getByRole('button', { name: 'Add Off' }))
      expect(within(wrap).getByLabelText('Off API value')).toBeTruthy()
      // A duplicate id is refused in place, before it can overwrite another row.
      fireEvent.change(within(wrap).getByLabelText('Level 2'), { target: { value: 'minimal' } })
      expect((within(wrap).getByLabelText('Level 2') as HTMLInputElement).value).toBe('minimal')
      expect(within(wrap).getByRole('alert').textContent).toContain('already')
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: expect.objectContaining({
            'claude-opus-4-8': expect.objectContaining({
              reasoningEfforts: {
                minimal: null,
                medium: 'medium',
                high: 'high',
                xhigh: 'xhigh',
                max: 'max',
                off: null,
              },
            }),
          }),
        }))
      })
    })

    it('does not wipe custom edits when the active Custom chip is clicked again', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      fireEvent.click(within(wrap).getByRole('button', { name: 'Custom' }))
      fireEvent.change(within(wrap).getByLabelText('Max API value'), { target: { value: 'ultra' } })
      fireEvent.click(within(wrap).getByRole('button', { name: 'Custom' }))
      expect((within(wrap).getByLabelText('Max API value') as HTMLInputElement).value).toBe('ultra')
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: expect.objectContaining({
            'claude-opus-4-8': expect.objectContaining({
              reasoningEfforts: expect.objectContaining({ max: 'ultra' }),
            }),
          }),
        }))
      })
    })

    it('lets Inherit declare a default override without copying the inherited levels', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      fireEvent.change(within(wrap).getByLabelText('Default level'), { target: { value: 'max' } })
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenLastCalledWith('a', expect.objectContaining({
          modelCapabilities: expect.objectContaining({
            'claude-opus-4-8': { defaultEffort: 'max' },
          }),
        }))
      })
    })

    it('clears declared levels and the default when switching to Inherit', async () => {
      const update = mockCapable()
      const declared = [{
        ...capable[0],
        modelCapabilities: {
          ...capable[0].modelCapabilities,
          'claude-opus-4-8': { reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'high' },
        },
      }]
      mockCapable(update, declared)
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      // The default override is visible in Inherit state, not hidden.
      expect((within(wrap).getByLabelText('Default level') as HTMLSelectElement).value).toBe('high')
      fireEvent.click(within(wrap).getByRole('button', { name: 'Inherit (Low / Medium / High / XHigh / Max)' }))
      saveAll()
      await vi.waitFor(() => {
        const payload = update.mock.calls.at(-1)?.[1] as { modelCapabilities: Record<string, unknown> | null }
        expect(payload.modelCapabilities?.['claude-opus-4-8']).toBeUndefined()
      })
    })

    it('canonicalizes a legacy effort array entered through the JSON door', async () => {
      const update = mockCapable()
      render(<ProfilesSettingsTab />)
      fireEvent.click(screen.getByRole('button', { name: 'Edit JSON' }))
      fireEvent.change(screen.getByLabelText('modelCapabilities JSON'), {
        target: { value: JSON.stringify({ 'vendor/unknown': { effort: ['low', 'max'] } }) },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: {
            'vendor/unknown': { reasoningEfforts: { low: 'low', max: 'max' } },
          },
        }))
      })
    })

    it('switching to None declares reasoningEfforts false and drops the default', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      const wrap = capWrap(container, 'claude-opus-4-8')
      fireEvent.click(within(wrap).getByRole('button', { name: 'None' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelCapabilities: expect.objectContaining({
            'claude-opus-4-8': { reasoningEfforts: false },
          }),
        }))
      })
    })

    it('says a saved declaration is behind, and offers the restart that is missing', async () => {
      const update = mockCapable(vi.fn().mockResolvedValue({
        apply: { changed: true, pending: ['s1'] },
      }))
      const { container } = render(<ProfilesSettingsTab />)
      openEditor(container, 'claude-opus-4-8')
      fireEvent.click(within(capGroup(container, 'claude-opus-4-8', 'Thinking')).getByRole('radio', { name: 'Off' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalled()
        expect(screen.getByText(/Saved — 1 running session still uses the previous model settings/))
          .toBeTruthy()
      })
      // Singular wording, and the action that actually applies it.
      expect(screen.getByRole('button', { name: 'Restart it' })).toBeTruthy()
    })

    it('never claims sessions are behind when the saved map did not change', async () => {
      // A change to the name only: `changed` is false, and a pending list that
      // contradicts it is ignored rather than announced.
      const update = mockCapable(vi.fn().mockResolvedValue({
        apply: { changed: false, pending: ['s1', 's2'] },
      }))
      const { container } = render(<ProfilesSettingsTab />)
      const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Profile name"]')
        ?? container.querySelector<HTMLInputElement>('input[value="A"]')!
      fireEvent.change(nameInput, { target: { value: 'A2' } })
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalled()
        expect(screen.getByText(/Saved — the model settings did not change/)).toBeTruthy()
      })
      expect(screen.queryByRole('button', { name: /Restart (it|them)/ })).toBeNull()
    })

    it('clears the whole map through Restore defaults', async () => {
      const update = mockCapable()
      render(<ProfilesSettingsTab />)
      fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }))
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({ modelCapabilities: null }))
      })
    })

    it('removes a model and its declaration together', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      const row = container.querySelectorAll('.settings-model-list > .settings-model-row')[1]
      fireEvent.click(row.querySelector('button[aria-label="Remove"]')!)
      expect(screen.getByText(/Removed the vendor\/unknown declaration/)).toBeTruthy()
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelList: ['claude-opus-4-8'],
          modelCapabilities: { 'vendor/orphan': { fastMode: true } },
          modelContextWindows: { 'claude-opus-4-8': 200_000, 'vendor/orphan': 64_000 },
          modelMaxOutputTokens: { 'claude-opus-4-8': 32_000, 'vendor/orphan': 16_000 },
        }))
      })
    })

    it('carries a declaration along with a model rename', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      const input = container.querySelectorAll<HTMLInputElement>(
        '.settings-model-list > .settings-model-row input[aria-label^="Model ID"]',
      )[1]
      fireEvent.change(input, { target: { value: 'vendor/renamed' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          modelList: ['claude-opus-4-8', 'vendor/renamed'],
          modelCapabilities: {
            'vendor/renamed': { thinking: true, effort: ['low', 'high'] },
            'vendor/orphan': { fastMode: true },
          },
          modelContextWindows: {
            'claude-opus-4-8': 200_000,
            'vendor/renamed': 128_000,
            'vendor/orphan': 64_000,
          },
          modelMaxOutputTokens: {
            'claude-opus-4-8': 32_000,
            'vendor/renamed': 48_000,
            'vendor/orphan': 16_000,
          },
        }))
      })
    })

    it('edits the profile default and a per-model cap, and sends both on save', async () => {
      const update = mockCapable()
      const { container } = render(<ProfilesSettingsTab />)
      const profileCap = screen.getByLabelText('Default output cap for this profile') as HTMLInputElement
      expect(profileCap.value).toBe('96K')
      fireEvent.change(profileCap, { target: { value: '64K' } })
      fireEvent.blur(profileCap)

      openEditor(container, 'claude-opus-4-8')
      const modelCap = within(capRow(container, 'claude-opus-4-8'))
        .getByLabelText('Output cap for claude-opus-4-8') as HTMLInputElement
      expect(modelCap.value).toBe('32K')
      fireEvent.change(modelCap, { target: { value: '48K' } })
      fireEvent.blur(modelCap)

      saveAll()
      await vi.waitFor(() => {
        expect(update).toHaveBeenCalledWith('a', expect.objectContaining({
          maxOutputTokens: 64_000,
          modelMaxOutputTokens: { 'claude-opus-4-8': 48_000, 'vendor/unknown': 48_000, 'vendor/orphan': 16_000 },
        }))
      })
    })

    it('shows the global default as the blank profile ceiling and resolves the per-model follow hint', () => {
      const noCaps = [{ ...capable[0], maxOutputTokens: undefined, modelMaxOutputTokens: undefined }]
      mockCapable(vi.fn(), noCaps)
      const { container } = render(<ProfilesSettingsTab />)
      const profileCap = screen.getByLabelText('Default output cap for this profile') as HTMLInputElement
      expect(profileCap.value).toBe('')
      expect(profileCap.placeholder).toBe('Follow global (128K)')

      openEditor(container, 'claude-opus-4-8')
      const row = capRow(container, 'claude-opus-4-8')
      const modelCap = within(row).getByLabelText('Output cap for claude-opus-4-8') as HTMLInputElement
      expect(modelCap.value).toBe('')
      // The catalog's 128K fact is clamped by the global 128K ceiling.
      expect(within(row).getByText(/Leave blank to follow 128K \(model default\)/)).toBeTruthy()
    })
  })
})
