// REPL driver for the MySQL Browser Electron app (see SKILL.md next to this file).
// Reads one command per line from stdin, runs them strictly in order, so it works
// both interactively (in tmux) and as a script: `node driver.mjs < steps.txt`.
//
// The app runs from the built output (`npm run build`) with its own app data under
// RUN_DIR, never the user's real connections.
import { _electron as electron } from 'playwright-core'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { isatty } from 'node:tty'

const APP_DIR = path.resolve(import.meta.dirname, '../../..')
const RUN_DIR = path.resolve(process.env.RUN_DIR || path.join(os.tmpdir(), 'mysql-browser-run'))
const XDG_DIR = path.join(RUN_DIR, 'xdg')
// Electron on Linux keeps userData in $XDG_CONFIG_HOME/<package name>.
const USER_DATA = path.join(XDG_DIR, 'mysql-browser')
const SHOT_DIR = process.env.SCREENSHOT_DIR || path.join(RUN_DIR, 'shots')
const ELECTRON = path.join(APP_DIR, 'node_modules/electron/dist/electron')

let app = null
let page = null

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const need = () => {
  if (!page) throw new Error('launch first')
  return page
}
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
const connectionsFile = () => path.join(USER_DATA, 'connections.json')
/** `a=b` → ['a', 'b'], splitting on the first `=` only. */
const pair = (arg) => {
  const at = arg.indexOf('=')
  if (at < 0) throw new Error(`expected <label>=<value>, got "${arg}"`)
  return [arg.slice(0, at).trim(), arg.slice(at + 1).trim()]
}

