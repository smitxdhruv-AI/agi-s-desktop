import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { app, shell } from 'electron'

/**
 * Starting with Windows, the way Wispr Flow and Claude do it.
 *
 * On the first run of an installed build, AGI-S adds itself to the apps that
 * start when the person signs in to Windows, and opens quietly in the tray
 * there, so the PC link is ready for tasks sent from the website or a phone.
 * The person can switch it off from the tray menu (or Windows Settings,
 * Apps, Startup), and that choice is kept.
 *
 * The entry is looked up at every start, because "written once" is not "there": a copy first started from inside another
 * packaged app wrote it into that app's private registry, and Windows never saw it. Missing without the person having
 * switched it off, it is put back. After each sign-in AGI-S also checks whether Windows really started it; if not, it
 * changes from the list to the Startup folder. Switched off here or in Windows Settings, it stays off.
 *
 * The Microsoft Store build registers a startup task in its package manifest
 * (appx.addAutoLaunchExtension); Windows manages that one, so the switch there
 * points to Windows Settings instead.
 */

const HIDDEN_ARG = '--hidden'
const NAME = 'com.brightminds.agis'
const SEEN = () => path.join(app.getPath('userData'), 'startup-configured')
const STATE = () => path.join(app.getPath('userData'), 'startup.json')
const FOLDER = () => path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
const LINK = () => path.join(FOLDER(), 'AGI-S.lnk')
const APPROVED = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\'
const LIST = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const store = Boolean(process.windowsStore)
const windows = process.platform === 'win32'

type How = 'list' | 'folder'
/** `since`: when this way was set up. `started`: when Windows last started AGI-S. `missed`: sign-ins in a row it did not. */
type State = { how: How; since: number; started: number; missed: number; /** What the person chose, once they have. */ chosen?: boolean; /** Put back once already. */ again?: boolean }
let state: State = { how: 'list', since: 0, started: 0, missed: 0 }
const keep = () => writeFile(STATE(), JSON.stringify(state)).catch(() => {})

/** Only real installs register: a development run must not add electron.exe to startup. */
const can = () => app.isPackaged && process.platform !== 'linux' && !store

const run = (file: string, args: string[]) => new Promise<string>((done) => execFile(file, args, { windowsHide: true, timeout: 15_000 }, (e, out) => done(e ? '' : String(out))))

/** What Windows Settings says about an entry: 'on', 'off' (switched off by the person), or '' when there is no record. */
async function approval(how: How): Promise<'on' | 'off' | ''> {
  const out = await run('reg.exe', ['query', APPROVED + (how === 'list' ? 'Run' : 'StartupFolder'), '/v', how === 'list' ? NAME : 'AGI-S.lnk'])
  const first = /REG_BINARY\s+([0-9A-F]{2})/i.exec(out)?.[1]
  // An odd first byte is a switched-off entry, an even one an approved entry.
  return first ? (parseInt(first, 16) % 2 ? 'off' : 'on') : ''
}

/** Switched on here after being switched off in Windows Settings: the person's last word counts. */
async function approve(how: How): Promise<void> {
  if ((await approval(how)) !== 'off') return
  await run('reg.exe', ['add', APPROVED + (how === 'list' ? 'Run' : 'StartupFolder'), '/v', how === 'list' ? NAME : 'AGI-S.lnk', '/t', 'REG_BINARY', '/d', '020000000000000000000000', '/f'])
}

/** Switched off in Windows Settings or Task Manager, as last seen. */
let offInWindows = false
/** Whether the entry is on the list, read from the list itself: an entry an older version wrote is not recognised by Electron's own check. */
let listed = false
const readList = async () => void (listed = (await run('reg.exe', ['query', LIST, '/v', NAME])).toLowerCase().includes(path.basename(process.execPath).toLowerCase()))

export function startsWithWindows(): boolean {
  if (store) return true
  if (!can() || offInWindows) return false
  if (windows) return state.how === 'folder' ? existsSync(LINK()) : listed
  return app.getLoginItemSettings({ args: [HIDDEN_ARG] }).openAtLogin
}

export async function setStartsWithWindows(on: boolean, how: How = state.how, asked = true): Promise<void> {
  if (!can()) return
  const folder = windows && how === 'folder'
  app.setLoginItemSettings({ openAtLogin: on && !folder, args: [HIDDEN_ARG] })
  if (!windows) return
  await readList()
  if (on && folder) {
    await mkdir(FOLDER(), { recursive: true }).catch(() => {})
    shell.writeShortcutLink(LINK(), 'create', { target: process.execPath, args: HIDDEN_ARG, description: 'AGI-S', appUserModelId: NAME })
  } else await rm(LINK(), { force: true }).catch(() => {})
  state = { ...state, how, since: Date.now(), missed: how === state.how ? 0 : state.missed, ...(asked ? { chosen: on } : {}) }
  if (on && asked) await approve(how)
  offInWindows = on && (await approval(how)) === 'off'
  await keep()
}

/** When the person signed in to Windows. Not the time since boot: after a "fast" shutdown Windows goes on counting that. */
async function signedInAt(): Promise<number> {
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process explorer | Where-Object SessionId -eq (Get-Process -Id $PID).SessionId | Sort-Object StartTime | Select-Object -First 1).StartTime.ToUniversalTime().ToString('o')"])
  return Date.parse(out.trim()) || 0
}

/** Windows had a sign-in with AGI-S on the list and did not start it. */
export const missedStart = (s: State, signIn: number, now: number): boolean => signIn > 0 && s.since < signIn && s.started < signIn && now - signIn > 180_000

/** First run of an installed build: on by default. Later runs keep the person's choice, and see to it that it works. */
export async function configureStartupOnce(): Promise<void> {
  if (!can()) return
  const known = (await readFile(STATE(), 'utf8').then(JSON.parse).catch(() => null)) as Partial<State> | null
  // The first run that keeps this note knows nothing of earlier sign-ins, so it judges from now on.
  state = { ...state, since: Date.now(), ...known }
  if (!existsSync(SEEN())) {
    await setStartsWithWindows(true, 'list', false)
    await writeFile(SEEN(), new Date().toISOString()).catch(() => {})
    return
  }
  if (!windows) return
  await readList()
  if (process.argv.includes(HIDDEN_ARG)) {
    state = { ...state, started: Date.now(), missed: 0 }
    await keep()
    offInWindows = (await approval(state.how)) === 'off'
    return
  }
  if (startsWithWindows()) return void look().catch(() => {})
  if (state.chosen === undefined && !known?.since) return void (await setStartsWithWindows(true, 'list', false))
  // Seen before, not on the list, and nobody switched it off here: it never got there, or something took it away. Once.
  if (state.chosen === undefined && !state.again) {
    state = { ...state, again: true }
    await setStartsWithWindows(true, state.how, false)
  }
}

async function look(): Promise<void> {
  if ((await approval(state.how)) === 'off') return void (offInWindows = true)
  if (!missedStart(state, await signedInAt(), Date.now())) return
  state = { ...state, missed: state.missed + 1 }
  await setStartsWithWindows(true, state.how === 'list' ? 'folder' : 'list', false)
}

/** Opened by Windows at sign-in: stay in the tray instead of popping a window. */
export function launchedAtLogin(): boolean {
  if (process.argv.includes(HIDDEN_ARG)) return true
  if (process.platform === 'darwin') return app.getLoginItemSettings().wasOpenedAtLogin
  // A Store startup task passes no arguments; a launch within three minutes of boot is that.
  return store && os.uptime() < 180
}

export const startupManagedByWindows = store
