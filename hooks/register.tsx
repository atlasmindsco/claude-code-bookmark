import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptSubmitInput, Register } from 'claude-code'

import type { AskSource, Entry, Parked } from '../types'

// Bookmark: a box above the prompt that says what this chat is working on and
// where it stands, so an old, resumed or long chat can be picked up without
// asking "where were we?".
//
// "Working on" is the overarching ask. Claude sets it with the note tool when
// a message starts or changes the work; until it does, the last substantive
// message typed at the prompt stands in. "Last update" is the first line of
// Claude's final reply each turn.
//
// A detour parks the goal it interrupts, with where that goal stood. When the
// detour is done the newest parked goal comes back, and Claude asks whether to
// return to it. A goal leaves the parked list only when it is finished or the
// user drops it: changing topic never loses one.
//
// The entry is kept with the conversation (lasts: 'transcript'): a resume
// brings it back and /clear starts without it. Each chat shows only its own
// note, so parallel chats in one folder never show each other's. The row is
// moved above every other row, token-weather included, drawn in its own
// bordered box, and has its own Hide and Show.

const entry = atom({ plugin: 'bookmark', key: 'entry' } as const, null as Entry | null)
const isHidden = atom({ plugin: 'bookmark', key: 'isHidden' } as const, false)

// The side panel an earlier version opened. VS Code docks a pane at the
// right and cannot seat one above the prompt, so the note lives in the band
// row now; a panel left open from before is closed at start.
const OLD_PANE = 'bookmark'

const TOOL_NAME = 'note'
const TOOL = 'mcp__bookmark__note'
const HIDDEN_KEY = 'isHidden'
const ASK_MAX = 300
const STATUS_MAX = 1000
const PARKED_MAX = 20
const PARKED_IN_HINT = 3
const MIN_WORDS = 3
const ACK_MAX_WORDS = 5
const ACK = /^(y|yes|yep|yeah|ok|okay|k|sure|go|go ahead|do it|continue|proceed|next|thanks|thank you|ty|no|nope|stop|wait|done|lgtm|sounds good|perfect|great|ship it|merge it|push it)\b/i
// Commands that manage the session rather than ask for work.
const SKIP_COMMANDS = new Set([
  'bookmark', 'band', 'goal', 'clear', 'compact', 'resume', 'model', 'config', 'reload-plugins',
  'plugin', 'help', 'cost', 'context', 'status', 'usage', 'fast', 'login', 'logout', 'exit',
])
const OWN_ORIGINS = new Set(['composer', 'bridge'])
const NOTHING_YET = 'nothing yet'

type NoteKind = 'new' | 'detour' | 'done'
const KINDS: readonly NoteKind[] = ['new', 'detour', 'done']

const TOOL_DESCRIPTION = [
  'Sets the "Working on" line of the Bookmark band, which the user sees above their prompt so they can pick up',
  'an old or resumed chat without asking where things stand. Call it when their message starts a new',
  'piece of work or changes the overall goal, with `ask`: one plain line, under 90 characters, naming',
  'that goal in their terms (for example "Build a collapsible last-ask band above token-weather"),',
  'and `kind`: "detour" when the current goal is unfinished and being set aside (it is parked and shown),',
  '"new" when the current goal is finished or the user dropped it. When a detour is finished and goals are',
  'parked, call it with kind "done" and no ask: the newest parked goal comes back, and you then ask the',
  'user whether to return to it. Do not call it for follow-up questions, acknowledgements or steps within',
  'the same work. The "Last update" line is taken from the first line of your final reply each turn.',
].join(' ')

// The name the band's rows carry for this mod: its AbovePrompt hook's
// `e.plugin`, which the list hook does not get.
let rowName = 'bookmark'

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat
}

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function isSource(value: unknown): value is AskSource {
  return value === 'claude' || value === 'auto'
}