const COMMANDS = {
  help() {
    console.log('commands:', Object.keys(COMMANDS).join(', '))
    console.log('app data:', USER_DATA)
  },

  // --- app data ------------------------------------------------------------

  /** Deletes this driver's app data (never the user's). Only while the app is closed. */
  reset() {
    if (app) throw new Error('quit first')
    fs.rmSync(XDG_DIR, { recursive: true, force: true })
    console.log('removed', XDG_DIR)
  },

  /**
   * seed <name> <mysql|postgres> <host> <port> <user> <password> [database]
   * Adds or replaces a saved connection. The password is stored as plain text,
   * which the app reads as-is (only `enc:v1:` values are decrypted).
   */
  seed(arg) {
    if (app) throw new Error('quit first: the app rewrites connections.json')
    const [name, engine, host, port, user, password = '', database = ''] = arg.split(/\s+/)
    if (!name || !engine || !host || !port || !user) throw new Error('usage: seed <name> <engine> <host> <port> <user> [password] [database]')
    fs.mkdirSync(USER_DATA, { recursive: true })
    const id = 'conn_' + name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()
    const rest = readJson(connectionsFile(), []).filter((c) => c.id !== id)
    rest.push({ id, name, method: 'tcp', engine, host, port: Number(port), user, password, database, createdAt: Date.now() })
    fs.writeFileSync(connectionsFile(), JSON.stringify(rest, null, 2))
    console.log(`seeded ${name} (${id})`)
  },

  /** Prints each saved connection's preference overrides. */
  stored() {
    for (const c of readJson(connectionsFile(), [])) console.log(`${c.name} [${c.id}] prefs=${JSON.stringify(c.prefs ?? {})}`)
  },

  /** tabs <connection name>: prints the saved query tabs (sessions/<id>/tabs/*.json). */
  tabs(name) {
    const conn = readJson(connectionsFile(), []).find((c) => c.name === name)
    if (!conn) throw new Error(`no saved connection named "${name}"`)
    const dir = path.join(USER_DATA, 'sessions', conn.id, 'tabs')
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    if (files.length === 0) return console.log('(no saved tabs)')
    for (const f of files) {
      const tab = readJson(path.join(dir, f), {})
      console.log(`--- ${f} (${(tab.sql ?? '').length} chars, result ${tab.result ? 'kept' : 'none'})`)
      console.log(tab.sql)
    }
  },

  // --- app lifecycle -------------------------------------------------------

  async launch() {
    if (app) return console.log('already launched')
    if (!fs.existsSync(path.join(APP_DIR, 'out/main/index.js'))) throw new Error('no build output: run `npm run build` first')
    fs.mkdirSync(XDG_DIR, { recursive: true })
    app = await electron.launch({
      executablePath: ELECTRON,
      args: ['--no-sandbox', APP_DIR],
      cwd: APP_DIR,
      env: { ...process.env, XDG_CONFIG_HOME: XDG_DIR },
      timeout: 30_000
    })
    // Refuse to go on against anything but this driver's own app data.
    const userData = await app.evaluate(({ app }) => app.getPath('userData'))
    if (path.resolve(userData) !== USER_DATA) {
      await app.close().catch(() => undefined)
      app = null
      throw new Error(`app opened ${userData}, expected ${USER_DATA}; stopped`)
    }
    page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    await page.locator('.conn-tabbar').waitFor()
    // Collect the connection workers' log lines for the `logs` command.
    await page.evaluate(() => {
      window.__driverLogs = []
      window.api.session.onLog((e) => window.__driverLogs.push(`${new Date().toISOString().slice(11, 23)} ${e.level} ${e.message}`))
    })
    console.log('launched. app data:', userData)
  },

  /** Prints the connection workers' log lines since the last `logs`, then clears them. */
  async logs() {
    const lines = await need().evaluate(() => window.__driverLogs.splice(0))
    console.log(lines.length ? lines.map((l) => '  ' + l).join('\n') : '  (no log lines)')
  },

  async quit() {
    if (app) await app.close().catch(() => undefined)
    app = null
    page = null
  },

  // --- generic UI ------------------------------------------------------------

  async ss(name) {
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    const file = path.join(SHOT_DIR, (name || `ss-${Date.now()}`) + '.png')
    await need().screenshot({ path: file })
    console.log('screenshot:', file)
  },
  async click(selector) {
    await need().locator(selector).first().click()
    console.log('clicked', selector)
  },
  async 'click-text'(text) {
    await need().getByText(text, { exact: true }).first().click()
    console.log('clicked', JSON.stringify(text))
  },
  async type(text) {
    await need().keyboard.type(text, { delay: 5 })
  },
  async press(key) {
    await need().keyboard.press(key)
  },
  async wait(selector) {
    await need().locator(selector).first().waitFor()
    console.log('found', selector)
  },
  async sleep(seconds) {
    await sleep(Number(seconds) * 1000)
  },
  async eval(expr) {
    console.log(JSON.stringify(await need().evaluate(expr)))
  },
  async text(selector) {
    console.log(await need().locator(selector || 'body').first().innerText())
  },
  /** expect <text>: PASS if the window shows the text, else FAIL. */
  async expect(text) {
    const found = (await need().locator('body').innerText()).includes(text)
    console.log(`${found ? 'PASS' : 'FAIL'} expect ${JSON.stringify(text)}`)
  },
  async windows() {
    if (!app) throw new Error('launch first')
    for (const w of app.windows()) console.log(' ', w.url())
  },

  // --- this app ----------------------------------------------------------------

  /** open <connection name>: opens it from the home page and waits for it to connect. */
  async open(name) {
    const p = need()
    await p.locator('.home-tab').click()
    await p.getByText(name, { exact: true }).first().dblclick()
    const dot = p.locator('.conn-tab.active .status-dot')
    for (let i = 0; i < 120; i++) {
      const cls = (await dot.getAttribute('class').catch(() => '')) ?? ''
      if (/\bconnected\b/.test(cls)) return console.log('connected:', name)
      if (/\berror\b/.test(cls)) return console.log('ERROR connecting:', await p.locator('.status-text').first().innerText().catch(() => '?'))
      await sleep(250)
    }
    console.log('TIMEOUT waiting for', name, 'to connect')
  },

  /** Closes the active connection tab (its query tabs are saved first). */
  async 'close-conn'() {
    const p = need()
    const tabs = p.locator('.conn-tab:not(.home-tab)')
    const before = await tabs.count()
    await p.locator('.conn-tab.active .tab-close').click()
    for (let i = 0; i < 100 && (await tabs.count()) >= before; i++) await sleep(100)
    console.log(`closed; ${await tabs.count()} connection tab(s) still open`)
  },

  /**
   * sql <text>: replaces the active editor's text; `\n` in the text becomes a
   * new line. Done as one editor transaction, as a paste would be, so neither
   * focus nor the completion popup can mangle it, and then checked.
   */
  async sql(text) {
    const p = need()
    const value = text.replace(/\\n/g, '\n')
    // CodeMirror keeps its view on the content element (`cmTile.root.view`);
    // that is internal, so a different @codemirror/view may need this updated.
    const held = await p.evaluate((value) => {
      const view = document.querySelector('.cm-content')?.cmTile?.root?.view
      if (!view) return null
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: value.length } })
      view.focus()
      return view.state.doc.toString()
    }, value)
    if (held === null) throw new Error('no editor found (is a query tab open?)')
    if (held !== value) throw new Error(`editor holds ${JSON.stringify(held)}`)
  },

  /**
   * run [all] [stop=<seconds>]: runs the statement under the cursor (or the
   * whole script) and waits for it to finish, clicking Stop after that many
   * seconds if `stop=` is given.
   */
  async run(arg) {
    const p = need()
    const words = arg.split(/\s+/).filter(Boolean)
    const stopWord = words.find((w) => w.startsWith('stop='))
    const stopAfter = stopWord ? Number(stopWord.slice(5)) * 1000 : null
    const stop = p.locator('.stop-btn').first()
    const started = Date.now()
    await p.locator('.cm-content').first().focus()
    await p.keyboard.press(words.includes('all') ? 'Control+Shift+Enter' : 'Control+Enter')
    // A fast query may finish before the Stop button ever lights up.
    for (let i = 0; i < 20 && (await stop.isDisabled()); i++) await sleep(50)
    let stopped = false
    while (!(await stop.isDisabled())) {
      if (Date.now() - started > 120_000) return console.log('still running after 120 s')
      if (!stopped && stopAfter !== null && Date.now() - started >= stopAfter) {
        await stop.click()
        stopped = true
        console.log(`clicked Stop at ${((Date.now() - started) / 1000).toFixed(1)}s`)
      }
      await sleep(100)
    }
    console.log(`finished in ${((Date.now() - started) / 1000).toFixed(1)}s`)
    await COMMANDS.history()
  },

  /** Prints the history rows (#, action, message, duration). */
  async history() {
    const rows = await need().locator('.history-table tbody tr').allInnerTexts()
    for (const row of rows) console.log('  ' + row.replace(/\s*\t\s*/g, ' | ').replace(/\s+\n/g, ' '))
  },

  /** Opens the active connection's Preferences dialog and prints its values. */
  async prefs() {
    const p = need()
    await p.getByRole('button', { name: 'Preferences' }).click()
    await p.locator('.prefs-grid').first().waitFor()
    const fields = await p.evaluate(() =>
      [...document.querySelectorAll('.prefs-grid > label')].map(
        (label) => `${label.textContent} ${label.nextElementSibling?.querySelector('input')?.value}`
      )
    )
    for (const field of fields) console.log('  ' + field)
  },

  /** set-pref <label start>=<value>, in the open dialog, e.g. `set-pref Auto-save=0`. */
  async 'set-pref'(arg) {
    const [label, value] = pair(arg)
    const input = need().locator('.prefs-grid > label', { hasText: label }).first().locator('xpath=following-sibling::div[1]//input')
    await input.fill(value)
    console.log(`set ${label} = ${value}`)
  },

  /** Clicks OK in the open dialog and waits for it to close. */
  async ok() {
    const p = need()
    await p.getByRole('button', { name: 'OK', exact: true }).click()
    await p.locator('.prefs-grid').first().waitFor({ state: 'detached' })
    console.log('saved')
  }
}

