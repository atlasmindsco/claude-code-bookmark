/** Who wrote the ask: Claude through the note tool, or the user's own message. */
export type AskSource = 'claude' | 'auto'

/** This chat's bookmark note, kept with the conversation. */
export type Entry = {
  ask: string
  askSource: AskSource
  askAt: number
  status: string
  statusAt: number
}

declare module 'claude-code' {
  interface PluginState {
    bookmark: {
      entry: Entry | null
      isHidden: boolean
    }
  }
}
