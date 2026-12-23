import { BrowserWindow, net, protocol, session } from 'electron'
import { NEW_ADDRESS, OLD_ADDRESS } from './address'

const PAGE = '/agis-moving'
const hostOf = (address: string) => new URL(address).host

/**
 * Takes what the page kept on this computer from the old address to the new one.
 *
 * A page can only read what its own address kept. So for a moment this app answers for both addresses itself, with an
 * empty page: nothing is asked of either server, and it works with the old one gone. What the new address already has
 * is newer and stays as it is. The values go from one page to the other in memory; they are not written or logged.
 */
export async function takeAlong(limitMs = 10_000): Promise<boolean> {
  const empty = () => new Response('<!doctype html><title>AGI-S</title>', { headers: { 'content-type': 'text/html' } })
  protocol.handle('https', (req) => {
    const u = new URL(req.url)
    if (u.pathname === PAGE && (u.host === hostOf(OLD_ADDRESS) || u.host === hostOf(NEW_ADDRESS))) return empty()
    return net.fetch(req, { bypassCustomProtocolHandlers: true })
  })
  const hidden = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work = (async () => {
      await hidden.loadURL(OLD_ADDRESS + PAGE)
      const kept = (await hidden.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage))', true)) as string
      await hidden.loadURL(NEW_ADDRESS + PAGE)
      const left = (await hidden.webContents.executeJavaScript(
        `(() => { let left = 0; for (const [k, v] of ${JSON.stringify(JSON.parse(kept)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}) { if (localStorage.getItem(k) !== null) continue; try { localStorage.setItem(k, v) } catch { left++ } } return left })()`,
        true,
      )) as number
      session.defaultSession.flushStorageData()
      return left === 0
    })()
    return await Promise.race([work, new Promise<boolean>((done) => (timer = setTimeout(() => done(false), limitMs)))])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    hidden.destroy()
    protocol.unhandle('https')
  }
}
