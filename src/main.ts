import { hasOldThings, homeAddress, noteMoved } from './address'
import { takeAlong } from './move'
import os from 'node:os'
import path from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron'
import { cancelExternalSignIn, signInExternal } from './auth'
import { configureStartupOnce, launchedAtLogin, setStartsWithWindows, startsWithWindows, startupManagedByWindows } from './startup'
import { backInTray, checkForUpdates, initAutoUpdate, installNow, takeUpdate, updateReady, updateState, usedNow } from './updates'
import { closeBrowser, insideMode, panelAction } from './browser'
import { isScreenTool, overlayAfter, overlayBefore } from './overlay'
import { addGrant, getFullAccess, loadGrants, removeGrant, runDeviceCall, setFullAccess, stopAllJobs, releaseInput } from './device'

/**
 * AGI-S desktop.
 *
 * The same React app as the website, in a native window, plus the device
 * bridge that lets the agent work on this computer. Built on Electron, the
 * same foundation as Claude's desktop app: one codebase for Windows, macOS and
 * Linux, and every web improvement reaches the desktop the moment it deploys.
 *
 *  - Ctrl+Alt+Space  show or hide AGI-S from anywhere
 *  - Ctrl+Alt+Esc    stop the running agent task immediately
 */

const APP_URL = homeAddress()
const APP_ORIGIN = new URL(APP_URL).origin

/** Sign-in pop-ups (Firebase / Google) are the only other pages allowed in-app. */
const AUTH_HOSTS = [/\.firebaseapp\.com$/, /^accounts\.google\.com$/, /\.googleapis\.com$/, /^www\.facebook\.com$/]

let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json')
type WinState = { width: number; height: number; x?: number; y?: number; maximized?: boolean }

async function readState(): Promise<WinState> {
  try {
    return JSON.parse(await readFile(STATE_FILE(), 'utf8'))
  } catch {
    return { width: 1280, height: 840 }
  }
}

/** Height of the window's own top strip, where the window buttons sit (Windows and Linux). */
const TITLEBAR = 34

function iconPath() {
  return path.join(__dirname, '..', 'assets', 'icon.png')
}

/** Only the AGI-S page itself may use the device bridge. */
function fromApp(event: IpcMainInvokeEvent): boolean {
  try {
    return new URL(event.senderFrame?.url ?? '').origin === APP_ORIGIN
  } catch {
    return false
  }
}

