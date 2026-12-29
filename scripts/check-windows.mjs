/**
 * Installs the latest release, saves a connection in it, installs the build from
 * release/ over the top, and checks the app opens and still has the password. Then
 * checks that this build saves passwords, and never erases one it cannot read.
 *
 * Only for a throwaway Windows machine: it installs the app and writes to its
 * real data folder. CI runs it (.github/workflows/ci.yml).
 */
import { _electron as electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

if (process.platform !== 'win32' || !process.env.CI) throw new Error('Only for CI on Windows.')

const [previousInstaller] = process.argv.slice(2)
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const newInstaller = path.resolve('release', `MySQL-Browser-Setup-${version}.exe`)
const exe = path.join(process.env.LOCALAPPDATA, 'Programs', 'MySQL Browser', 'MySQL Browser.exe')
const electronVersion = JSON.parse(fs.readFileSync('node_modules/electron/package.json', 'utf8')).version
const connectionsFile = path.join(process.env.APPDATA, 'mysql-browser', 'connections.json')
const PASSWORD = 'påss "zebra"'

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
  if (!ok) process.exitCode = 1
}

async function withApp(run) {
  if (!fs.existsSync(exe)) throw new Error(`Not installed at ${exe}`)
  const app = await electron.launch({ executablePath: exe, timeout: 60_000 })
  try {
    const page = await app.firstWindow()
    await page.locator('.conn-tabbar').waitFor({ timeout: 30_000 })
    return await run(page)
  } finally {
    await app.close()
  }
}

const readStored = () => JSON.parse(fs.readFileSync(connectionsFile, 'utf8'))
const storedPassword = () => readStored().find((c) => c.id === 'conn_check').password
const isEncrypted = (value) => value.startsWith('enc:') && !fs.readFileSync(connectionsFile, 'utf8').includes('zebra')

/** The password as the app shows it. */
const shownPassword = (page) =>
  page.evaluate(async () => (await window.api.connections.list()).find((c) => c.id === 'conn_check')?.password)

/** Saves the connection the way the Preferences dialog does: all of it, as the app shows it. */
const savePreferences = (page, prefs) =>
  page.evaluate(async (prefs) => {
    const shown = (await window.api.connections.list()).find((c) => c.id === 'conn_check')
    await window.api.connections.save({ ...shown, prefs })
  }, prefs)

const install = (file) => execFileSync(path.resolve(file), ['/S'], { stdio: 'inherit' })

install(previousInstaller)
const before = await withApp(async (page) => {
  await page.evaluate(
    (password) =>
      window.api.connections.save({
        id: 'conn_check', name: 'check', engine: 'mysql', method: 'tcp', host: '127.0.0.1',
        port: 3306, user: 'root', password, createdAt: 1
      }),
    PASSWORD
  )
  return page.evaluate(() => window.api.app.info())
})
console.log('previous release:', JSON.stringify(before))

const byPrevious = storedPassword()
check('the password is encrypted on disk', isEncrypted(byPrevious), byPrevious.slice(0, 12))

install(newInstaller)
await withApp(async (page) => {
  const info = await page.evaluate(() => window.api.app.info())
  console.log('this build:', JSON.stringify(info))
  // Between releases both have the same version number, so compare Electron as well.
  check('this build is installed', info.version === version && info.electron === electronVersion)

  const saved = await page.evaluate(() => window.api.connections.list())
  check('the saved password still opens', saved.find((c) => c.id === 'conn_check')?.password === PASSWORD)

  const copied = await page.evaluate(async () => {
    await window.api.clipboard.write('a\tb\r\nhéllo')
    return window.api.clipboard.read()
  })
  check('copy and paste', copied === 'a\tb\r\nhéllo', JSON.stringify(copied))

  // Nothing listens here: a refused connection shows the worker and driver loaded.
  const error = await page.evaluate((c) => window.api.connections.test(c, 't').then(() => 'connected', (e) => e.message), {
    ...saved.find((c) => c.id === 'conn_check'), port: 1
  })
  check('the database worker runs', /ECONNREFUSED/.test(error), error.slice(0, 120))
  await page.screenshot({ path: 'release/check-windows.png' })

  await savePreferences(page, { readTimeoutSec: 31 })
})

// On Windows, encrypting the same text twice gives different values, so a new one is this build's.
const byThisBuild = storedPassword()
check('this build encrypts the password', isEncrypted(byThisBuild) && byThisBuild !== byPrevious, byThisBuild.slice(0, 12))
await withApp(async (page) => {
  check('the password this build saved opens after a restart', (await shownPassword(page)) === PASSWORD)
})

// Change the last byte, so the password can no longer be decrypted.
const bytes = Buffer.from(byThisBuild.slice('enc:v1:'.length), 'base64')
bytes[bytes.length - 1] ^= 1
const damaged = 'enc:v1:' + bytes.toString('base64')
fs.writeFileSync(
  connectionsFile,
  JSON.stringify(readStored().map((c) => (c.id === 'conn_check' ? { ...c, password: damaged } : c)))
)
await withApp(async (page) => {
  check('an unreadable password shows as blank', (await shownPassword(page)) === '')
  await savePreferences(page, { readTimeoutSec: 32 })
  check('saving preferences keeps an unreadable password', storedPassword() === damaged)
  await page.evaluate(() =>
    window.api.connections.importAll({ connections: [{ id: 'conn_other', name: 'other', engine: 'mysql' }] })
  )
  check('importing keeps an unreadable password', readStored().length === 2 && storedPassword() === damaged)
})
