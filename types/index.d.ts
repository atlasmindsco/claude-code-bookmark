/** Who wrote the ask: Claude through the note tool, or the user's own message. */
export type AskSource = 'claude' | 'auto'

/** A goal set aside unfinished for a detour, with where it stood when it was parked. */
export type Parked = {
  ask: string
  askSource: AskSource
  askAt: number
  status: string
  statusAt: number
  parkedAt: number
}

/** This chat's bookmark note, kept with the conversation. */
export type Entry = {
  ask: string
  askSource: AskSource
  askAt: number
  status: string
  statusAt: number
  /** Goals set aside for a detour, newest first. Absent in notes saved before parking existed. */
  parked?: readonly Parked[]
}

declare module 'claude-code' {
  interface PluginState {
    bookmark: {
      entry: Entry | null
      isHidden: boolean
    }
  }
}