/** A restored value is checked before it is drawn: the transcript file can be edited. */
function isParked(value: unknown): value is Parked {
  const v = value as Parked | null
  return (
    typeof v === 'object' && v !== null &&
    typeof v.ask === 'string' && isSource(v.askSource) && typeof v.askAt === 'number' &&
    typeof v.status === 'string' && typeof v.statusAt === 'number' && typeof v.parkedAt === 'number'
  )
}

function isEntry(value: unknown): value is Entry {
  const v = value as Entry | null
  return (
    typeof v === 'object' && v !== null &&
    typeof v.ask === 'string' && isSource(v.askSource) &&
    typeof v.askAt === 'number' && typeof v.status === 'string' && typeof v.statusAt === 'number'
  )
}

/** The parked goals of a note, newest first; a note saved before parking existed has none. */
function parkedOf(note: Entry): Parked[] {
  return Array.isArray(note.parked) ? note.parked.filter(isParked) : []
}

async function currentEntry($: EngineInterface): Promise<Entry | null> {
  const value = await read($, entry)
  return isEntry(value) ? value : null
}

/** The ask a typed prompt stands for, or null for an acknowledgement or a session command. */
function typedAsk(e: PromptSubmitInput): string | null {
  if (e.command) {
    const args = e.command.args.trim()
    if (SKIP_COMMANDS.has(e.command.name) || args === '') return null
    return clip(`/${e.command.name} ${args}`, ASK_MAX)
  }
  const text = clip(e.text, 10_000)
  const words = text.split(' ').filter(Boolean)
  if (words.length < MIN_WORDS) return null
  if (words.length <= ACK_MAX_WORDS && ACK.test(text)) return null
  return clip(text, ASK_MAX)
}

/**
 * The first line of a reply that says something: code fences and insight
 * blocks (from the "`★ Insight ───`" line to its closing rule) are skipped
 * whole, and markdown marks are dropped.
 */
