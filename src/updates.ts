import { app, BrowserWindow, dialog, Notification } from 'electron'
import { autoUpdater } from 'electron-updater'

/**
 * Auto-update from GitHub Releases (smitxdhruv-AI/agi-s-desktop).
 *
 * Every push to that repo builds a new installer with a higher version and
 * publishes it with a `latest.yml`. The installed app checks at start and every
 * four hours, downloads in the background, and offers a restart. If the user
 * says Later, the update installs on the next quit. The portable zip does not
 * auto-update (Windows installers only).
 */

let checking = false
let lastCheck = 0

export function initAutoUpdate(getWindow: () => BrowserWindow | null) {
  if (!app.isPackaged) return
  // Store installs are updated by the Microsoft Store itself.
  if (process.windowsStore) return
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true

  autoUpdater.on('update-downloaded', async (info) => {
    const win = getWindow()
    const opts = {
      type: 'info' as const,
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'AGI-S update ready',
      message: `AGI-S ${info.version} is ready.`,
      detail: 'Restart to finish updating. If you choose Later, it installs the next time AGI-S quits.',
    }
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (response === 0) setImmediate(() => autoUpdater.quitAndInstall())
  })
  autoUpdater.on('error', (e) => {
    console.warn('[update]', e?.message ?? e)
    getWindow()?.setProgressBar(-1)
  })
  // Updating used to be invisible: a 120 MB download with no sign of it, and an
  // install that waited for a quit that never came (closing only hides to the
  // tray). Now the person is told it started, sees progress on the taskbar,
  // and is asked to restart the moment it is ready.
  autoUpdater.on('update-available', (info) => {
    new Notification({ title: 'AGI-S update', body: `Version ${info.version} is downloading. You will be asked to restart when it is ready.` }).show()
  })
  autoUpdater.on('download-progress', (p) => getWindow()?.setProgressBar(Math.max(0.02, Math.min(1, p.percent / 100))))
  autoUpdater.on('update-downloaded', () => getWindow()?.setProgressBar(-1))

  const check = () => void checkForUpdates(false)
  setTimeout(check, 5_000)
  setInterval(check, 30 * 60 * 1000).unref?.()
  // Coming back to the app is a good moment to look: most people never quit it.
  app.on('browser-window-focus', () => {
    if (Date.now() - lastCheck > 10 * 60 * 1000) check()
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
    if (manual) new Notification({ title: 'AGI-S', body: newer ? `Downloading AGI-S ${r!.updateInfo.version}…` : 'You have the latest version.' }).show()
  } catch (e) {
    if (manual) new Notification({ title: 'AGI-S', body: `Could not check for updates: ${(e as Error).message}` }).show()
  } finally {
    checking = false
  }
}
