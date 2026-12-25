import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, Notification } from 'electron'
import { autoUpdater } from 'electron-updater'

/**
 * Updates install themselves, like Claude's desktop app.
 *
 * Two layers. The app inside the window is the live web app, which reloads
 * itself onto each release (see LiveUpdate in the frontend), so most changes
 * reach people within minutes of a deploy with nothing to install. The shell
 * around it (this Electron app) comes from GitHub Releases
 * (smitxdhruv-AI/agi-s-desktop): every release builds a new installer with a
 * higher version and a latest.yml.
 *
 * The shell checks at start, every ten minutes and whenever the window comes
 * back into focus. As soon as there is a newer version the window shows an
 * "Update" button: one press fetches it (with how far it is), restarts AGI-S
 * and opens it again; while a task works, it does so the moment the task ends.
 * Without a press it is never put in under someone's hands: it installs when
 * AGI-S is quit or when its window has been closed to the tray for a while.
 * A copy that was in the tray comes back in the tray.
 *
 * Installed copies only: the portable zip and Store installs are updated by
 * other means. On a Mac, installing an update needs a signed app (see SIGNING.md).
 */

let checking = false
let lastCheck = 0
let ready: string | null = null
let installing = false
/** The newest version found, how much of it is here, and whether the person asked for it. */
export type UpdateState = { version: string; stage: 'found' | 'downloading' | 'ready' | 'waiting' | 'restarting' | 'failed'; percent: number }
let found = ''
let percent = 0
let wanted = false
let failed = false
let tell: () => void = () => {}
export const updateState = (): UpdateState | null =>
  found ? { version: found, percent, stage: installing ? 'restarting' : failed ? 'failed' : ready ? (wanted ? 'waiting' : 'ready') : wanted ? 'downloading' : 'found' } : null

/** When a task last used this computer. It may have been started in a browser or on the phone, so the window here knows nothing of it. */
let lastUsed = 0
export const usedNow = () => void (lastUsed = Date.now())
const STILL_WORKING_MS = 5 * 60_000

/** Asks the page whether anything is in flight that a restart would interrupt. */
async function busy(win: BrowserWindow | null): Promise<boolean> {
  if (Date.now() - lastUsed < STILL_WORKING_MS) return true
  if (!win || win.isDestroyed()) return false
  try {
    return Boolean(await win.webContents.executeJavaScript('typeof window.__agisBusy === "function" ? window.__agisBusy() : false', true))
  } catch {
    return false
  }
}

/** How long the window has been out of sight. */
let hiddenSince = 0
const AWAY_MS = 2 * 60_000
/** Left for the next start: come back in the tray, not on top of what the person is doing. */
const QUIET = () => path.join(app.getPath('userData'), 'back-in-tray')

/** True once, right after an update that was put in while AGI-S was in the tray. */
export function backInTray(): boolean {
  try {
    const at = Number(readFileSync(QUIET(), 'utf8'))
    rmSync(QUIET(), { force: true })
    return Date.now() - at < 10 * 60_000
  } catch {
    return false
  }
}

async function install(getWindow: () => BrowserWindow | null, inTray: boolean): Promise<boolean> {
  if (!ready || installing || (await busy(getWindow()))) return false
  installing = true
  tell()
  if (inTray) {
    try {
      writeFileSync(QUIET(), String(Date.now()))
    } catch {
      /* it opens its window instead */
    }
  }
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
  return true
}

/** The person pressed "Update": it is fetched if it is not here yet, and put in as soon as nothing is running. */
export function takeUpdate(getWindow: () => BrowserWindow | null): UpdateState | null {
  if (!found) return null
  wanted = true
  if (failed || (!ready && !percent)) {
    failed = false
    void autoUpdater.checkForUpdates().then(() => autoUpdater.downloadUpdate()).catch(() => {})
  }
  void install(getWindow, false)
  tell()
  return updateState()
}

/** The person pressed "Update ready" (windows of before December 24). False while something is running that a restart would cut off. */
export const installNow = (getWindow: () => BrowserWindow | null) => install(getWindow, false)
export const updateReady = () => ready

function installIfAway(getWindow: () => BrowserWindow | null) {
  const w = getWindow()
  if (!w || w.isDestroyed()) return
  if (w.isVisible()) return void (hiddenSince = 0)
  hiddenSince ||= Date.now()
  if (ready && Date.now() - hiddenSince > AWAY_MS) void install(getWindow, true)
}

export function initAutoUpdate(getWindow: () => BrowserWindow | null) {
  if (!app.isPackaged) return
  // Store installs are updated by the Microsoft Store itself.
  if (process.windowsStore) return
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  tell = () => {
    const w = getWindow()
    if (w && !w.isDestroyed()) w.webContents.send('update:state', updateState())
  }
  autoUpdater.on('update-available', (info) => {
    if (found !== info.version) (percent = 0), (ready = null)
    found = info.version
    failed = false
    tell()
  })
  autoUpdater.on('download-progress', (p) => {
    const now = Math.min(99, Math.floor(p.percent))
    if (now === percent) return
    percent = now
    if (wanted) tell()
  })
  autoUpdater.on('update-downloaded', (info) => {
    found = ready = info.version
    percent = 100
    failed = false
    getWindow()?.webContents.send('update:ready', ready)
    tell()
    if (wanted) void install(getWindow, false)
  })
  autoUpdater.on('error', (e) => {
    console.warn('[update]', e?.message ?? e)
    // Said only to someone who is waiting for it; otherwise the next look tries again.
    if (wanted && !ready) {
      failed = true
      wanted = false
      percent = 0
      tell()
    }
  })
  // Asked for while a task was working: it goes in the moment nothing is running.
  setInterval(() => wanted && ready && void install(getWindow, false), 2_000).unref?.()

  const check = () => void checkForUpdates(false)
  setTimeout(check, 5_000)
  setInterval(check, 10 * 60 * 1000).unref?.()
  setInterval(() => installIfAway(getWindow), 30_000).unref?.()
  // Coming back to the app is a good moment to look: most people never quit it.
  app.on('browser-window-focus', () => {
    if (!ready && Date.now() - lastCheck > 3 * 60 * 1000) check()
  })
}

/** From the tray menu: tells the user the result either way. */
export async function checkForUpdates(manual: boolean) {
  if (!app.isPackaged) {
    if (manual) new Notification({ title: 'AGI-S', body: 'Updates work in the installed app, not the portable copy.' }).show()
    return
  }
  if (checking) return
  checking = true
  lastCheck = Date.now()
  try {
    const r = await autoUpdater.checkForUpdates()
    const newer = r?.updateInfo?.version && r.updateInfo.version !== app.getVersion()
    if (manual) new Notification({ title: 'AGI-S', body: newer ? `Updating to AGI-S ${r!.updateInfo.version}. It is put in when you close AGI-S or press Update.` : 'You have the latest version.' }).show()
  } catch (e) {
    if (manual) new Notification({ title: 'AGI-S', body: `Could not check for updates: ${(e as Error).message}` }).show()
  } finally {
    checking = false
  }
}
