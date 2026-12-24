import { contextBridge, ipcRenderer } from 'electron'

/**
 * The only door between the AGI-S page and this computer.
 *
 * The page gets four functions, never Node or ipcRenderer itself. The main
 * process also checks which page is calling before it runs anything.
 */
contextBridge.exposeInMainWorld('agisDesktop', {
  version: '0.2.0',
  platform: process.platform,
  // Installed memory, so the app can run lighter on an 8 GB laptop (the browser's own figure stops at 8).
  totalMemoryGB: (() => {
    try {
      return Math.round(process.getSystemMemoryInfo().total / 1048576)
    } catch {
      return 0
    }
  })(),
  isDesktop: true,
  run: (name: string, args: Record<string, unknown>) => ipcRenderer.invoke('device:run', name, args),
  folders: () => ipcRenderer.invoke('device:folders'),
  info: () => ipcRenderer.invoke('device:info'),
  grantFolder: () => ipcRenderer.invoke('device:grant'),
  revokeFolder: (folder: string) => ipcRenderer.invoke('device:revoke', folder),
  /** Whether the agent may use the whole PC. Turning it on shows a native confirmation. */
  fullAccess: () => ipcRenderer.invoke('device:access'),
  setFullAccess: (on: boolean) => ipcRenderer.invoke('device:setFullAccess', on),
  onAccess: (cb: (on: boolean) => void) => {
    const handler = (_e: unknown, on: boolean) => cb(on)
    ipcRenderer.on('device:access', handler)
    return () => ipcRenderer.removeListener('device:access', handler)
  },
  /** Google/Facebook sign-in through the real browser; resolves with the session. */
  signInExternal: (provider: 'google.com' | 'facebook.com' | 'github.com') => ipcRenderer.invoke('auth:external', provider),
  /** What this build can sign in with; the web app hides the rest. */
  authProviders: ['google.com', 'facebook.com', 'github.com'],
  cancelSignIn: () => ipcRenderer.invoke('auth:cancel'),
  onStop: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on('agent:stop', handler)
    return () => ipcRenderer.removeListener('agent:stop', handler)
  },
  /** Opening with Windows, quietly in the tray: on from the first start, and the person's to switch. */
  startup: {
    get: () => ipcRenderer.invoke('startup:get') as Promise<{ on: boolean; byWindows: boolean } | null>,
    set: (on: boolean) => ipcRenderer.invoke('startup:set', on) as Promise<{ on: boolean; byWindows: boolean } | null>,
  },
  /** A newer version of the app itself: found, being fetched, or ready to go in. */
  update: {
    now: () => ipcRenderer.invoke('update:now') as Promise<unknown>,
    take: () => ipcRenderer.invoke('update:take') as Promise<unknown>,
    onState: (cb: (state: unknown) => void) => {
      const handler = (_e: unknown, state: unknown) => cb(state)
      ipcRenderer.on('update:state', handler)
      return () => ipcRenderer.removeListener('update:state', handler)
    },
    ready: () => ipcRenderer.invoke('update:state') as Promise<string | null>,
    install: () => ipcRenderer.invoke('update:install') as Promise<boolean>,
    onReady: (cb: (version: string) => void) => {
      const handler = (_e: unknown, version: string) => cb(version)
      ipcRenderer.on('update:ready', handler)
      return () => ipcRenderer.removeListener('update:ready', handler)
    },
  },
  /** The browser inside AGI-S: the page the agent works on, streamed to the side panel. */
  browser: {
    panel: (action: string, args?: Record<string, unknown>) => ipcRenderer.invoke('browser:panel', action, args ?? {}),
    onFrame: (cb: (frame: { data: string; width: number; height: number; url: string; title: string; closed?: boolean }) => void) => {
      const handler = (_e: unknown, f: { data: string; width: number; height: number; url: string; title: string }) => cb(f)
      ipcRenderer.on('browser:frame', handler)
      return () => ipcRenderer.removeListener('browser:frame', handler)
    },
  },
  /** Set the native window theme (title bar, etc.) to 'light', 'dark', or 'system'. */
  setNativeTheme: (theme: 'light' | 'dark' | 'system') => ipcRenderer.invoke('theme:setNative', theme),
  /** Listen for native theme changes (e.g., system preference changed). */
  onNativeThemeChange: (cb: (theme: 'light' | 'dark') => void) => {
    const handler = (_e: unknown, theme: 'light' | 'dark') => cb(theme)
    ipcRenderer.on('theme:changed', handler)
    return () => ipcRenderer.removeListener('theme:changed', handler)
  },
})

// Lets the app's CSS use the window's glass material instead of an opaque background.
window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('agis-desktop')
})

// Also expose a minimal electronAPI for theme sync
contextBridge.exposeInMainWorld('electronAPI', {
  isDesktop: true,
  setNativeTheme: (theme: 'light' | 'dark' | 'system') => ipcRenderer.invoke('theme:setNative', theme),
  onNativeThemeChange: (cb: (theme: 'light' | 'dark') => void) => {
    const handler = (_e: unknown, theme: 'light' | 'dark') => cb(theme)
    ipcRenderer.on('theme:changed', handler)
    return () => ipcRenderer.removeListener('theme:changed', handler)
  },
})
