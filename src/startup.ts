import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { app } from 'electron'

/**
 * Starting with Windows, the way Wispr Flow and Claude do it.
 *
 * On the first run of an installed build, AGI-S adds itself to the apps that
 * start when the person signs in to Windows, and opens quietly in the tray
 * there, so the PC link is ready for tasks sent from the website or a phone.
 * The person can switch it off from the tray menu (or Windows Settings,
 * Apps, Startup), and that choice is kept.
 *
 * The Microsoft Store build registers a startup task in its package manifest
 * (appx.addAutoLaunchExtension); Windows manages that one, so the switch there
 * points to Windows Settings instead.
 */

const HIDDEN_ARG = '--hidden'
const SEEN = () => path.join(app.getPath('userData'), 'startup-configured')
const store = Boolean(process.windowsStore)

/** Only real installs register: a development run must not add electron.exe to startup. */
const can = () => app.isPackaged && process.platform !== 'linux' && !store

export function startsWithWindows(): boolean {
  if (store) return true
  if (!can()) return false
  return app.getLoginItemSettings({ args: [HIDDEN_ARG] }).openAtLogin
}

export function setStartsWithWindows(on: boolean): void {
  if (!can()) return
  app.setLoginItemSettings({ openAtLogin: on, args: [HIDDEN_ARG] })
}

/** First run of an installed build: on by default. Later runs leave the person's choice alone. */
export async function configureStartupOnce(): Promise<void> {
  if (!can() || existsSync(SEEN())) return
  setStartsWithWindows(true)
  await writeFile(SEEN(), new Date().toISOString()).catch(() => {})
}

/** Opened by Windows at sign-in: stay in the tray instead of popping a window. */
export function launchedAtLogin(): boolean {
  if (process.argv.includes(HIDDEN_ARG)) return true
  if (process.platform === 'darwin') return app.getLoginItemSettings().wasOpenedAtLogin
  // A Store startup task passes no arguments; a launch within three minutes of boot is that.
  return store && os.uptime() < 180
}

export const startupManagedByWindows = store
