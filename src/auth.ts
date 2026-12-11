import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { shell } from 'electron'
import { LOGO_DATA_URL } from './logo'

/**
 * Google and Facebook sign-in for the desktop app.
 *
 * Google refuses OAuth inside embedded browsers such as Electron ("This
 * browser or app may not be secure"), so — like other desktop apps — sign-in
 * happens in the user's real browser and the session is handed back over a
 * one-time loopback address:
 *
 *   1. Listen on 127.0.0.1 at a random port, with a random 256-bit state.
 *   2. Open  <app>/?desktop_auth=1&provider=…&port=…&state=…  in the browser.
 *   3. The web app signs in there (normal Firebase pop-up), then POSTs the
 *      session to http://127.0.0.1:<port>/callback with the same state.
 *   4. The state is compared in constant time, the session is checked for
 *      shape, the listener closes, and the session goes to the app window.
 *
 * Only the loopback interface listens, only one response is accepted, and the
 * whole thing expires after five minutes.
 */

export type Session = {
  uid: string
  email: string | null
  displayName: string | null
  photoUrl: string | null
  idToken: string
  refreshToken: string
  expiresAt: number
  provider: string
}

const TIMEOUT = 5 * 60_000

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#05060b;color:#d5daee;font:15px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}
.c{text-align:center;max-width:26rem;padding:2rem}h1{font-weight:600;font-size:1.25rem;color:#f2f4ff;margin:0 0 .5rem}p{color:#949cb8;margin:0}
.logo{width:56px;height:56px;border-radius:14px;margin:0 auto 1.25rem;display:block;box-shadow:0 10px 40px #e048d040}</style>
<div class="c"><img class="logo" src="${LOGO_DATA_URL}" alt="AGI-S"><h1>${title}</h1><p>${body}</p></div>`

function validSession(x: unknown): x is Session {
  if (!x || typeof x !== 'object') return false
  const s = x as Record<string, unknown>
  return (
    typeof s.uid === 'string' && s.uid.length > 0 && s.uid.length < 200 &&
    typeof s.idToken === 'string' && s.idToken.split('.').length === 3 &&
    typeof s.refreshToken === 'string' && s.refreshToken.length > 10 &&
    typeof s.expiresAt === 'number' &&
    (s.provider === 'google.com' || s.provider === 'facebook.com')
  )
}

let active: { server: Server; cancel: () => void } | null = null

export function signInExternal(appUrl: string, provider: 'google.com' | 'facebook.com'): Promise<Session> {
  active?.cancel()
  const state = randomBytes(32).toString('hex')

  return new Promise<Session>((resolve, reject) => {
    let settled = false
    const finish = (err: Error | null, session?: Session) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      setTimeout(() => server.close(), 500)
      active = null
      if (err) reject(err)
      else resolve(session!)
    }

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/callback' || req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      let body = ''
      req.on('data', (c) => {
        body += c
        if (body.length > 64_000) req.destroy()
      })
      req.on('end', () => {
        const form = new URLSearchParams(body)
        const given = Buffer.from(form.get('state') ?? '')
        const want = Buffer.from(state)
        const stateOk = given.length === want.length && timingSafeEqual(given, want)
        let session: unknown = null
        try {
          session = JSON.parse(form.get('session') ?? 'null')
        } catch {
          /* invalid */
        }
        if (!stateOk || !validSession(session)) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in did not complete', 'Go back to AGI-S and try again.'))
          if (stateOk) finish(new Error('The browser sent an incomplete sign-in. Try again.'))
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page("You're signed in", 'You can close this tab and return to the AGI-S app.'))
        finish(null, session)
      })
    })

    const timer = setTimeout(() => finish(new Error('Sign-in timed out. Try again.')), TIMEOUT)
    active = { server, cancel: () => finish(new Error('Sign-in was cancelled.')) }

    server.on('error', (e) => finish(e))
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      const target = new URL(appUrl)
      target.searchParams.set('desktop_auth', '1')
      target.searchParams.set('provider', provider)
      target.searchParams.set('port', String(port))
      target.searchParams.set('state', state)
      void shell.openExternal(target.toString())
    })
  })
}

export function cancelExternalSignIn() {
  active?.cancel()
}
