# atrous: drive the person's window

Atrous shows spaces, tabs and panes. atrous-core (`atc`) runs their terminals
and keeps them alive when the window closes. Use `atrous` only to change
what the person sees. For starting, reading, messaging, waiting on or cleaning
up agents and programs, read `atc --skill` and use atc.
Your terminal address is `$ATC_TERMINAL_ID`; it is not a pane ID.

## Inspect before acting

```sh
atrous ls          # spaces > tabs > terminals, including pane IDs
atrous status      # current layout, focus, overlays, zoom and file/mod errors
atrous commands    # available commands, arguments and descriptions
```

`ls` and `status` talk to the running window, not a new app. `commands`
prints the built-in command list even without an open window. Do not launch bare
`atrous` to inspect it: that opens or raises the window. Do not stop,
signal or restart the person's app or core. A window closing does not kill
its terminals.

`app.check_updates` checks for newer releases. Settings reports "Up to date"
only after a successful check; on failure, check the connection and retry.

Settings > Accounts controls the account for new Codex and Claude Code launches.
With automatic switching and "Resume running agents after a quota limit" enabled,
new interactive launches through Atrous can resume their exact saved conversation
on another linked account after a confirmed quota error. The warning threshold
does not interrupt work. Claude Code requires 2.1.318 or newer; unsupported launch
modes keep their original behavior. Manual exits never trigger a handoff; a CLI that
ignores its exit keys during a handoff is ended before the resume. An agent whose own
account shows room again after the error stays on it. Settings > Accounts offers
Reconnect for an account whose login expired or was refused; it changes only that account.
The terminal's `atrous-account` label follows its current account; the JSON label
`atrous.account.handoff` reports `switching`, `waiting` or `resumed`. Once its session is
known, `atrous.resume` names that exact session, so a reboot brings each agent back on its
own conversation.

A Claude Code lead started there that spawns an agent team (agent teams enabled) gets
each teammate as a pane of its tab, the lead left and teammates stacked right; the
teammates' terminals carry `atrous.lead`, `atrous.teammate` and `atrous.color`. A
Claude Code waiting at its prompt shows idle while its teammates or background subagents work
(`atrous.own-turn=idle`; `atc` alone still reports it working, as Claude Code does); a lead
rings once for its team, teammates only when they need the person. A teammate ends when its
lead's Claude Code is gone. A `teammateMode` the person set keeps Claude Code's own behavior.

## Show something when asked

New spaces and tabs are shown immediately: only create them when asked.
Pick an explicit, useful name for every new space and tab; don't rely on
default names. Use IDs from `ls` rather than guessing or acting on the wrong
focused pane.

```sh
atrous do space.new --name api --folder /path/to/api
atrous do tab.new --name "fix login" --argv '["claude"]' --task "Look at the login bug"
atrous do pane.split --direction right --pane p12
atrous do tab.arrange '{"layout":"grid","cells":["p12","p13",{"mod":"snap-assist"},{"mod":"snap-assist"}]}'
atrous do agent.focus --terminal t7
```

For a remote space:

```sh
atrous do space.new --name "remote api" --machine vps --folder /srv/api
```

The folder is on that machine; tabs and splits in the space stay there.
New-space keys and clicks follow the focused space's machine. Script commands
without `--machine` still use this computer; `--machine ''` explicitly chooses it.
The agent menu checks and starts agents in the remote Unix user's
login/interactive shell (sh, bash, zsh, dash, ksh or fish), including its
configured PATH. Other shells keep the sh launcher.
`terminal.open --folder /path --place down` starts the split in that folder,
including when `--argv` supplies a program. Without `--folder`, it follows the
focused terminal's folder.
`atc machine ls` lists machines. Use `atc run --on vps ...`, `atc exec --on vps ...`
and `atc file ... --on vps ...` for remote work, not your local file tools.

`do` accepts `--key value` arguments (JSON for arrays/objects) or one JSON
object. Unknown argument names fail and list valid names. Target IDs (`id`,
`pane`, `space`, `terminal`) must be strings; other non-null types fail before
the current-target default can apply. Null keeps its omitted-argument meaning.
Use `commands` to confirm the command's exact shape:

