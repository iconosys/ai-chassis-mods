# ai-chassis-mods

A Claude Code plugin marketplace with four plugins that draw in the Claude Code terminal UI from
versioned JSON files on the local disk. Each plugin only reads those files and draws; a separate
program on the same machine (the producer) writes them. With no producer installed, each plugin
draws its unavailable state or nothing at all, and makes no call.

| Plugin | Draws | Reads |
| --- | --- | --- |
| `ai-harness` | Indicator chips and an Inbox row above the prompt, an optional detail pane, toasts | `aih-indicators/v1` and `aih-inbox/v1` |
| `gmail-inbox` | A released-mail summary and draft status above the prompt, an optional pane | the mail pane contract |
| `compact-guard` | Nothing; it runs `/compact` or one slash command in its own session | the compact request and inject files |
| `codex-runs` | The cx (Codex) runs this session started, above the prompt and in a pane, toasts | `cx-run/v2` records and the `cx-runs/v1` listing |

## Install

```sh
claude plugin marketplace add https://github.com/sergeiwallace/ai-chassis-mods.git
claude plugin install ai-harness@ai-chassis-mods
claude plugin install gmail-inbox@ai-chassis-mods
claude plugin install compact-guard@ai-chassis-mods
claude plugin install codex-runs@ai-chassis-mods
```

Install only the plugins you want. `claude plugin disable <name>@ai-chassis-mods` turns one off.

## ai-harness

It draws a band above the prompt only while the session has something to show: an armed or
waiting prompt injection, a plugin reload in progress, or an unread message. Each chip says what
it is, what holds it back (a draft in the prompt box, a busy turn) and counts down to the next
try. The Inbox row counts unread messages. Click it, or run `/aih band` or `/show-inbox band`, to
list the messages in the band. `/aih` opens the pane with Armed, Reloads and Messages views, and
Escape closes it. `/aih min` collapses the band to one chip and `/aih max` restores it. `/aih off`
stops the plugin for the session and `/aih on` resumes it. In VS Code, which has no band, it sets
one status line.

It polls two files every 5 seconds and reads one only when its modification time changes:

- `$XDG_STATE_HOME/ai-harness/indicators/host.json`, schema `aih-indicators/v1`. `XDG_STATE_HOME`
  defaults to `~/.local/state`.
- `$XDG_STATE_HOME/ai-harness/agent-mail/sessions/<slug>.inbox.json`, schema `aih-inbox/v1`. The
  slug comes from `sessions/<session id>.slug`, else from `CLAUDE_CODE_SESSION_NAME`.

Message text is drawn as plain text. `[read]` and `[take]` fill the prompt box with a command and
leave submitting it to you. `[refresh]` runs `ai-harness indicators snapshot`, the plugin's only
process call. The setting `ascii` draws every glyph in its ASCII form.

With no producer: no band is drawn, and the pane says `indicators unavailable: no host contract
at <path> yet` or `messages unavailable: <reason>`.

## gmail-inbox

While a released mail projection is valid, it draws a summary and the last draft status above the
prompt. `[more]` shows the released lines in the band, and `[pane]` or `/gmail-inbox` opens the
pane, which Escape closes. `/gmail-inbox off` closes the pane and turns the plugin off for the
session. All content is drawn as plain text, never as Markdown, a link or a command.

It reads `~/.claude/state/ai-harness/mods/mail/<key>/pane.json`, where `<key>` is the lowercase
SHA-256 of the session id. The schema is [contracts/mail-pane.schema.json](contracts/mail-pane.schema.json).
It refuses an expired, future-dated or malformed file.

With no producer, or an invalid file, it draws `Mail view not configured or unavailable.` and holds
no mail data.

## compact-guard

It compacts its own session, or runs one slash command in it, for a machine where nothing can
type into the session. It acts only between turns, on a timer started when a turn completes and
on a 5-second idle tick. `/compact-guard off` stops it for the session.

It reads two kinds of file under `~/.claude/state/ai-harness/mods/compact/` (`AIH_COMPACT_MOD_ROOT`
overrides the directory), keyed by the lowercase SHA-256 of the session id:

