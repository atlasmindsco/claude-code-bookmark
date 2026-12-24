import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptSubmitInput, Register } from 'claude-code'

import type { AskSource, Entry } from '../types'

// Bookmark: a box above the prompt that says what this chat is working on and
// where it stands, so an old, resumed or long chat can be picked up without
// asking "where were we?".
//
// "Working on" is the overarching ask. Claude sets it with the note tool when
// a message starts or changes the work; until it does, the last substantive
// message typed at the prompt stands in. "Last update" is the first line of
// Claude's final reply each turn.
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

const TOOL_DESCRIPTION = [
  'Sets the "Working on" line of the Bookmark band, which the user sees above their prompt so they can pick up',
  'an old or resumed chat without asking where things stand. Call it when their message starts a new',
  'piece of work or changes the overall goal, with `ask`: one plain line, under 90 characters, naming',
  'that goal in their terms (for example "Build a collapsible last-ask band above token-weather").',
  'Do not call it for follow-up questions, acknowledgements or steps within the same work.',
  'The "Last update" line is taken from the first line of your final reply each turn.',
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

/** A restored or stored value is checked before it is drawn: the transcript file can be edited. */
function isEntry(value: unknown): value is Entry {
  const v = value as Entry | null
  return (
    typeof v === 'object' && v !== null &&
    typeof v.ask === 'string' && (v.askSource === 'claude' || v.askSource === 'auto') &&
    typeof v.askAt === 'number' && typeof v.status === 'string' && typeof v.statusAt === 'number'
  )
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

async function setAsk($: EngineInterface, ask: string, source: AskSource): Promise<void> {
  const at = await $.clock.now()
  await update(
    $,
    entry,
    was => {
      const base = isEntry(was) ? was : EMPTY
      // A message never replaces the goal Claude wrote; only Claude's next note does.
      if (source === 'auto' && base.askSource === 'claude') return base
      return { ...base, ask, askSource: source, askAt: at }
    },
    { lasts: 'transcript' },
  )
}

async function setStatus($: EngineInterface, status: string): Promise<void> {
  const at = await $.clock.now()
  await update($, entry, was => ({ ...(isEntry(was) ? was : EMPTY), status, statusAt: at }), { lasts: 'transcript' })
}

async function clearEntry($: EngineInterface): Promise<void> {
  await update($, entry, () => null, { lasts: 'transcript' })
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

/** What the model reads beside a typed prompt: the goal the band shows, and when to change it. */
function hint(now: Entry | null): string {
  if (now?.askSource === 'claude' && now.ask !== '') {
    return `Bookmark band (shown above the user's prompt) says this chat is working on: "${now.ask}". If this message starts different work or changes that goal, call ${TOOL} with a new one-line ask; otherwise leave it.`
  }
  return `Bookmark band (shown above the user's prompt) has no goal from you yet. If this message starts real work, call ${TOOL} with a one-line ask naming the overarching goal.`
}

function fullText(now: Entry | null, at: number): string {
  if (now !== null) {
    const by = now.askSource === 'claude' ? 'set by Claude' : 'from your last message'
    const ask = now.ask === '' ? NOTHING_YET : `${now.ask} (${by}, ${ago(at - now.askAt)})`
    const status = now.status === '' ? NOTHING_YET : `${now.status} (${ago(at - now.statusAt)})`
    return `Working on: ${ask}\nLast update: ${status}`
  }
  return 'Nothing recorded for this chat yet.'
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.tool.register({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        inputSchema: {
          type: 'object',
          properties: { ask: { type: 'string', description: 'One plain line naming the overall goal.' } },
          required: ['ask'],
        },
        isReadOnly: true,
        isConcurrencySafe: true,
      })
    } catch {
      // No tool: the band falls back to the last typed message.
    }
    try {
      await $.command.register({ name: 'bookmark', description: 'Show the full Bookmark note; /bookmark hide, show or clear' })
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
      if (ask !== null) await setAsk($, ask, 'auto')
    } catch {
      // The prompt goes on whatever the band does.
    }
    if (e.command) return next(e)
    const now = await currentEntry($).catch(() => null)
    return next({ ...e, context: [...(e.context ?? []), hint(now)] })
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const ask = (e as { ask?: unknown }).ask
    if (typeof ask !== 'string' || ask.trim() === '') {
      return { deny: 'ask must be one non-empty line of text.' }
    }
    await setAsk($, clip(ask, ASK_MAX), 'claude')
    return { result: 'Bookmark band updated.' as never }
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
    const arg = e.args.trim().toLowerCase()
    if (arg === 'hide') {
      await setHidden($, true)
      return { text: 'Bookmark hidden. Run /bookmark show or press Show to bring it back.' }
    }
    if (arg === 'show') {
      await setHidden($, false)
      return { text: 'Bookmark shown.' }
    }
    if (arg === 'clear') {
      await clearEntry($)
      return { text: 'Bookmark note cleared for this chat.' }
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

    const { Box, Button, Text } = $.ui.resolve(e)

    // Hidden: one quiet line with the way back.
    if (await read($, isHidden)) {
      return (
        <Box flexDirection="row" gap="sm">
          <Text dimColor>▸ Bookmark</Text>
          <Button key="bookmark-show" label="Show" onPress={() => setHidden($, false)} />
        </Box>
      )
    }

    // Its own framed box at the top of the band, the whole note wrapped.
    return (
      <Box flexDirection="row" gap="sm" borderStyle="round" borderDimColor paddingX={1}>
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
        <Button key="bookmark-hide" label="Hide" onPress={() => setHidden($, true)} />
      </Box>
    )
  })
}