function firstLine(answer: string): string {
  let skipping: 'fence' | 'insight' | null = null
  for (const raw of answer.split('\n')) {
    const line = raw.trim()
    const isRule = /^[`─\-=*_\s]+$/.test(line) && line !== ''
    if (skipping === 'fence') {
      if (line.startsWith('```')) skipping = null
      continue
    }
    if (skipping === 'insight') {
      if (isRule) skipping = null
      continue
    }
    if (line.startsWith('```')) {
      skipping = 'fence'
      continue
    }
    if (line.startsWith('`★')) {
      skipping = 'insight'
      continue
    }
    if (line === '' || isRule) continue
    const plain = line
      .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, '')
      .replace(/\*\*|__|`/g, '')
      .trim()
    if (plain !== '') return clip(plain, STATUS_MAX)
  }
  return ''
}

const EMPTY: Entry = { ask: '', askSource: 'auto', askAt: 0, status: '', statusAt: 0 }

function toParked(note: Entry, at: number): Parked {
  return { ask: note.ask, askSource: note.askSource, askAt: note.askAt, status: note.status, statusAt: note.statusAt, parkedAt: at }
}

function fromParked(goal: Parked, parked: readonly Parked[]): Entry {
  return { ask: goal.ask, askSource: goal.askSource, askAt: goal.askAt, status: goal.status, statusAt: goal.statusAt, parked: [...parked] }
}

/** The current goal parked on top of the rest, unless there is none to park. */
function withCurrentParked(note: Entry, rest: readonly Parked[], at: number): Parked[] {
  return (note.ask === '' ? [...rest] : [toParked(note, at), ...rest]).slice(0, PARKED_MAX)
}

const quoted = (goals: readonly Parked[]) => goals.map(goal => `"${goal.ask}"`).join(', ')

/** What a note from Claude makes of the entry, and what the tool tells Claude back. */
function planNote(base: Entry, kind: NoteKind, ask: string, at: number): { next: Entry; message: string } {
  const parked = parkedOf(base)
  if (kind === 'done') {
    const [back, ...rest] = parked
    if (back === undefined) return { next: base, message: 'Nothing is parked; the band is unchanged.' }
    const stood = back.status === '' ? '' : ` Its last update was: "${back.status}".`
    return {
      next: fromParked(back, rest),
      message: `Marked done. Back in "Working on": "${back.ask}", parked ${ago(at - back.parkedAt)}.${stood} Ask the user whether to go back to it now.`,
    }
  }
  if (kind === 'detour') {
    const next: Entry = { ...base, ask, askSource: 'claude', askAt: at, parked: withCurrentParked(base, parked, at) }
    const message = base.ask === '' ? 'Bookmark band updated.' : `Bookmark band updated. Parked: "${base.ask}".`
    return { next, message }
  }
  const message = parked.length === 0 ? 'Bookmark band updated.' : `Bookmark band updated. Still parked: ${quoted(parked)}.`
  return { next: { ...base, ask, askSource: 'claude', askAt: at, parked }, message }
}

async function saveEntry($: EngineInterface, next: Entry | null): Promise<void> {
  await update($, entry, () => next, { lasts: 'transcript' })
}

async function setAsk($: EngineInterface, ask: string): Promise<void> {
  const base = (await currentEntry($)) ?? EMPTY
  // A message never replaces the goal Claude wrote; only Claude's next note does.
  if (base.askSource === 'claude') return
  await saveEntry($, { ...base, ask, askSource: 'auto', askAt: await $.clock.now() })
}

async function setStatus($: EngineInterface, status: string): Promise<void> {
  const base = (await currentEntry($)) ?? EMPTY
  await saveEntry($, { ...base, status, statusAt: await $.clock.now() })
}

/** The note, the parked goal at `index` and the others, or null when there is no such goal. */
async function takeParked($: EngineInterface, index: number): Promise<{ base: Entry; pick: Parked; rest: Parked[] } | null> {
  const base = await currentEntry($)
  const parked = base === null ? [] : parkedOf(base)
  const pick = parked[index]
  if (base === null || pick === undefined) return null
  return { base, pick, rest: parked.filter((_, i) => i !== index) }
}

/** The user picks a parked goal to work on: it swaps places with the current one. */
async function resumeParked($: EngineInterface, index: number): Promise<string | null> {
  const taken = await takeParked($, index)
  if (taken === null) return null
  await saveEntry($, fromParked(taken.pick, withCurrentParked(taken.base, taken.rest, await $.clock.now())))
  return taken.pick.ask
}

async function dropParked($: EngineInterface, index: number): Promise<string | null> {
  const taken = await takeParked($, index)
  if (taken === null) return null
  await saveEntry($, { ...taken.base, parked: taken.rest })
  return taken.pick.ask
}

async function setHidden($: EngineInterface, hidden: boolean): Promise<void> {
  await update($, isHidden, () => hidden)
  try {
    await $.store.set(HIDDEN_KEY, hidden)
  } catch {
    // Hidden for this chat; only the choice for the next one is lost.
  }
}

async function closeOldPane($: EngineInterface): Promise<void> {
  try {
    if ((await $.ui.panes()).some(pane => pane.id === OLD_PANE)) await $.ui.close({ id: OLD_PANE })
  } catch {
    // Nothing open, or nothing to ask: the band row is the note either way.
  }
}

async function storedValue($: EngineInterface, key: string): Promise<unknown> {
  try {
    return await $.store.get(key)
  } catch {
    return undefined
  }
}

/** What the model reads beside a typed prompt: the goal the band shows, what is parked, and when to change it. */
function hint(now: Entry | null, at: number): string {
  const goal = now?.askSource === 'claude' && now.ask !== ''
    ? `says this chat is working on: "${now.ask}".`
    : 'has no goal from you yet.'
  const parked = now === null ? [] : parkedOf(now)
  const shown = parked.slice(0, PARKED_IN_HINT).map(p => `"${p.ask}" (${ago(at - p.parkedAt)})`).join('; ')
  const more = parked.length > PARKED_IN_HINT ? ` and ${parked.length - PARKED_IN_HINT} more` : ''
  const parkedText = parked.length === 0
    ? ''
    : ` Parked, unfinished: ${shown}${more}. When the current goal is finished, call ${TOOL} with kind "done" and ask the user whether to go back to the parked goal.`
  return `Bookmark band (shown above the user's prompt) ${goal}${parkedText} If this message starts different work, call ${TOOL}: kind "detour" if the current goal is unfinished and set aside, "new" if it is finished or dropped. Otherwise leave it.`
}

function parkedList(parked: readonly Parked[], at: number): string {
  return parked.map((p, i) => `${i + 1}. ${p.ask} (parked ${ago(at - p.parkedAt)})`).join('\n')
}

function fullText(now: Entry | null, at: number): string {
  if (now === null) return 'Nothing recorded for this chat yet.'
  const by = now.askSource === 'claude' ? 'set by Claude' : 'from your last message'
  const ask = now.ask === '' ? NOTHING_YET : `${now.ask} (${by}, ${ago(at - now.askAt)})`
  const status = now.status === '' ? NOTHING_YET : `${now.status} (${ago(at - now.statusAt)})`
  const parked = parkedOf(now)
  const parkedText = parked.length === 0 ? '' : `\nParked:\n${parkedList(parked, at)}`
  return `Working on: ${ask}\nLast update: ${status}${parkedText}`
}

/** "/bookmark resume 2" names the second parked goal; no number means the newest. */
function pickIndex(arg: string): number {
  const n = Number.parseInt(arg, 10)
  return Number.isFinite(n) && n >= 1 ? n - 1 : 0
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.tool.register({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        inputSchema: {
          type: 'object',
          properties: {
            ask: { type: 'string', description: 'One plain line naming the overall goal. Leave out for kind "done".' },
            kind: { type: 'string', enum: [...KINDS], description: '"detour", "new" or "done"; "new" when left out.' },
          },
        },
        isReadOnly: true,
        isConcurrencySafe: true,
      })
    } catch {
      // No tool: the band falls back to the last typed message.
    }
    try {
      await $.command.register({
        name: 'bookmark',
        description: 'Show the full Bookmark note; /bookmark hide, show, clear, parked, resume [n] or drop [n]',
      })
    } catch {
      // The band and its buttons still work without the command.
    }
    const hidden = await storedValue($, HIDDEN_KEY)
    if (typeof hidden === 'boolean') await update($, isHidden, () => hidden)
    await closeOldPane($)
    return next(e)
  })

  // Typed prompts only: a message the user typed, at the prompt or by Remote Control.
  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta || !OWN_ORIGINS.has(e.origin.kind)) return next(e)
    try {
      const ask = typedAsk(e)
      if (ask !== null) await setAsk($, ask)
    } catch {
      // The prompt goes on whatever the band does.
    }
    if (e.command) return next(e)
    const now = await currentEntry($).catch(() => null)
    return next({ ...e, context: [...(e.context ?? []), hint(now, await $.clock.now())] })
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const input = e as { ask?: unknown; kind?: unknown }
    const kind: NoteKind = KINDS.find(k => k === input.kind) ?? 'new'
    const ask = typeof input.ask === 'string' ? clip(input.ask, ASK_MAX) : ''
    if (kind !== 'done' && ask === '') {
      return { deny: 'ask must be one non-empty line of text.' }
    }
    const at = await $.clock.now()
    const { next, message } = planNote((await currentEntry($)) ?? EMPTY, kind, ask, at)
    await saveEntry($, next)
    return { result: message as never }
  }).catch(() => ({ deny: 'The Bookmark band could not be updated.' }))

  // The main loop's answers only; a subagent's report is not where things stand.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.reason === 'answer') {
      const line = firstLine(e.answer)
      if (line !== '') {
        try {
          await setStatus($, line)
        } catch {
          // The band keeps its last update.
        }
      }
    }
    return next(e)
  })

  on('command.run', { command: 'bookmark' }, async ($, e) => {
    const [word = '', rest = ''] = e.args.trim().toLowerCase().split(/\s+(.*)/)
    if (word === 'hide') {
      await setHidden($, true)
      return { text: 'Bookmark hidden. Run /bookmark show or press Show to bring it back.' }
    }
    if (word === 'show') {
      await setHidden($, false)
      return { text: 'Bookmark shown.' }
    }
    if (word === 'clear') {
      await saveEntry($, null)
      return { text: 'Bookmark note cleared for this chat.' }
    }
    if (word === 'parked') {
      const now = await currentEntry($)
      const parked = now === null ? [] : parkedOf(now)
      return { text: parked.length === 0 ? 'Nothing is parked.' : `Parked:\n${parkedList(parked, await $.clock.now())}` }
    }
    if (word === 'resume') {
      const ask = await resumeParked($, pickIndex(rest))
      return { text: ask === null ? 'No parked goal with that number.' : `Back to: ${ask}` }
    }
    if (word === 'drop') {
      const ask = await dropParked($, pickIndex(rest))
      return { text: ask === null ? 'No parked goal with that number.' : `Dropped: ${ask}` }
    }
    return { text: fullText(await currentEntry($), await $.clock.now()) }
  })

  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const { rows } = e.props
    const mine = rows.filter(row => row.plugin === rowName)
    if (mine.length === 0 || rows[0]?.plugin === rowName) return next(e)
    const others = rows.filter(row => row.plugin !== rowName)
    return next({ ...e, props: { ...e.props, rows: [...mine, ...others] } })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    rowName = e.plugin ?? rowName
    if (e.props.hasSurvey) return next(e)
    const shown = await currentEntry($)
    if (shown === null) return next(e)
    const at = await $.clock.now()
    const when = shown.statusAt || shown.askAt
    const parked = parkedOf(shown)
    const top = parked[0]

    const { Box, Button, Text } = $.ui.resolve(e)

    // Hidden: one line, like the band's own folded line, still naming the goal.
    if (await read($, isHidden)) {
      const goal = shown.ask === '' ? 'Bookmark' : `Working on: ${shown.ask}`
      const count = parked.length === 0 ? '' : ` · ${parked.length} parked`
      return (
        <Box flexDirection="row" gap="sm">
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate-end">{`▸ ${goal}${count}`}</Text>
          </Box>
          <Button key="bookmark-show" label="Show" onPress={() => setHidden($, false)} />
        </Box>
      )
    }

    const note = (
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Box flexDirection="row">
          <Text bold>Working on: </Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text wrap="wrap">{shown.ask === '' ? NOTHING_YET : shown.ask}</Text>
          </Box>
        </Box>
        <Box flexDirection="row">
          <Text bold>Last update: </Text>
          <Box flexGrow={1} flexShrink={1} flexDirection="column">
            <Text wrap="wrap">{shown.status === '' ? NOTHING_YET : shown.status}</Text>
            <Text dimColor>{ago(at - when)}</Text>
          </Box>
        </Box>
      </Box>
    )

    // Its own framed box at the top of the band, the whole note wrapped, and
    // the newest parked goal under it while there is one.
    if (top === undefined) {
      return (
        <Box flexDirection="row" gap="sm" borderStyle="round" borderDimColor paddingX={1}>
          {note}
          <Button key="bookmark-hide" label="Hide" onPress={() => setHidden($, true)} />
        </Box>
      )
    }

    const more = parked.length > 1 ? ` · +${parked.length - 1} more` : ''
    return (
      <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1}>
        <Box flexDirection="row" gap="sm">
          {note}
          <Button key="bookmark-hide" label="Hide" onPress={() => setHidden($, true)} />
        </Box>
        <Box flexDirection="row" gap="sm">
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor wrap="wrap">{`Parked: ${top.ask} · ${ago(at - top.parkedAt)}${more}`}</Text>
          </Box>
          <Button key="bookmark-resume" label="Resume" onPress={() => resumeParked($, 0)} />
        </Box>
      </Box>
    )
  })
}