async function createWindow() {
  const state = await readState()
  // Solid window. The see-through Acrylic material let the desktop and other
  // windows show faintly behind the app, which read as a smudge. The page's own
  // silver backdrop gives the glass look without it. (AGIS_SEE_THROUGH=1 brings
  // the old behaviour back on Windows 11.)
  const glass = process.env.AGIS_SEE_THROUGH === '1' && process.platform === 'win32' && Number(os.release().split('.')[2] ?? 0) >= 22000
  win = new BrowserWindow({
    ...state,
    minWidth: 720,
    minHeight: 520,
    show: false,
    backgroundColor: glass ? '#00000000' : '#16181d',
    ...(glass ? { backgroundMaterial: 'acrylic' as const } : {}),
    title: 'AGI-S',
    icon: iconPath(),
    autoHideMenuBar: true,
    // No system title bar with an old icon in it: the window's own top strip is the app's, and the
    // window buttons sit over its right end (Windows and Linux), as in Claude's desktop app.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin' ? {} : { titleBarOverlay: { color: glass ? '#1d1f24' : '#141415', symbolColor: '#b4b4ba', height: TITLEBAR } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
      // Hidden in the tray, the page still holds the PC link for tasks started on the website or a phone.
      backgroundThrottling: false,
    },
  })
  // Maximizing a hidden window shows it, so a sign-in start in the tray waits until it is opened.
  const quiet = backInTray()
  const startHidden = launchedAtLogin() || quiet
  if (state.maximized && !startHidden) win.maximize()
  else if (state.maximized) win.once('show', () => win?.maximize())
  // Tell the page the window is glass, so its CSS turns translucent (see frontend index.css).
  // A desktop app does not zoom like a web page: Ctrl +/-/0 and Ctrl+wheel were scaling the whole UI.
  // Pinch and keyboard zoom are both locked at 100%, and the zoom keys are swallowed before Chromium sees them.
  win.webContents.on('did-finish-load', () => {
    win?.webContents.setZoomFactor(1)
    void win?.webContents.setVisualZoomLevelLimits(1, 1)
  })
  // No application menu: its accelerators (Ctrl+R, Ctrl+Shift+R, Alt to show
  // the bar) fired before the page saw the keys, so AGI-S's own shortcuts
  // reloaded the window instead. Copy, paste and undo still work without it.
  win.removeMenu()
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta)) return
    if (['+', '=', '-', '_', '0', 'Add', 'Subtract', 'numadd', 'numsub', 'num0'].includes(input.key) || ['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0'].includes(input.code)) {
      event.preventDefault()
    }
  })
  win.webContents.on('zoom-changed', () => win?.webContents.setZoomFactor(1))

  win.webContents.on('dom-ready', () => {
    void win?.webContents.executeJavaScript(
      `document.documentElement.classList.add('agis-desktop'${glass ? ", 'agis-glass'" : ''}${process.platform === 'darwin' ? '' : ", 'agis-overlay'"}); document.documentElement.style.setProperty('--titlebar', '${process.platform === 'darwin' ? 0 : TITLEBAR}px')`,
    )
  })
  // Started by Windows at sign-in: wait in the tray; everything else opens the window.
  win.once('ready-to-show', () => {
    if (!startHidden) win?.show()
  })

  // Links to other sites open in the real browser; sign-in pop-ups stay in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url)
      if (u.origin === APP_ORIGIN || AUTH_HOSTS.some((h) => h.test(u.hostname))) return { action: 'allow' }
      if (u.protocol === 'https:' || u.protocol === 'http:') void shell.openExternal(url)
    } catch {
      /* ignore malformed */
    }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    try {
      const u = new URL(url)
      if (u.origin === APP_ORIGIN || AUTH_HOSTS.some((h) => h.test(u.hostname))) return
    } catch {
      /* fallthrough */
    }
    e.preventDefault()
    void shell.openExternal(url)
  })
  // The app never needs camera, location or notifications from the OS by default; microphone is for voice mode.
  win.webContents.session.setPermissionRequestHandler((wc, permission, cb) => {
    cb(new URL(wc.getURL()).origin === APP_ORIGIN && ['media', 'clipboard-sanitized-write', 'fullscreen'].includes(permission))
  })

  const save = () => {
    if (!win) return
    const b = win.getNormalBounds()
    void writeFile(STATE_FILE(), JSON.stringify({ ...b, maximized: win.isMaximized() })).catch(() => {})
  }
  win.on('resize', save)
  win.on('move', save)
  win.on('close', (e) => {
    // Closing hides to the tray, like Claude's desktop app; Quit is in the tray menu.
    if (!quitting) {
      e.preventDefault()
      win?.hide()
      void toldAboutTray()
    }
  })

  // Any later failed load (a reload while the server updates, a lost connection) gets the same retrying page.
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (isMain && code !== -3 && url.startsWith(APP_ORIGIN)) void win?.loadURL(OFFLINE_PAGE)
  })
  await win.loadURL(APP_URL).catch(async () => {
    await win?.loadURL(OFFLINE_PAGE)
  })
}

/** The first time the window is closed, say once that AGI-S is still running, and where. */
const TRAY_NOTE = () => path.join(app.getPath('userData'), 'tray-note-shown')
async function toldAboutTray() {
  try {
    await readFile(TRAY_NOTE(), 'utf8')
    return
  } catch {
    /* not shown yet */
  }
  if (process.platform === 'win32' && tray) {
    tray.displayBalloon({
      iconType: 'info',
      title: 'AGI-S is still running',
      content: 'It stays in the tray so tasks from the website or your phone can use this PC. Click the icon to open it, or right-click to quit.',
    })
  } else {
    const { Notification } = await import('electron')
    if (Notification.isSupported()) new Notification({ title: 'AGI-S is still running', body: 'It stays in the menu bar so tasks can use this computer. Quit from its menu.' }).show()
  }
  await writeFile(TRAY_NOTE(), '1').catch(() => {})
}

const OFFLINE_PAGE =
      'data:text/html,' +
        encodeURIComponent(
          `<body style="background:#07080c;color:#cfd3dc;font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0">
           <div style="text-align:center"><h2 style="font-weight:600">Connecting to AGI-S…</h2>
           <p>The server may be updating, or you may be offline. This page tries again by itself; you stay signed in.</p></div>
           <script>setTimeout(function(){location.href=${JSON.stringify(APP_URL)}},5000)</script></body>`,
        )

function toggleWindow() {
  if (!win) return
  if (win.isVisible() && win.isFocused()) win.hide()
  else {
    win.show()
    win.focus()
  }
}

