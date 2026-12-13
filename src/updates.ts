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
 * back into focus. A new version downloads quietly and, as soon as nothing is
 * in flight (no task running, no answer being written, no dictation), installs
 * silently and restarts on its own: no dialog, no "Later". If work is running,
 * it waits for it to finish and then restarts.
 *
 * Installed copies only: the portable zip and Store installs are updated by
 * other means. On a Mac, installing an update needs a signed app (see SIGNING.md).
 */

let checking = false
let lastCheck = 0
let ready: string | null = null
let installing = false

/** Asks the page whether anything is in flight that a restart would interrupt. */
async function busy(win: BrowserWindow | null): Promise<boolean> {
  if (!win || win.isDestroyed()) return false
  try {
    return Boolean(await win.webContents.executeJavaScript('typeof window.__agisBusy === "function" ? window.__agisBusy() : false', true))
  } catch {
    return false
  }
}

async function installWhenIdle(getWindow: () => BrowserWindow | null) {
  if (!ready || installing) return
  if (await busy(getWindow())) {
    setTimeout(() => void installWhenIdle(getWindow), 20_000)
    return
  }
  installing = true
  // Silent install, then start again: the person sees AGI-S close and reopen on the new version.
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
}

export function initAutoUpdate(getWindow: () => BrowserWindow | null) {
  if (!app.isPackaged) return
  // Store installs are updated by the Microsoft Store itself.
  if (process.windowsStore) return
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('download-progress', (p) => getWindow()?.setProgressBar(Math.max(0.02, Math.min(1, p.percent / 100))))
  autoUpdater.on('update-downloaded', (info) => {
    getWindow()?.setProgressBar(-1)
    ready = info.version
    void installWhenIdle(getWindow)
  })
  autoUpdater.on('error', (e) => {
    console.warn('[update]', e?.message ?? e)
    getWindow()?.setProgressBar(-1)
  })

  const check = () => void checkForUpdates(false)
  setTimeout(check, 5_000)
  setInterval(check, 10 * 60 * 1000).unref?.()
  // Coming back to the app is a good moment to look: most people never quit it.
  app.on('browser-window-focus', () => {
    if (ready) void installWhenIdle(getWindow)
    else if (Date.now() - lastCheck > 3 * 60 * 1000) check()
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
    if (manual) new Notification({ title: 'AGI-S', body: newer ? `Updating to AGI-S ${r!.updateInfo.version}. It restarts by itself when ready.` : 'You have the latest version.' }).show()
  } catch (e) {
    if (manual) new Notification({ title: 'AGI-S', body: `Could not check for updates: ${(e as Error).message}` }).show()
  } finally {
    checking = false
  }
}
