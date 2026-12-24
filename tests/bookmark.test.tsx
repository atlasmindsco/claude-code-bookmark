import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const
const TOOL = 'mcp__bookmark__note'

const ROW_PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns: 100,
  scroll: { offset: 0, bodyRows: 9 },
  view: {},
} as const

const BAND = { plugin: 'bookmark', component: 'AbovePrompt', props: ROW_PROPS } as const

const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })

const answered = (answer: string, agentId?: string) => ({
  answer,
  durationMs: 1000,
  isAborted: false,
  turnId: 't1',
  reason: 'answer' as const,
  ...(agentId === undefined ? {} : { agentId }),
})

/** The engine beneath the mod: prompts enter, turns end, tools and commands register. */
function world(on: On, store: Record<string, unknown> = {}) {
  const clock = mock.clock(on, { now: 10_000_000 })
  mock.store(on, store)
  const contexts: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)
    return { text: e.text }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'bookmark' } }))
  on('tool.register', () => ({ value: { tool: TOOL } }) as never)
  return { clock, contexts }
}

const start = ($: Parameters<TestBody>[0], cwd = '/work') =>
  $.session.start({ cwd, surface: 'vscode', isInteractive: true })

async function text($: Parameters<TestBody>[0], surface: (typeof SURFACES)[number], pattern: RegExp) {
  const ui = await $.ui.mount({ ...BAND, surface })
  const found = await ui.find({ type: 'Text', text: pattern })
  await ui.unmount()
  return found?.text
}

test('nothing recorded, no row', async ($, on) => {
  world(on)
  await start($)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  }
})

test('a typed request becomes the ask; acknowledgements and peers do not', async ($, on) => {
  world(on)
  await start($)
  await $.prompt.submit(typed('Add a band that shows my last request above the prompt'))
  await $.prompt.submit(typed('yes'))
  await $.prompt.submit(typed('ok go ahead'))
  await $.prompt.submit({ text: 'A peer session asks for the deploy logs now', wait: false, origin: { kind: 'peer' } })

  for (const surface of SURFACES) {
    expect(await text($, surface, /last request/)).toContain('Add a band that shows my last request above the prompt')
  }
})

test("Claude's note sets the ask, a later typed message does not replace it, and the hint names it", async ($, on) => {
  const { contexts } = world(on)
  await start($)
  await $.prompt.submit(typed('I have an idea for a view above token weather'))
  expect(contexts.at(-1)?.at(-1)).toContain('has no goal from you yet')

  const out = await $.tool.call({ tool: TOOL, ask: 'Build a last-ask band above token-weather' } as never)
  expect(out).toMatchObject({ result: 'Bookmark band updated.' })

  await $.prompt.submit(typed('How long would this take to build?'))
  expect(contexts.at(-1)?.at(-1)).toContain('"Build a last-ask band above token-weather"')

  expect(await text($, 'vscode', /token-weather/)).toBe('Build a last-ask band above token-weather')
})

test('an empty note is refused', async ($, on) => {
  world(on)
  await start($)
  const out = await $.tool.call({ tool: TOOL, ask: '   ' } as never)
  expect(out).toMatchObject({ deny: 'ask must be one non-empty line of text.' })
})

test("the first line of the final reply becomes the last update; a subagent's does not", async ($, on) => {
  const { clock } = world(on)
  await start($)
  await $.prompt.submit(typed('Build the bookmark band for my sessions'))
  await $.turn.complete(answered('`★ Insight ───`\n- a point\n`───`\n\n**Bookmark band built and validated.**\n- detail'))
  await $.turn.complete(answered('Subagent report: 12 files read', 'agent-1'))
  await clock.advance(5 * 60_000)

  for (const surface of SURFACES) {
    expect(await text($, surface, /validated/)).toBe('Bookmark band built and validated.')
    expect(await text($, surface, /ago/)).toContain('5m ago')
    expect(await text($, surface, /Subagent/)).toBeUndefined()
  }
})