// Electron would otherwise compete for stdin: read the raw fd.
const input = fs.createReadStream(null, { fd: fs.openSync('/dev/stdin', 'r') })
const rl = readline.createInterface({ input, output: process.stdout, prompt: 'driver> ', terminal: false })
// A step file's commands are echoed so the output reads as a transcript.
const echo = !isatty(0)
const queue = []
let busy = false
let ended = false

async function drain() {
  if (busy) return
  busy = true
  while (queue.length > 0) {
    const line = queue.shift().trim()
    if (!line || line.startsWith('#')) continue
    const space = line.indexOf(' ')
    const cmd = space < 0 ? line : line.slice(0, space)
    const arg = space < 0 ? '' : line.slice(space + 1).trim()
    if (echo) console.log(`> ${line}`)
    const fn = COMMANDS[cmd]
    if (!fn) {
      console.log(`unknown command: ${cmd} (try: help)`)
      continue
    }
    try {
      await fn(arg)
    } catch (err) {
      console.log('ERROR:', err.message.split('\n')[0])
    }
    if (cmd === 'quit') {
      queue.length = 0
      ended = true
    }
  }
  busy = false
  if (ended) {
    await COMMANDS.quit()
    process.exit(0)
  }
  rl.prompt()
}

rl.on('line', (line) => {
  queue.push(line)
  void drain()
})
rl.on('close', () => {
  ended = true
  void drain()
})

console.log(`MySQL Browser driver: "help" for commands. App data: ${USER_DATA}`)
rl.prompt()