```sh
atrous do pane.split '{"direction":"right","pane":"p12"}'
```

`terminal.search` opens a find bar in the focused terminal. It searches that
terminal's screen and scrollback; Enter and Shift-Enter move between matches,
Escape closes the bar while its find field has focus, and each terminal keeps its own query (reopening selects it, so typing replaces it).
Clicking the terminal while the bar is open puts typing, including Escape, back in the program; the bar and its matches stay.

It prints the created IDs (for example `{ "pane": "...", "terminal": "..." }`)
or `{ "error": "..." }` and exits 1. Read the result, then inspect `ls` or
`status` to confirm. Commands invoked by an agent never open a missing-argument
dialog: supply all required arguments. A successful launch reply means the
terminal was created, not that its program started correctly. If it exits
with a nonzero code within two seconds, the window shows an error toast with
the exit code and last output lines.

A terminal started with atc opts into the window with `atrous.space=<id>`.
`atrous.tab=<id>` chooses its tab; without it, Atrous creates a tab in that space.
Unlabeled workers stay hidden. Do not add labels just to run a background
worker. Use app commands when the
user wants to see a new tab or split, atc for orchestration that need not change
the screen.

## Customize layouts, keys, or mods

First read `~/.config/atrous/AGENTS.md` (or `$ATROUS_HOME/AGENTS.md` if
set). It is the installed guide to settings, layouts, commands and mods.
Read the generated `.d.ts` files beside it for full API details; do not edit
those files or the generated guide. The app rewrites them on start.

- Home defaults to `~/.config/atrous`; `ATROUS_HOME` selects another.
- Mods live in `mods/<name>/` with `main.js` and optional `mod.json`.
  They are trusted JavaScript with command and network access.
  `"focusable": true` in `mod.json` lets `pane.go` move onto a copy; it receives
  `"focus"` from `nextCommand()` and focuses its own keyboard handle.
- Shipped mods belong to Atrous: duplicate with `mod.clone` before editing.
  Shipped layouts likewise use `layout.clone` for a personal copy.
  Discover required arguments with `atrous commands`.
- Save to reload. A broken save keeps the old version running and reports
  an error in `status`; a still-working screen is not proof the edit worked.
- Make only the requested change. Don't touch unrelated mods or settings.
- Use theme colors. Do not retain a mod's `cx` across callbacks; each
  callback receives its own. Native animations, not redraw timers, keep
  the window cheap to run. Root `on_size_change((size, cx) => …)` reports
  logical pixels after layout, including resizes without pointer movement.
  `on_bounds_change((bounds, cx) => …)` also reports `x` and `y` in window-client
  logical pixels, including moves without a size change; give the element a stable id.
  Optional `View.close(cx)` gets one bounded final call; start cleanup there,
  not in an earlier task. The installed guide explains its 250 ms quit budget
  and which cleanup commands go out before shutdown.

After every mod change:

```sh
atrous check ~/.config/atrous/mods/<name>
atrous status
atrous shot /tmp/mod.png   # then look at the picture
```

`check` loads the mod and renders it once. It exits nonzero with the exact
error. Never call a mod done without a passing check. Then confirm it is
shown correctly in the running window with `shot`; don't claim a visual
check you haven't made.

`atrous shot [file.png]` saves the window's last frame and prints its
absolute path (default: `atrous-shot.png` in your current folder). It is the
app's own rendering at full pixel size: terminals, images, overlays and
floats included, even when the window is covered or minimized. No screen
capture or permissions. It needs a running window that has drawn a frame;
`ATROUS_HOME` selects the window, as for `status`.

## Problems and safety

If Atrous misbehaves, `atrous feedback "<what happened>"` drafts a report.
The person reviews and sends it; it does not silently send feedback.

Never experiment with pointer/key automation on the person's real display.
When developing the app on Linux, its `scripts/sandbox` provides an isolated
home, core and display: `up`, `do`, `status`, `shot`, then `down` when done.
Never stop a server or session you didn't start.