test('Hide folds the band to one line with Show, on every surface, and the choice is kept', async ($, on) => {
  world(on)
  await start($)
  await $.prompt.submit(typed('Build the bookmark band for my sessions'))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    await ui.press({ key: 'bookmark-hide' })
    expect(await ui.find({ key: 'bookmark-show' })).toBeDefined()
    // Folded, one line still names the goal; the rest of the note is gone.
    expect((await ui.find({ type: 'Text', text: /Build the bookmark band/ }))?.text).toBe('▸ Working on: Build the bookmark band for my sessions')
    expect(await ui.find({ type: 'Text', text: /Last update/ })).toBeUndefined()
    await ui.press({ key: 'bookmark-show' })
    expect(await ui.find({ type: 'Text', text: /Last update/ })).toBeDefined()
    await ui.unmount()
  }
})

const note = ($: Parameters<TestBody>[0], ask: string | undefined, kind: 'new' | 'detour' | 'done') =>
  $.tool.call({ tool: TOOL, ...(ask === undefined ? {} : { ask }), kind } as never)

test('a detour parks the goal with where it stood, and done brings it back with an ask to return', async ($, on) => {
  const { clock, contexts } = world(on)
  await start($)
  await note($, 'Build the bookmark band', 'new')
  await $.turn.complete(answered('Band drawn above the prompt.'))

  const parked = await note($, 'Publish the repo', 'detour')
  expect(parked).toMatchObject({ result: 'Bookmark band updated. Parked: "Build the bookmark band".' })
  await clock.advance(5 * 60_000)

  for (const surface of SURFACES) {
    expect(await text($, surface, /Parked:/)).toBe('Parked: Build the bookmark band · 5m ago')
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'bookmark-resume' })).toBeDefined()
    await ui.unmount()
  }

  await $.prompt.submit(typed('How do I share it with the team?'))
  expect(contexts.at(-1)?.at(-1)).toContain('Parked, unfinished: "Build the bookmark band" (5m ago)')
  expect(contexts.at(-1)?.at(-1)).toContain('kind "done"')

  const done = await note($, undefined, 'done')
  expect(done).toMatchObject({ result: expect.stringContaining('Back in "Working on": "Build the bookmark band", parked 5m ago.') })
  expect(done).toMatchObject({ result: expect.stringContaining('Its last update was: "Band drawn above the prompt."') })
  expect(done).toMatchObject({ result: expect.stringContaining('Ask the user whether to go back to it now.') })

  expect(await text($, 'vscode', /bookmark band/)).toBe('Build the bookmark band')
  expect(await text($, 'vscode', /Band drawn/)).toBe('Band drawn above the prompt.')
  expect(await text($, 'vscode', /Parked:/)).toBeUndefined()
})

test('"new" replaces the goal and keeps what is parked; "done" with nothing parked changes nothing', async ($, on) => {
  world(on)
  await start($)
  await note($, 'Goal A', 'new')
  await note($, 'Goal B', 'detour')
  expect(await note($, 'Goal C', 'new')).toMatchObject({ result: 'Bookmark band updated. Still parked: "Goal A".' })
  expect(await text($, 'terminal', /Goal C/)).toBe('Goal C')
  expect(await text($, 'terminal', /Parked:/)).toContain('Parked: Goal A')

  await note($, undefined, 'done')
  expect(await text($, 'terminal', /Goal A/)).toBe('Goal A')
  expect(await note($, undefined, 'done')).toMatchObject({ result: 'Nothing is parked; the band is unchanged.' })
  expect(await text($, 'terminal', /Goal A/)).toBe('Goal A')
  expect(await note($, undefined, 'new')).toMatchObject({ deny: 'ask must be one non-empty line of text.' })
})

