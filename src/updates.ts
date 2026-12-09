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
  autoUpdater.on('error', (e) => console.warn('[update]', e?.message ?? e))

  const check = () => void checkForUpdates(false)
  setTimeout(check, 15_000)
  setInterval(check, 4 * 60 * 60 * 1000).unref?.()
}

/** From the tray menu: tells the user the result either way. */
export async function checkForUpdates(manual: boolean) {
  if (!app.isPackaged) {
    if (manual) new Notification({ title: 'AGI-S', body: 'Updates work in the installed app, not the portable copy.' }).show()
    return
  }
  if (checking) return
  checking = true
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