- `requests/<key>.json`, a compaction request.
- `inject/<key>/<use case>.json`, a request to run a slash command. The plugin writes the outcome
  to `inject/<key>/verdicts/<attempt id>.json` as `ran`, `skipped` or `failed`.

The producer owns every state change. The plugin claims each request, reports its presence and
checks a draft in the prompt box by running the producer's Python module
(`python -m ai_harness.context_supervisor` and `python -m ai_harness.prompt_injection`). It finds
that interpreter in the `.venv` of `$AI_HARNESS_ROOT`, `$PROJECTS_DIR/ai-harness` or
`~/projects/ai-harness`. A draft you typed is saved and put back after the command, or left alone
with a status line when it cannot be saved safely.

With no producer: no request file appears and no interpreter is found, so the plugin does nothing.

## codex-runs

It shows the runs of `cx`, a wrapper that runs Codex legs under a supervisor, that this session
started, the main loop and its sub-agents alike. The band shows one row while a run is running or
ended in the last 10 minutes, such as `cx 2 running · 1 failed · 1 lost`. Click it, or run
`/codex-runs`, to open the pane, which Escape closes. Each row gives the role, model and effort,
the verdict, the runtime, the run id, the working folder and the result path. `[output]` shows the
last 200 lines of the result, or of the live stream while the run is running, as plain text.
`[path]` fills the prompt box with the result path. `[stop]` fills it with `/codex runs stop <run
id>` and leaves submitting it to you. The plugin never signals a process. Each run that ends
raises a toast. In VS Code, which has no band, it sets one status line.

It lists the records directory every 5 seconds, or every 2 while the pane is open, and reads a
record only when its modification time changes. It keeps the records whose `claude_session_id` is
this session's id. A record says `running` until cx finishes it, so while one does the plugin runs
`cx runs ls --session <id> --json` every 30 seconds, and on pane open or `[refresh]`, for the
verdict: `lost` means neither the wrapper nor its supervisor is alive, and that run wrote no result.
That command also names the records directory. When cx is not on `PATH` the plugin falls back to
`<state root>/ai-harness/agent-sessions/cx-runs`, the state root being `$XDG_STATE_HOME` (default
`~/.local/state`), or `%LOCALAPPDATA%` on Windows. The schema is
[contracts/cx-runs.schema.json](contracts/cx-runs.schema.json).

With no records directory, the pane says `cx run records unavailable: <reason>`. With a cx too old
to list runs by session, it says how many records carry no session id and to update cx.

## Contracts

[contracts/fleet-mod-ui.schema.json](contracts/fleet-mod-ui.schema.json) describes the two drawing
profiles the plugins follow: `band-pane` (`ai-harness`, `gmail-inbox`) and `headless-transport`
(`compact-guard`). [contracts/mail-pane.schema.json](contracts/mail-pane.schema.json) is the mail
pane file. [contracts/cx-runs.schema.json](contracts/cx-runs.schema.json) is the cx run record and
the `cx runs ls` listing. The plugins never write a contract file the producer owns, except compact-guard's
verdicts.

## Permissions

Each plugin lists every hook, `$` call and environment variable it uses in its own
`ALLOWLIST.toml`. `scripts/check_allowlist.py` holds the `ai-harness` and `codex-runs` plugins to their lists, by a
source scan and by what `claude plugin validate --json` reports. It fails on anything outside the
list and on any `tool.check` or `tool.call` hook, prompt submit, model call, environment write or
network host, whether or not the list names it.

## Develop

You need Claude Code (`claude`) and Python 3.11 or later.

```sh
claude plugin validate .
claude plugin test plugins/ai-harness
claude plugin test plugins/gmail-inbox
claude plugin test plugins/compact-guard
claude plugin test plugins/codex-runs
python3 scripts/check_allowlist.py plugins/ai-harness plugins/codex-runs
```

Raise a plugin's `version` in its `.claude-plugin/plugin.json` whenever a shipped file under its
folder changes; `plugin-release.json` lists which paths count. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