async function buildTray() {
  if (!tray) {
    const img = nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 })
    tray = new Tray(img)
    tray.setToolTip('AGI-S')
    tray.on('click', toggleWindow)
  }
  const full = await getFullAccess()
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open AGI-S', click: toggleWindow },
      { label: 'Stop running task', click: () => (win?.webContents.send('agent:stop'), void releaseInput()) },
      { label: 'Full PC access', type: 'checkbox', checked: full, click: () => void changeFullAccess(!full) },
      { label: 'Add folder for the agent…', enabled: !full, click: () => void grantFolder() },
      {
        label: process.platform === 'darwin' ? 'Open at login' : 'Open when Windows starts',
        type: 'checkbox',
        checked: startsWithWindows(),
        enabled: app.isPackaged && !startupManagedByWindows,
        click: (item) => {
          void setStartsWithWindows(item.checked).then(() => buildTray())
        },
      },
      ...(startupManagedByWindows ? [{ label: 'Change startup in Windows Settings…', click: () => void shell.openExternal('ms-settings:startupapps') }] : []),
      { label: 'Check for updates', click: () => void checkForUpdates(true) },
      { type: 'separator' },
      { label: 'Quit AGI-S', click: () => ((quitting = true), app.quit()) },
    ]),
  )
}

/**
 * Full PC access: the agent may use any file, folder and command on this
 * computer. Turning it on always goes through this native dialog, so the page
 * can ask for it but only the person at the keyboard can grant it.
 */
async function changeFullAccess(on: boolean): Promise<boolean> {
  if (on && !(await getFullAccess())) {
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'Give AGI-S full access to this PC?',
      message: 'Give AGI-S full access to this PC?',
      detail:
        'The agent will be able to read, change and delete files anywhere, run any command, install software and operate your apps. ' +
        'Combined with Auto mode it works without asking.\n\nIt still never types passwords or card numbers. Press Ctrl+Alt+Esc to stop it at any moment. You can turn this off from the tray at any time.',
      buttons: ['Give full access', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response !== 0) return false
  }
  const v = await setFullAccess(on)
  await buildTray()
  win?.webContents.send('device:access', v)
  return v
}

async function grantFolder(): Promise<string[]> {
  const opts: Electron.OpenDialogOptions = {
    title: 'Give AGI-S access to a folder',
    message: 'The agent can read, write and run commands only inside folders you add here.',
    properties: ['openDirectory', 'createDirectory'],
  }
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (r.canceled || !r.filePaths[0]) return loadGrants()
  return addGrant(r.filePaths[0])
}

/**
 * While the agent works on the screen, the AGI-S window steps aside
 * (minimised), so the app being used is in front and a near-miss click can
 * never land on AGI-S itself. It comes back once the screen has been quiet
 * for two minutes (the model can think for a while between
 * actions); the next screen action steps it aside again.
 */
let aside = false
let asideTimer: NodeJS.Timeout | undefined
const BACK_AFTER_MS = 120_000

function stepAside(): void {
  clearTimeout(asideTimer)
  if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) {
    win.minimize()
    aside = true
  }
}

function comeBackLater(): void {
  clearTimeout(asideTimer)
  if (!aside) return
  asideTimer = setTimeout(() => {
    if (!aside || !win || win.isDestroyed()) return
    aside = false
    // Back where it was, without taking the keyboard from whatever the person is doing.
    if (win.isMinimized()) win.showInactive()
  }, BACK_AFTER_MS)
}

