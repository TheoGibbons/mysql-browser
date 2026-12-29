---
name: run-app
description: Build, launch and drive the MySQL Browser Electron app against a throwaway database, to see a change working in the real app. Use when asked to run, start, screenshot or click through the app, or to check a change end to end (connections, query tabs, Preferences, autosave).
---

MySQL Browser is an Electron app. To use it from an agent, drive it through
the Playwright REPL in `.claude/skills/run-app/driver.mjs`. The driver reads
one command per line, runs each to completion before the next, and works two
ways: piped a step file, or typed into tmux.

All paths are relative to the repo root.

## Prerequisites

- `npm install`. This brings in `playwright-core`, a dev dependency used only by this driver.
- `npx install-electron`. Electron no longer downloads itself during `npm install`.
- A display. In WSL, WSLg already provides one (`DISPLAY=:0`), and the app window
  opens on the Windows desktop while the driver runs. On a headless Linux box,
  wrap the driver in `xvfb-run -a`.
- A database to connect to. Docker is the quickest way:

```bash
docker run -d --rm --name mysqlbrowser-run-test -p 127.0.0.1:33999:3306 \
  -e MYSQL_ROOT_PASSWORD=run-test mysql:8.0
until docker exec mysqlbrowser-run-test mysqladmin -uroot -prun-test ping >/dev/null 2>&1; do sleep 1; done
# when finished:
docker stop mysqlbrowser-run-test   # --rm removes it
```

## Build

The driver launches the built app (`out/`), so rebuild after every change:

```bash
npm run build
```

## Run

Run a step file (lines starting with `#` are comments):

```bash
RUN_DIR=/path/to/scratch node .claude/skills/run-app/driver.mjs < .claude/skills/run-app/smoke.txt
```

Or run it interactively in tmux:

```bash
tmux new-session -d -s app -x 200 -y 50
tmux send-keys -t app 'RUN_DIR=/path/to/scratch node .claude/skills/run-app/driver.mjs' Enter
timeout 20 bash -c 'until tmux capture-pane -t app -p | grep -q "driver>"; do sleep 0.2; done'
tmux send-keys -t app 'launch' Enter
timeout 60 bash -c 'until tmux capture-pane -t app -p | grep -q "launched"; do sleep 0.2; done'
tmux capture-pane -t app -p
```

`RUN_DIR` holds the driver's own app data (`RUN_DIR/xdg`) and screenshots
(`RUN_DIR/shots`). It defaults to `$TMPDIR/mysql-browser-run`; in a Claude
session, point it at the scratchpad. Then look at the screenshots: a blank
frame means the app didn't load.

## Commands

| command | what it does |
|---|---|
| `reset` | delete the driver's app data (app must be closed) |
| `seed <name> <mysql\|postgres> <host> <port> <user> [password] [database]` | add a saved connection (app must be closed) |
| `launch` / `quit` | start the app (refuses unless its app data is under `RUN_DIR`) / close it |
| `open <connection name>` | open it from the home page and wait for it to connect |
| `close-conn` | close the active connection tab |
| `sql <text>` | replace the editor's text and check it took; `\n` makes a new line |
| `run` / `run all` [`stop=<seconds>`] | run the statement under the cursor / the whole script, wait, print history; `stop=` clicks Stop after that long |
| `history` | print the history rows |
| `logs` | print the connection workers' log lines since the last `logs` |
| `prefs` | open the connection's Preferences dialog and print its values |
| `set-pref <label start>=<value>` | fill a field in the open dialog, e.g. `set-pref Auto-save=0` |
| `ok` | click OK in the dialog and wait for it to close |
| `stored` | print each saved connection's preference overrides from disk |
| `tabs <connection name>` | print the query tabs saved on disk for that connection |
| `ss [name]` | screenshot to `RUN_DIR/shots/<name>.png` |
| `expect <text>` | print PASS or FAIL for whether the window shows the text |
| `click <css>` / `click-text <text>` | click an element |
| `type <text>` / `press <key>` | keyboard input |
| `wait <css>` / `sleep <seconds>` | wait |
| `text [css]` / `eval <js>` / `windows` | inspect the page |

## Gotchas

- **Your real connections are never used.** The driver sets `XDG_CONFIG_HOME`,
  so Electron keeps its app data under `RUN_DIR/xdg/mysql-browser`, and `launch`
  stops if the app reports any other folder. The Windows install's data in
  `%APPDATA%\mysql-browser` is never touched.
- **Seeded passwords are plain text.** The app reads stored values as they are
  unless they start with `enc:v1:`, so `seed` needs no encryption.
- **`--ozone-platform=headless` hangs the launch.** Use a real display (WSLg)
  or `xvfb-run`.
- **The editor reports text 300 ms after typing, or when it loses focus.** Keep
  this in mind when checking what got saved.
- **Set SQL with `sql`, not keystrokes.** Typing into the editor straight after
  a dialog closes sometimes lands wrong text, and a typed Enter can be taken by
  the completion popup. `sql` sets the text in one editor transaction through
  CodeMirror's view on `.cm-content` (`cmTile.root.view`, an internal of
  `@codemirror/view`), then checks it. If an upgrade breaks it, it says so.
- **Two ways a cancel ends a statement.** `SELECT SLEEP(n)` returns 1 when
  cancelled, while a heavy query fails with "Query execution was interrupted",
  for example `SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c`.
  Test Stop and the read timeout with both, and with two-statement scripts
  (`run all stop=1`).
- **Stopping a stuck app.** Find it with `pgrep -af electron/dist/electron` and
  kill it by PID. Don't use `pkill -f` with a pattern that also appears in your
  own command line: it kills your shell.
