# Bookmark for Claude Code

A Claude Code mod that keeps a small box above the prompt with two lines:

- Working on: the overall goal of this chat.
- Last update: where things stood at the end of Claude's last reply, and how long ago that was.

Long chats, resumed chats and chats you left open in another tab all show where they are, so you can pick one up without asking "where were we?"

```
╭──────────────────────────────────────────────────────────────────╮
│ Working on: Add CSV export to the reports page            [Hide] │
│ Last update: Export works for all three report types; tests pass │
│ 12m ago                                                          │
╰──────────────────────────────────────────────────────────────────╯
```

## Install

At the prompt of a terminal session:

```
/plugin install bookmark --marketplace atlasmindsco/claude-code-bookmark
```

Answer `y` to add the marketplace, then press Enter to pick the user scope.

From a shell:

```
claude plugin install bookmark --marketplace atlasmindsco/claude-code-bookmark
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `atlasmindsco/claude-code-bookmark`, then Add plugin.

Bookmark is a hooks module mod, so it needs a Claude Code build that loads mods. It was built and tested on 2.1.357.

## How it works

The "Working on" line comes from Claude. The mod gives Claude a tool, `note`, and Claude calls it when your message starts new work or changes the goal, with one short line naming that goal. Until Claude sets one, your last real message stands in (short replies like "yes" or "go ahead" are skipped).

The "Last update" line is the first line of Claude's final reply each turn. Code blocks and insight blocks are skipped. Subagent reports are ignored.

The note is kept with the conversation. Resuming a chat brings its note back, `/clear` starts without one, and compaction keeps it. Each chat shows only its own note, so two chats open in the same folder never show each other's.

The box sits at the top of the band above the prompt, above other plugins' rows, and works in the terminal, VS Code, the desktop app and mobile.

## Commands and buttons

| Action | What it does |
| --- | --- |
| Hide button or `/bookmark hide` | Folds the box to one line, `▸ Bookmark [Show]`. The choice is remembered for new chats. |
| Show button or `/bookmark show` | Brings the box back. |
| `/bookmark` | Prints the full note, with who set the goal and when. |
| `/bookmark clear` | Empties the note for this chat. |

## Cost and privacy

Everything stays on your machine. The mod stores the note in the conversation and one setting (hidden or shown) in Claude Code's plugin store. It makes no network calls.

Each message you type gets one short hidden line of context telling Claude the current goal and when to update it. That adds a few dozen tokens per message. The mod never changes the system prompt, so prompt caching is unaffected.

## Development

```
claude plugin validate .
claude plugin test .
```

The tests in `tests/` cover the ask and update rules, Hide and Show on every surface, ordering above other rows, and keeping chats apart.

## License

MIT. See [LICENSE](LICENSE).