function registerIpc() {
  ipcMain.handle('device:run', async (event, name: unknown, args: unknown) => {
    if (!fromApp(event)) return { ok: false, output: 'Refused: caller is not the AGI-S app.' }
    if (typeof name !== 'string' || !/^(device|browser)_/.test(name)) return { ok: false, output: 'Unknown call.' }
    usedNow()
    tray?.setToolTip('AGI-S — working on your computer')
    const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
    // On-screen actions show the silver outline and the AGI-S cursor while they happen.
    // The browser in its own window is on the desktop too, so it gets the outline (no cursor: its coordinates are the page's).
    const onScreen = isScreenTool(name) || (name.startsWith('browser_') && !insideMode())
    if (isScreenTool(name)) stepAside()
    else clearTimeout(asideTimer)
    if (onScreen) await overlayBefore(name, isScreenTool(name) ? a : {})
    try {
      return await runDeviceCall(name, a)
    } finally {
      usedNow()
      if (onScreen) overlayAfter()
      comeBackLater()
      tray?.setToolTip('AGI-S')
    }
  })
  // The browser inside AGI-S: frames go to the app's window, actions come from its panel.
  ipcMain.handle('browser:panel', async (event, action: unknown, args: unknown) => {
    if (!fromApp(event)) return { ok: false, error: 'Refused.' }
    const sender = event.sender
    return panelAction(String(action), args && typeof args === 'object' ? (args as Record<string, unknown>) : {}, (frame) => {
      if (!sender.isDestroyed()) sender.send('browser:frame', frame)
    })
  })

  ipcMain.handle('auth:external', async (event, provider: unknown) => {
    if (!fromApp(event)) throw new Error('Refused.')
    if (provider !== 'google.com' && provider !== 'facebook.com' && provider !== 'github.com') throw new Error('Unknown sign-in provider.')
    const session = await signInExternal(APP_URL, provider)
    win?.show()
    win?.focus()
    return session
  })
  ipcMain.handle('auth:cancel', (event) => (fromApp(event) ? cancelExternalSignIn() : undefined))
  // A new version waiting to be put in, and the button that does it (updates.ts).
  ipcMain.handle('update:state', (event) => (fromApp(event) ? updateReady() : null))
  ipcMain.handle('update:now', (event) => (fromApp(event) ? updateState() : null))
  ipcMain.handle('update:take', (event) => (fromApp(event) ? takeUpdate(() => win) : null))
  ipcMain.handle('startup:get', (event) => (fromApp(event) ? { on: startsWithWindows(), byWindows: startupManagedByWindows } : null))
  ipcMain.handle('startup:set', async (event, on: unknown) => {
    if (!fromApp(event)) return null
    if (startupManagedByWindows) void shell.openExternal('ms-settings:startupapps')
    else await setStartsWithWindows(on === true)
    return { on: startsWithWindows(), byWindows: startupManagedByWindows }
  })
  ipcMain.handle('update:install', (event) => (fromApp(event) ? installNow(() => win) : false))
  // The computer's name, so a task started elsewhere can say which PC it is working on.
  ipcMain.handle('device:info', (event) => (fromApp(event) ? { hostname: os.hostname().slice(0, 60) } : {}))
  ipcMain.handle('device:folders', (event) => (fromApp(event) ? loadGrants() : []))
  ipcMain.handle('device:access', (event) => (fromApp(event) ? getFullAccess() : false))
  ipcMain.handle('device:setFullAccess', (event, on: unknown) => (fromApp(event) ? changeFullAccess(on === true) : false))
  ipcMain.handle('device:grant', (event) => (fromApp(event) ? grantFolder() : []))
  ipcMain.handle('device:revoke', (event, folder: unknown) => (fromApp(event) && typeof folder === 'string' ? removeGrant(folder) : []))

    // Theme handling
    ipcMain.handle('theme:setNative', (event, theme: 'light' | 'dark' | 'system') => {
      if (!fromApp(event)) return
      if (theme === 'system') {
        nativeTheme.themeSource = 'system'
      } else {
        nativeTheme.themeSource = theme
      }
      // Notify the renderer of the effective theme
      const effectiveTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
      win?.webContents.send('theme:changed', effectiveTheme)
    })
}


  // Listen for system theme changes and notify the renderer
  nativeTheme.on('updated', () => {
    const effectiveTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    win?.webContents.send('theme:changed', effectiveTheme)
  })

// Draw pages on the graphics card: rasterising on the GPU and handing frames over without
// copies keeps scrolling and page changes smooth on ordinary laptops. Chromium still
// falls back to the processor on cards it knows to be broken.
app.commandLine.appendSwitch('enable-gpu-rasterization')
app.commandLine.appendSwitch('enable-zero-copy')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    // Windows starting AGI-S a second time at sign-in is no reason to open its window.
    if (argv.includes('--hidden')) return
    win?.show()
    win?.focus()
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.brightminds.agis')
    // Dark title bar and dark native controls, matching the app.
    nativeTheme.themeSource = 'dark'
    registerIpc()
    await configureStartupOnce()
    // Once: installations from before the move bring their sign-in, drafts and settings to the new address.
    const userData = app.getPath('userData')
    if (hasOldThings(userData) && (await takeAlong())) noteMoved(userData)
    await createWindow()
    await buildTray()
    initAutoUpdate(() => win)
    globalShortcut.register('Control+Alt+Space', toggleWindow)
    globalShortcut.register('Control+Alt+Escape', () => (win?.webContents.send('agent:stop'), void releaseInput()))
    app.on('activate', () => win?.show())
  })

  // AGI-S stays in the tray without a window; only Quit ends it.
  app.on('window-all-closed', () => {})
  app.on('before-quit', () => (quitting = true))
  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    stopAllJobs()
    void closeBrowser()
  })
}