test('Resume swaps the current goal with the parked one, the folded line counts them, and /bookmark manages the list', async ($, on) => {
  world(on)
  await start($)
  // A typed ask first: its note has no parked list, as one saved before parking existed.
  await $.prompt.submit(typed('Fix the export button on reports'))
  await note($, 'Answer the pricing question', 'detour')

  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await ui.press({ key: 'bookmark-resume' })
  await ui.unmount()
  expect(await text($, 'vscode', /export button/)).toBe('Fix the export button on reports')
  expect(await text($, 'vscode', /Parked:/)).toContain('Parked: Answer the pricing question')

  const RUN = { command: 'bookmark', args: 'parked', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const
  expect(await $.command.run(RUN)).toMatchObject({ text: expect.stringContaining('Parked:\n1. Answer the pricing question (parked') })

  await $.command.run({ ...RUN, args: 'hide' })
  expect(await text($, 'vscode', /▸/)).toBe('▸ Working on: Fix the export button on reports · 1 parked')
  await $.command.run({ ...RUN, args: 'show' })

  expect(await $.command.run({ ...RUN, args: 'drop 1' })).toMatchObject({ text: 'Dropped: Answer the pricing question' })
  expect(await $.command.run(RUN)).toMatchObject({ text: 'Nothing is parked.' })
  expect(await $.command.run({ ...RUN, args: 'resume' })).toMatchObject({ text: 'No parked goal with that number.' })
})

test('a hide stored by an earlier chat is restored at start', async ($, on) => {
  world(on, { isHidden: true })
  await start($)
  await $.prompt.submit(typed('Build the bookmark band for my sessions'))
  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect(await ui.find({ key: 'bookmark-show' })).toBeDefined()
  await ui.unmount()
})

test('the band moves above token-weather', async ($, on) => {
  world(on)
  const row = (plugin: string, words: string) => ({ plugin, tree: { type: 'Text' as const, children: [words] } })
  const seen: string[][] = []
  on('ui.render', { component: 'AbovePromptList' }, (_, e) => {
    seen.push(e.props.rows.map(r => r.plugin))
    return { type: 'Box', props: {}, children: [] } as never
  })
  const ui = await $.ui.mount({
    plugin: 'bookmark',
    component: 'AbovePromptList',
    surface: 'vscode',
    props: { ...ROW_PROPS, rows: [row('token-weather', 'Cloudy 35% of context'), row('bookmark', 'Working on: x')] },
  })
  await ui.unmount()
  expect(seen.at(-1)).toEqual(['bookmark', 'token-weather'])
})

test("a chat never shows another chat's note, even one left in the same folder", async ($, on) => {
  // A note an earlier version copied to the store for the folder.
  world(on, { 'last:/work': { ask: 'Ship the borders PR', status: 'PR merged and deployed', at: 10_000_000 } })
  await start($, '/work')
  for (const surface of SURFACES) {
    expect(await text($, surface, /borders/)).toBeUndefined()
  }

  await $.prompt.submit(typed('Now build the bookmark band for me'))
  expect(await text($, 'terminal', /borders/)).toBeUndefined()
  expect(await text($, 'terminal', /bookmark band/)).toBe('Now build the bookmark band for me')
})

test('/bookmark prints the whole note, and /bookmark clear empties it', async ($, on) => {
  world(on)
  await start($)
  await $.tool.call({ tool: TOOL, ask: 'Build a last-ask band above token-weather' } as never)
  await $.turn.complete(answered('Band built.'))

  const RUN = { command: 'bookmark', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const
  const shown = await $.command.run(RUN)
  expect(shown).toMatchObject({ text: expect.stringContaining('Working on: Build a last-ask band above token-weather (set by Claude') })
  expect(shown).toMatchObject({ text: expect.stringContaining('Last update: Band built.') })

  await $.command.run({ ...RUN, args: 'clear' })
  const empty = await $.command.run(RUN)
  expect(empty).toMatchObject({ text: 'Nothing recorded for this chat yet.' })
})

test('the note draws in its own framed box on every surface, and opens no side panel', async ($, on) => {
  world(on)
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } } as never
  })
  await start($)
  await $.prompt.submit(typed('Build the bookmark band for my sessions'))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const boxes = await ui.findAll({ type: 'Box' })
    expect(boxes.some(box => box.props.borderStyle === 'round')).toBe(true)
    expect(await ui.find({ key: 'bookmark-hide' })).toBeDefined()
    await ui.unmount()
  }
  expect(opened).toEqual([])
})

test('a side panel left open by the earlier version is closed at start', async ($, on) => {
  world(on)
  const closed: string[] = []
  on('ui.panes', () => ({ value: [{ id: 'bookmark', title: 'Bookmark', isShown: true, isFocused: false, isPlaced: true }] }) as never)
  on('ui.close', (_, e) => {
    closed.push(e.id)
    return { value: undefined } as never
  })
  await start($)
  expect(closed).toEqual(['bookmark'])
})
