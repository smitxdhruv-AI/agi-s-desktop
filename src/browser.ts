import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import puppeteer, { type Browser, type CDPSession, type ElementHandle, type KeyInput, type Page } from 'puppeteer-core'
import { describeFacts, PAGE_CHECK, type PageFacts } from './pagecheck'
import { isLocalPage, testControls } from './interact'

/**
 * The AGI-S browser: a real Chrome or Edge window the agent drives with
 * Puppeteer (the Chrome DevTools Protocol), the same way Claude in Chrome and
 * Playwright-based agents work.
 *
 *  - It uses the browser already on the PC (Edge ships with every Windows 10/11),
 *    so nothing large is downloaded.
 *  - It has its own profile in AGI-S's data folder: the user signs in to a site
 *    once and the agent stays signed in for later tasks, without ever seeing or
 *    touching the user's everyday browser profile.
 *  - It is visible, so the user can watch, take over, or sign in themselves.
 *  - Pages are read as text plus numbered interactive elements (a snapshot),
 *    which is far more reliable for a language model than guessing pixels.
 *  - Password, card and one-time-code fields are refused: the user types those.
 */

export type Reply = { ok: boolean; output: string; image?: string }

let browser: Browser | null = null
/**
 * Several chats can use the browser at the same time: each works on a page of its own, in the same browser with the
 * same sign-ins. What the panel shows is the page used last.
 */
const working = new AsyncLocalStorage<string>()
const pageOf = new Map<string, Page>()
let lastTask = ''
const mine = () => working.getStore() ?? lastTask
const now = (): Page | null => {
  const p = pageOf.get(mine())
  return p && !p.isClosed() ? p : null
}
const setNow = (p: Page | null) => {
  if (p) pageOf.set(mine(), p)
  else pageOf.delete(mine())
}
/** Runs a browser step for one chat's task. */
export const forTask = <T>(task: string, run: () => Promise<T>): Promise<T> => {
  lastTask = task
  return working.run(task, run)
}

const isWin = process.platform === 'win32'

function findBrowser(): string | null {
  const env = (k: string) => process.env[k] ?? ''
  const candidates = isWin
    ? [
        path.join(env('PROGRAMFILES'), 'Google/Chrome/Application/chrome.exe'),
        path.join(env('PROGRAMFILES(X86)'), 'Google/Chrome/Application/chrome.exe'),
        path.join(env('LOCALAPPDATA'), 'Google/Chrome/Application/chrome.exe'),
        path.join(env('PROGRAMFILES(X86)'), 'Microsoft/Edge/Application/msedge.exe'),
        path.join(env('PROGRAMFILES'), 'Microsoft/Edge/Application/msedge.exe'),
        path.join(env('PROGRAMFILES'), 'BraveSoftware/Brave-Browser/Application/brave.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
  return candidates.find((p) => p && existsSync(p)) ?? null
}

let launching: Promise<Browser> | null = null

/** One launch at a time: two callers at once (the panel and a tool) must share one browser, not race for the profile. */
async function ensureBrowser(): Promise<Browser> {
  if (browser?.connected) return browser
  if (!launching) launching = startBrowser().finally(() => (launching = null))
  return launching
}

async function startBrowser(): Promise<Browser> {
  if (browser?.connected) return browser
  const executablePath = findBrowser()
  if (!executablePath) throw new Error('No Chrome or Edge was found on this PC. Install Google Chrome, or use device_open for the default browser.')
  const userDataDir = path.join(app.getPath('userData'), 'browser-profile')
  await mkdir(userDataDir, { recursive: true })
  // Inside AGI-S: no window of its own; the page is shown in the app's browser panel.
  const within = insideMode()
  const launch = () => puppeteer.launch({
    executablePath,
    userDataDir,
    headless: within || process.env.AGIS_BROWSER_HEADLESS === '1',
    defaultViewport: within ? { width: 1280, height: 820 } : null,
    args: [
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      '--no-first-run',
      '--no-default-browser-check',
      within ? '--window-size=1280,820' : '--start-maximized',
      // A window behind another one goes on working at full speed: several tasks can each have one.
      '--disable-features=Translate,CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    ],
  })
  try {
    browser = await launch()
  } catch (e) {
    // A browser left over from an earlier AGI-S run (the app quit or updated before it closed)
    // still holds the profile. It is AGI-S's own profile, so that browser is ended and the launch retried.
    if (!/already running|userDataDir|profile.*in use|lock/i.test(String((e as Error)?.message ?? e))) throw e
    if (!(await endStrayBrowsers(userDataDir))) throw e
    browser = await launch()
  }
  browser.on('disconnected', () => {
    browser = null
    pageOf.clear()
    // Closed by the person (or crashed): the panel says so and waits. Nothing
    // relaunches it until someone asks, so closing Chrome keeps it closed.
    if (cast) cast = null
    sink?.({ data: '', width: 0, height: 0, url: '', title: '', closed: true })
  })
  return browser
}

/** Ends browser processes started with AGI-S's own profile folder (and only those). True if any were found. */
async function endStrayBrowsers(userDataDir: string): Promise<boolean> {
  const { execFile } = await import('node:child_process')
  const run = (cmd: string, args: string[]) =>
    new Promise<string>((res) => execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (_e, out) => res(String(out ?? ''))))
  const dir = userDataDir.toLowerCase()
  let pids: number[] = []
  if (isWin) {
    const ps =
      "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe'\" | " +
      'ForEach-Object { \'{0}|{1}|{2}\' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }'
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])
    const rows = out
      .split(/\r?\n/)
      .filter((l) => l.toLowerCase().includes(dir))
      .map((l) => l.split('|').map(Number))
      .filter(([pid]) => pid > 0)
    // Launches are serialised (ensureBrowser), so a browser on this profile that AGI-S holds no
    // connection to is unreachable: from an earlier run, or one whose connection dropped.
    pids = rows.map(([pid]) => pid)
  } else {
    const out = await run('ps', ['-eo', 'pid=,args='])
    pids = out
      .split('\n')
      .filter((l) => l.toLowerCase().includes(dir))
      .map((l) => Number(l.trim().split(/\s+/)[0]))
      .filter((n) => n > 0 && n !== process.pid)
  }
  for (const pid of pids) {
    try {
      process.kill(pid)
    } catch {
      /* already gone */
    }
  }
  if (pids.length) await new Promise((r) => setTimeout(r, 1_500))
  return pids.length > 0
}

/**
 * Every other page of the same site, opened at the same width: a site is only
 * ready when each of its pages renders, not just the first one. Reports the
 * pages that crash (script errors), render blank, fail to load or show broken
 * images. Bounded to 16 pages and about a minute.
 */
async function checkRoutes(b: Browser, first: Page, url: string, width: number, height: number, phone: boolean): Promise<string> {
  const origin = new URL(url).origin
  const start = new URL(url)
  const hrefs = (await first
    .evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => (a as HTMLAnchorElement).href))
    .catch(() => [])) as string[]
  const seen = new Set([start.pathname + start.search])
  const todo: string[] = []
  for (const h of hrefs) {
    try {
      const u = new URL(h)
      if (u.origin !== origin) continue
      const key = u.pathname + u.search
      if (seen.has(key) || /\.(pdf|zip|png|jpe?g|svg|webp|gif|mp4|docx?|xlsx?)$/i.test(u.pathname)) continue
      seen.add(key)
      todo.push(origin + key)
    } catch {
      /* not a URL */
    }
  }
  if (!todo.length) return ''
  const list = todo.slice(0, 16)
  const bad: string[] = []
  const until = Date.now() + 60_000
  let checked = 0
  for (const target of list) {
    if (Date.now() > until) break
    const q = watch(await b.newPage())
    try {
      await q.setViewport({ width, height, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone })
      const r = await q.goto(target, { waitUntil: 'networkidle2', timeout: 15_000 }).catch(() => null)
      await new Promise((res) => setTimeout(res, 500))
      const f = (await q
        .evaluate(() => ({
          text: (document.body?.innerText ?? '').trim().length,
          broken: [...document.images].filter((i) => i.complete && !i.naturalWidth).map((i) => i.getAttribute('src') ?? '').slice(0, 3),
          wide: document.documentElement.scrollWidth > window.innerWidth + 1,
        }))
        .catch(() => ({ text: 0, broken: [] as string[], wide: false }))) as { text: number; broken: string[]; wide: boolean }
      const errs = (consoleLog.get(q) ?? []).filter((l) => /^\[error\]/.test(l))
      const path = new URL(target).pathname + new URL(target).search
      const issues: string[] = []
      if (r && r.status() >= 400) issues.push(`HTTP ${r.status()}`)
      if (f.text < 40) issues.push('renders blank (almost no text on the page)')
      if (errs.length) issues.push(`script error: ${errs[0].replace(/^\[error\]\s*/, '').slice(0, 220)}`)
      if (f.broken.length) issues.push(`broken image(s): ${f.broken.join(', ')}`)
      if (f.wide) issues.push('wider than the screen (sideways scroll)')
      if (issues.length) bad.push(`  ${path}: ${issues.join('; ')}`)
      checked++
    } finally {
      await q.close().catch(() => {})
    }
  }
  const more = todo.length > checked ? ` (${todo.length - checked} more not checked this time)` : ''
  return bad.length
    ? `\n\nOTHER PAGES OF THIS SITE at ${width}px: ${bad.length} of ${checked} have problems${more}. A page that renders blank or throws a script error is broken for every visitor: fix these first.\n${bad.join('\n')}`
    : `\n\nOTHER PAGES OF THIS SITE at ${width}px: all ${checked} load and render without script errors${more}.`
}

/** Recent console lines per page, for browser_console. */
const consoleLog = new WeakMap<Page, string[]>()
function watch(p: Page): Page {
  if (consoleLog.has(p)) return p
  const lines: string[] = []
  consoleLog.set(p, lines)
  const push = (l: string) => {
    lines.push(l.slice(0, 600))
    if (lines.length > 200) lines.shift()
  }
  p.on('console', (m) => push(`[${m.type()}] ${m.text()}`))
  p.on('popup', (q) => {
    if (q) for (const [t, x] of pageOf) if (x === p) pageOf.set(t, watch(q))
  })
  p.on('pageerror', (e) => push(`[error] ${(e as Error).message ?? String(e)}`))
  p.on('requestfailed', (r) => push(`[network] ${r.failure()?.errorText ?? 'failed'} ${r.url().slice(0, 200)}`))
  return p
}

/** A new tab; beside another task's page, a window of its own: a tab behind another tab stands still. */
const fresh = (b: Browser) => b.newPage([...pageOf].some(([t, x]) => t !== mine() && !x.isClosed()) ? { type: 'window' } : undefined)
let picking: Promise<unknown> = Promise.resolve()
/** The page of the task that asks. Picked one at a time: two tasks that start together must not take the same tab. */
function page(): Promise<Page> {
  const got = picking.then(pick)
  picking = got.catch(() => {})
  return got
}

async function pick(): Promise<Page> {
  const b = await ensureBrowser()
  const here = now()
  if (here) {
    // Used last: moved to the end of the list, whose start is cleared first.
    pageOf.delete(mine())
    pageOf.set(mine(), here)
    return watch(here)
  }
  // A free tab, or a new one: never a tab another task is working in.
  const taken = new Set(pageOf.values())
  const free = (await b.pages()).filter((x) => !taken.has(x))
  // Tabs of tasks that ended long ago are closed, so they do not pile up in memory.
  if (pageOf.size >= 10) {
    const [oldest, x] = [...pageOf][0]
    pageOf.delete(oldest)
    if (![...pageOf.values()].includes(x)) await x.close().catch(() => {})
  }
  const p = free.at(-1) ?? (await fresh(b))
  setNow(p)
  for (const [t, x] of pageOf) if (x.isClosed()) pageOf.delete(t)
  return watch(p)
}

export async function closeBrowser() {
  await browser?.close().catch(() => {})
  browser = null
  pageOf.clear()
}

/* ── Snapshot ────────────────────────────────────────────────────────────── */

/**
 * Runs in the page. Numbers every visible interactive element with a
 * data-agis-ref attribute and returns one line per element plus the page's
 * readable text. Refs are reassigned on every snapshot.
 */
const SNAPSHOT = (maxText: number) => {
  const visible = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect()
    if (r.width < 2 || r.height < 2) return false
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
  }
  const clean = (t: string | null | undefined, n = 80) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
  const labelOf = (el: Element): string => {
    const e = el as HTMLInputElement
    const id = e.id
    const forLabel = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent : ''
    return clean(
      e.getAttribute('aria-label') ||
        forLabel ||
        e.getAttribute('placeholder') ||
        e.getAttribute('title') ||
        e.getAttribute('alt') ||
        (el as HTMLElement).innerText ||
        e.getAttribute('name') ||
        e.value,
    )
  }
  document.querySelectorAll('[data-agis-ref]').forEach((el) => el.removeAttribute('data-agis-ref'))
  const sel =
    'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=option], [role=switch], [role=combobox], [contenteditable=""], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])'
  const lines: string[] = []
  let n = 0
  for (const el of Array.from(document.querySelectorAll(sel))) {
    if (n >= 300) break
    if (!visible(el)) continue
    n += 1
    el.setAttribute('data-agis-ref', String(n))
    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role')
    const type = (el as HTMLInputElement).type
    const kind = role || (tag === 'input' ? `input:${type}` : tag)
    const extra: string[] = []
    if (tag === 'a') extra.push(`→ ${clean((el as HTMLAnchorElement).getAttribute('href'), 60)}`)
    if ((tag === 'input' || tag === 'textarea') && type !== 'password' && (el as HTMLInputElement).value) extra.push(`= "${clean((el as HTMLInputElement).value, 40)}"`)
    if (tag === 'select') extra.push(`= "${clean((el as HTMLSelectElement).selectedOptions[0]?.text, 40)}" options: ${Array.from((el as HTMLSelectElement).options).slice(0, 12).map((o) => clean(o.text, 24)).join(' | ')}`)
    if ((el as HTMLInputElement).checked) extra.push('(checked)')
    if ((el as HTMLButtonElement).disabled) extra.push('(disabled)')
    lines.push(`[${n}] ${kind} "${labelOf(el)}" ${extra.join(' ')}`.trim())
  }
  const text = clean(document.body?.innerText ?? '', maxText)
  return { title: document.title, url: location.href, elements: lines.join('\n'), text, more: (document.body?.innerText?.length ?? 0) > maxText }
}

async function snapshot(p: Page, full = false): Promise<string> {
  await p.waitForNetworkIdle({ idleTime: 400, timeout: 6_000 }).catch(() => {})
  const s = await p.evaluate(SNAPSHOT, full ? 40_000 : 8_000)
  return (
    `Page: ${s.title}\nURL: ${s.url}\n\nINTERACTIVE ELEMENTS (use the [number] as ref):\n${s.elements || '(none visible)'}\n\n` +
    `PAGE TEXT:\n${s.text}${s.more ? '\n…(more text: scroll, or browser_snapshot with full_text)' : ''}`
  )
}

async function byRef(p: Page, ref: unknown): Promise<ElementHandle<Element>> {
  const n = Number(ref)
  if (!Number.isInteger(n) || n < 1) throw new Error('ref must be an element number from the latest snapshot')
  const el = await p.$(`[data-agis-ref="${n}"]`)
  if (!el) throw new Error(`no element [${n}] on the page now. Take a new browser_snapshot; refs change when the page changes.`)
  await el.scrollIntoView().catch(() => {})
  return el
}

/** Fields the agent must never fill: passwords, card numbers, security codes, one-time codes. */
async function isSecret(el: ElementHandle<Element>): Promise<boolean> {
  return el.evaluate((e) => {
    const i = e as HTMLInputElement
    const ac = (i.getAttribute('autocomplete') ?? '').toLowerCase()
    const hint = `${i.name} ${i.id} ${i.getAttribute('aria-label') ?? ''} ${i.placeholder ?? ''}`.toLowerCase()
    return (
      i.type === 'password' ||
      /^cc-|one-time-code|current-password|new-password/.test(ac) ||
      /card ?number|cvv|cvc|security code|otp|one.time/.test(hint)
    )
  })
}

const settle = (p: Page) => Promise.race([p.waitForNavigation({ timeout: 8_000 }).catch(() => {}), new Promise((r) => setTimeout(r, 1_200))])

/* ── Calls ───────────────────────────────────────────────────────────────── */


/**
 * The AGI-S mark inside the page while the agent works in it: a breathing
 * silver outline and the spark cursor gliding to what it clicks. Lives in a
 * closed shadow root that ignores the mouse, so the page never sees it, and it
 * fades a few seconds after the last action.
 */
const MARK_SCRIPT = `(() => {
  const ID = '__agis_mark__'
  let host = document.getElementById(ID)
  if (!host) {
    host = document.createElement('div'); host.id = ID
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647'
    const root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = '<style>@property --a{syntax:"<angle>";inherits:false;initial-value:0deg}'
      + '.e{position:fixed;inset:0;padding:2px;opacity:0;transition:opacity .4s;background:conic-gradient(from var(--a),#fff,#8d8d96 18%,#f4f4f6 34%,#6d6d76 52%,#fff 70%,#a8a8b0 86%,#fff);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;animation:s 6s linear infinite}'
      + '.g{position:fixed;inset:0;opacity:0;transition:opacity .4s;box-shadow:inset 0 0 24px rgba(200,200,210,.45)}'
      + '.on .e,.on .g{opacity:1}@keyframes s{to{--a:360deg}}'
      + '.c{position:fixed;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;opacity:0;transition:opacity .3s;filter:drop-shadow(0 0 5px #fff) drop-shadow(0 0 12px rgba(120,120,135,.8))}'
      + '.on .c.v{opacity:1}.r{position:fixed;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;border:1.5px solid #fff;box-shadow:0 0 10px rgba(80,80,90,.6);animation:r .55s cubic-bezier(.16,1,.3,1) forwards}@keyframes r{to{transform:scale(5);opacity:0}}</style>'
      + '<div class="w"><div class="g"></div><div class="e"></div><svg class="c" viewBox="0 0 24 24"><path d="M12 0L14.2 9.8 24 12 14.2 14.2 12 24 9.8 14.2 0 12 9.8 9.8Z" fill="#fff" stroke="#55555c" stroke-width=".6"/></svg></div>'
    document.documentElement.appendChild(host)
    host.__w = root.querySelector('.w'); host.__c = root.querySelector('.c'); host.__root = root
    host.__x = innerWidth / 2; host.__y = innerHeight / 2
  }
  return host
})()`

async function mark(p: Page, at?: { x: number; y: number; click?: boolean }): Promise<void> {
  try {
    await p.evaluate(
      (script: string, at?: { x: number; y: number; click?: boolean }) => {
        // eslint-disable-next-line no-eval
        const host = (0, eval)(script) as HTMLElement & Record<string, any>
        const w = host.__w as HTMLElement
        const c = host.__c as SVGElement
        w.classList.add('on')
        clearTimeout(host.__t)
        host.__t = setTimeout(() => w.classList.remove('on'), 3500)
        if (!at) return
        c.classList.add('v')
        const sx = host.__x, sy = host.__y, t0 = performance.now()
        const d = Math.min(460, 160 + Math.hypot(at.x - sx, at.y - sy) * 0.3)
        return new Promise<void>((done) => {
          const step = (n: number) => {
            const k = Math.min(1, (n - t0) / d), e = 1 - Math.pow(1 - k, 3)
            host.__x = sx + (at.x - sx) * e; host.__y = sy + (at.y - sy) * e
            c.style.transform = 'translate(' + host.__x + 'px,' + host.__y + 'px)'
            if (k < 1) requestAnimationFrame(step)
            else {
              if (at.click) {
                const r = document.createElement('div'); r.className = 'r'
                r.style.left = at.x + 'px'; r.style.top = at.y + 'px'
                ;(host.__root as ShadowRoot).appendChild(r); setTimeout(() => r.remove(), 600)
              }
              done()
            }
          }
          requestAnimationFrame(step)
        })
      },
      MARK_SCRIPT,
      at,
    )
  } catch {
    /* decoration only: a page that refuses scripts still gets the action */
  }
}

/** Hidden while the agent takes its own screenshot, so it reads the page as it is. */
async function hideMark(p: Page, hidden: boolean): Promise<void> {
  await p.evaluate((h: boolean) => {
    const el = document.getElementById('__agis_mark__')
    if (el) el.style.display = h ? 'none' : ''
  }, hidden).catch(() => {})
}

async function centre(el: { boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> }) {
  const b = await el.boundingBox().catch(() => null)
  return b ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : undefined
}

export async function runBrowserCall(name: string, args: Record<string, unknown>): Promise<Reply> {
  switch (name) {
    case 'browser_open': {
      const url = String(args.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) return { ok: false, output: 'url must start with http:// or https://' }
      const b = await ensureBrowser()
      const p = args.new_tab ? watch(await fresh(b)) : await page()
      setNow(p)
      await p.bringToFront()
      const res = await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      void mark(p)
      const status = res?.status()
      return { ok: true, output: `${status && status >= 400 ? `HTTP ${status}\n` : ''}${await snapshot(p)}` }
    }
    case 'browser_snapshot':
      return { ok: true, output: await snapshot(await page(), args.full_text === true) }
    case 'browser_click': {
      const p = await page()
      const button = args.button === 'right' ? 'right' : 'left'
      const count = args.double === true ? 2 : 1
      if (args.ref === undefined && Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
        await mark(p, { x: Number(args.x), y: Number(args.y), click: true })
        await p.mouse.click(Number(args.x), Number(args.y), { button, count })
      } else {
        const el = await byRef(p, args.ref)
        const at = await centre(el)
        await mark(p, at && { ...at, click: true })
        await el.click({ button, count })
      }
      await settle(p)
      // A click that opened a new tab: the task goes on there (see watch).
      const on = now() ?? p
      return { ok: true, output: `Clicked ${args.ref !== undefined ? `[${args.ref}]` : `at (${args.x}, ${args.y})`}.\n\n${await snapshot(on)}` }
    }
    case 'browser_type': {
      const p = await page()
      void mark(p)
      if (args.ref === undefined) {
        const secret = await p.evaluate(() => {
          const i = document.activeElement as HTMLInputElement | null
          return !!i && (i.type === 'password' || /^cc-|one-time-code|password/.test((i.getAttribute('autocomplete') ?? '').toLowerCase()))
        })
        if (secret) return { ok: false, output: 'Refused: the focused field is a password, card or one-time-code field. Ask the user to type it.' }
        await p.keyboard.type(String(args.text ?? ''), { delay: 12 })
      } else {
        const el = await byRef(p, args.ref)
        if (await isSecret(el)) return { ok: false, output: 'Refused: that is a password, card or one-time-code field. Ask the user to type it in the AGI-S browser window themselves, then continue.' }
        await el.click({ count: 3 })
        await p.keyboard.press('Backspace')
        await el.type(String(args.text ?? ''), { delay: 12 })
      }
      if (args.submit === true) {
        await p.keyboard.press('Enter')
        await settle(p)
      }
      return { ok: true, output: `Typed into ${args.ref !== undefined ? `[${args.ref}]` : 'the focused field'}.\n\n${await snapshot(p)}` }
    }
    case 'browser_select': {
      const p = await page()
      void mark(p)
      const el = await byRef(p, args.ref)
      const want = String(args.option ?? '')
      const value = await el.evaluate((e, w) => {
        const s = e as HTMLSelectElement
        const o = Array.from(s.options).find((x) => x.value === w || x.text.trim().toLowerCase() === w.toLowerCase())
        return o?.value ?? null
      }, want)
      if (value === null) return { ok: false, output: `No option "${want}" in [${args.ref}].` }
      await p.select(`[data-agis-ref="${Number(args.ref)}"]`, value)
      return { ok: true, output: `Selected "${want}".\n\n${await snapshot(p)}` }
    }
    case 'browser_press': {
      const p = await page()
      void mark(p)
      const keys = String(args.keys ?? '').split('+').map((k) => k.trim()).filter(Boolean) as KeyInput[]
      if (!keys.length) return { ok: false, output: 'keys is required' }
      for (const k of keys.slice(0, -1)) await p.keyboard.down(k)
      await p.keyboard.press(keys.at(-1)!)
      for (const k of keys.slice(0, -1).reverse()) await p.keyboard.up(k)
      await settle(p)
      return { ok: true, output: `Pressed ${keys.join('+')}.\n\n${await snapshot(p)}` }
    }
    case 'browser_scroll': {
      const p = await page()
      void mark(p)
      const d = String(args.direction ?? 'down')
      await p.evaluate((dir) => {
        if (dir === 'top') window.scrollTo(0, 0)
        else if (dir === 'bottom') window.scrollTo(0, document.body.scrollHeight)
        else window.scrollBy(0, (dir === 'up' ? -1 : 1) * window.innerHeight * 0.85)
      }, d)
      await new Promise((r) => setTimeout(r, 500))
      return { ok: true, output: await snapshot(p) }
    }
    case 'browser_back': {
      const p = await page()
      await p.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
      return { ok: true, output: await snapshot(p) }
    }
    case 'browser_tabs': {
      const b = await ensureBrowser()
      const pages = await b.pages()
      const action = String(args.action ?? 'list')
      const i = Number(args.index)
      if (action !== 'list') {
        const target = pages[i - 1]
        if (!target) return { ok: false, output: `No tab ${args.index}.` }
        if (action === 'close') await target.close()
        else {
          setNow(target)
          await target.bringToFront()
        }
      }
      const open = await b.pages()
      const here = now()
      const list = await Promise.all(open.map(async (t, k) => `${k + 1}. ${t === here ? '(current) ' : ''}${await t.title().catch(() => '')} — ${t.url()}`))
      return { ok: true, output: list.join('\n') || 'No tabs.' }
    }
    case 'browser_wait': {
      const p = await page()
      const text = String(args.text ?? '').trim()
      if (text) {
        const found = await p
          .waitForFunction((t) => document.body?.innerText.includes(t), { timeout: 60_000 }, text)
          .then(() => true)
          .catch(() => false)
        return { ok: found, output: found ? `"${text}" appeared.\n\n${await snapshot(p)}` : `"${text}" did not appear within 60 seconds.` }
      }
      const secs = Math.min(Math.max(Number(args.seconds ?? 3), 1), 60)
      await new Promise((r) => setTimeout(r, secs * 1000))
      return { ok: true, output: await snapshot(p) }
    }
    case 'browser_screenshot': {
      const p = await page()
      await hideMark(p, true)
      const image = (await p.screenshot({ type: 'png', encoding: 'base64' }).finally(() => hideMark(p, false))) as string
      return { ok: true, output: `Screenshot of ${p.url()}`, image }
    }
    case 'browser_download': {
      const p = await page()
      let url = String(args.url ?? '').trim()
      if (!url && args.ref !== undefined) url = await (await byRef(p, args.ref)).evaluate((e) => (e as HTMLAnchorElement).href ?? '')
      if (!/^https?:\/\//i.test(url)) return { ok: false, output: 'Give a file URL or the ref of a link.' }
      const folder = typeof args.folder === 'string' && args.folder.trim() ? args.folder : app.getPath('downloads')
      await mkdir(folder, { recursive: true })
      const before = Date.now()
      const cdp = await p.createCDPSession()
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: folder, eventsEnabled: true })
      const done = new Promise<{ guid: string; name: string }>((resolve, reject) => {
        let name = ''
        cdp.on('Browser.downloadWillBegin', (e: { guid: string; suggestedFilename: string }) => (name = e.suggestedFilename))
        cdp.on('Browser.downloadProgress', (e: { guid: string; state: string }) => {
          if (e.state === 'completed') resolve({ guid: e.guid, name })
          if (e.state === 'canceled') reject(new Error('download was cancelled'))
        })
      })
      await p.evaluate((u) => {
        const a = document.createElement('a')
        a.href = u
        a.download = ''
        document.body.appendChild(a)
        a.click()
        a.remove()
      }, url)
      const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('download did not finish within 14 minutes')), 14 * 60_000))
      const { guid, name } = await Promise.race([done, timeout])
      // allowAndName saves under the download's GUID; give it its real name.
      const from = path.join(folder, guid)
      const to = path.join(folder, name || path.basename(new URL(url).pathname) || guid)
      if (existsSync(from)) await rename(from, to).catch(() => {})
      const st = await stat(to).catch(() => null)
      await cdp.detach().catch(() => {})
      return { ok: true, output: `Downloaded ${to}${st ? ` (${(st.size / 1048576).toFixed(1)} MB, ${Math.round((Date.now() - before) / 1000)}s)` : ''}` }
    }
    case 'browser_hover': {
      const p = await page()
      void mark(p)
      await (await byRef(p, args.ref)).hover()
      await new Promise((r) => setTimeout(r, 500))
      return { ok: true, output: `Hovering over [${args.ref}].\n\n${await snapshot(p)}` }
    }
    case 'browser_fill': {
      const p = await page()
      void mark(p)
      const fields = (Array.isArray(args.fields) ? args.fields : []).slice(0, 40) as Array<{ ref?: unknown; text?: unknown }>
      if (!fields.length) return { ok: false, output: 'fields is empty.' }
      const done: number[] = []
      for (const f of fields) {
        const el = await byRef(p, f.ref)
        if (await isSecret(el)) return { ok: false, output: `Filled ${done.length} field(s), then refused [${f.ref}]: it is a password, card or one-time-code field. Ask the user to type it.` }
        await el.click({ count: 3 })
        await p.keyboard.press('Backspace')
        await el.type(String(f.text ?? ''), { delay: 6 })
        done.push(Number(f.ref))
      }
      if (args.submit === true) {
        await p.keyboard.press('Enter')
        await settle(p)
      }
      return { ok: true, output: `Filled ${done.map((r) => `[${r}]`).join(', ')}${args.submit ? ' and submitted' : ''}.\n\n${await snapshot(p)}` }
    }
    case 'browser_js': {
      const p = await page()
      const code = String(args.code ?? '')
      const body = /\breturn\b|;|\n/.test(code.trim()) ? code : `return (${code})`
      const result = await p.evaluate(async (src) => {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const fn = new Function(`return (async () => { ${src}\n })()`) as () => Promise<unknown>
        const v = await fn()
        try {
          return JSON.stringify(v, null, 1) ?? 'undefined'
        } catch {
          return String(v)
        }
      }, body)
      return { ok: true, output: String(result).slice(0, 20_000) }
    }
    case 'browser_check': {
      // A fresh tab at the asked width, so the agent's own page and its size are untouched.
      const url = String(args.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) return { ok: false, output: 'url must start with http:// or https:// (serve local files first, e.g. npx serve or python -m http.server).' }
      const width = Math.min(2560, Math.max(320, Math.round(Number(args.width) || 1440)))
      const phone = width < 600
      const height = phone ? 844 : 900
      const b = await ensureBrowser()
      const p = watch(await b.newPage())
      try {
        await p.setViewport({ width, height, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone })
        const t0 = Date.now()
        const res = await p.goto(url, { waitUntil: 'networkidle2', timeout: 45_000 }).catch(async (e: Error) => {
          // A page that keeps a connection open never goes idle: take it as loaded once its content is there.
          if (/timeout/i.test(e.message)) return null
          throw e
        })
        const loadMs = Date.now() - t0
        // Let entrance animations finish, and walk down the page so lazy images and reveal-on-scroll content appear.
        await p.evaluate(async () => {
          const step = Math.max(300, window.innerHeight * 0.8)
          for (let y = 0; y < document.documentElement.scrollHeight && y < 12_000; y += step) {
            window.scrollTo(0, y)
            await new Promise((r) => setTimeout(r, 120))
          }
          window.scrollTo(0, 0)
          await new Promise((r) => setTimeout(r, 700))
        }).catch(() => {})
        const facts = (await p.evaluate(PAGE_CHECK)) as PageFacts
        const errors = (consoleLog.get(p) ?? []).filter((l) => /^\[(error|network)\]/.test(l))
        const full = args.full_page !== false
        const tall = Math.min(facts.height || height, phone ? 3_600 : 2_800)
        const image = (await p.screenshot({ type: 'jpeg', quality: 72, encoding: 'base64', fullPage: false, clip: full ? { x: 0, y: 0, width, height: tall } : undefined, captureBeyondViewport: full })) as string
        const routes = args.routes === false ? '' : await checkRoutes(b, p, url, width, height, phone)
        // Then it clicks: every button and form on a page being built; on a live site only when asked, and never what could change real data.
        const local = isLocalPage(url)
        const tried = args.interact === false || (!local && args.interact !== true) ? undefined : await testControls(p, url, local).catch(() => undefined)
        return { ok: true, output: describeFacts(url, width, res?.status(), loadMs, facts, errors, tried) + routes, image }
      } catch (e) {
        return { ok: false, output: `Could not check ${url}: ${(e as Error).message}` }
      } finally {
        await p.close().catch(() => {})
      }
    }
    case 'browser_console': {
      const p = await page()
      const lines = consoleLog.get(p) ?? []
      const shown = args.errors_only === true ? lines.filter((l) => /^\[(error|warn|warning|network)\]/.test(l)) : lines
      return { ok: true, output: shown.slice(-80).join('\n') || '(no console messages since AGI-S opened this page)' }
    }
    case 'browser_upload': {
      const p = await page()
      // Upload fields are often hidden behind a styled button, so without a ref use the page's file input.
      const el = args.ref !== undefined ? await byRef(p, args.ref) : await p.$('input[type=file]')
      if (!el) return { ok: false, output: 'This page has no file-upload field. Click its upload button first, then try again.' }
      const isFile = await el.evaluate((e) => (e as HTMLInputElement).type === 'file')
      if (!isFile) return { ok: false, output: `[${args.ref}] is not a file-upload field. Omit ref to use the page's file input.` }
      await (el as ElementHandle<HTMLInputElement>).uploadFile(String(args.path))
      await new Promise((r) => setTimeout(r, 800))
      return { ok: true, output: `Attached ${path.basename(String(args.path))}${args.ref !== undefined ? ` to [${args.ref}]` : ''}.\n\n${await snapshot(p)}` }
    }
    default:
      return { ok: false, output: `Unknown browser call ${name}.` }
  }
}


/* ── The browser inside AGI-S ────────────────────────────────────────────── */

/**
 * The same browser the agent drives, shown in the app's side panel instead of
 * a separate window, the way Claude's built-in browser works: the page streams
 * in as frames (Chrome's screencast), and the person can click, scroll, type
 * and go to an address in it at any time, for example to sign in. The agent
 * and the person share one browser and one profile.
 */

type Frame = { data: string; bytes?: Uint8Array; width: number; height: number; url: string; title: string; closed?: boolean; loading?: boolean }
let sink: ((f: Frame) => void) | null = null
let cast: { page: Page; cdp: CDPSession; seen: () => void } | null = null
/** What the panel's address bar says; sent on its own when it changes, not with every picture. */
let about = { url: '', title: '', loading: false }
let follower: ReturnType<typeof setInterval> | null = null

const modeFile = () => path.join(app.getPath('userData'), 'browser-mode.json')

/**
 * Whether the browser lives inside AGI-S or opens its own window on the desktop.
 * The default is its own window: the agent works on the whole PC, where the user
 * can watch it. A choice saved before v2 (when inside was the default) is not
 * carried over, so everyone starts on the desktop; the panel's switch still
 * brings it inside.
 */
export function insideMode(): boolean {
  try {
    const m = JSON.parse(readFileSync(modeFile(), 'utf8')) as { inside?: boolean; v?: number }
    return m.v === 2 ? m.inside === true : false
  } catch {
    return false
  }
}

async function setInside(on: boolean): Promise<void> {
  if (on === insideMode()) return
  writeFileSync(modeFile(), JSON.stringify({ inside: on, v: 2 }))
  // The mode is chosen when the browser starts, so it restarts; sign-ins are kept in the profile.
  await stopCast()
  await closeBrowser()
}

async function stopCast(): Promise<void> {
  const c = cast
  cast = null
  if (c) await c.cdp.send('Page.stopScreencast').catch(() => {})
  await c?.cdp.detach().catch(() => {})
}

/**
 * Streams the page being used; follows it when that changes. The next picture is asked for when the panel has drawn
 * the last one, so pictures never pile up behind a slow moment, and none is sent while nothing on the page changes.
 */
async function attach(): Promise<void> {
  const p = await page()
  if (cast?.page === p) return
  await stopCast()
  const cdp = await p.createCDPSession()
  let waiting: { id: number; timer: ReturnType<typeof setTimeout> } | null = null
  const seen = () => {
    if (!waiting) return
    clearTimeout(waiting.timer)
    void cdp.send('Page.screencastFrameAck', { sessionId: waiting.id }).catch(() => {})
    waiting = null
  }
  cast = { page: p, cdp, seen }
  const live = () => Boolean(sink) && cast?.cdp === cdp
  const say = async (loading = about.loading) => {
    const title = await p.title().catch(() => '')
    if (!live()) return
    about = { url: p.url(), title, loading }
    sink?.({ data: '', width: 0, height: 0, ...about })
  }
  cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
    seen()
    // A panel that never answers (an older one) still gets its pictures, a few a second.
    waiting = { id: f.sessionId, timer: setTimeout(seen, 160) }
    if (!live()) return
    sink?.({ data: '', bytes: Buffer.from(f.data, 'base64'), width: f.metadata.deviceWidth, height: f.metadata.deviceHeight, ...about })
  })
  let main = ''
  cdp.on('Page.frameStartedLoading', (e: { frameId: string }) => e.frameId === main && void say(true))
  cdp.on('Page.frameStoppedLoading', (e: { frameId: string }) => e.frameId === main && void say(false))
  cdp.on('Page.frameNavigated', (e: { frame: { id: string; parentId?: string } }) => !e.frame.parentId && void say())
  cdp.on('Page.navigatedWithinDocument', (e: { frameId: string }) => e.frameId === main && void say())
  await cdp.send('Page.enable').catch(() => {})
  main = await cdp.send('Page.getFrameTree').then((t) => (t as { frameTree: { frame: { id: string } } }).frameTree.frame.id).catch(() => '')
  await say(false)
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1920, maxHeight: 1920, everyNthFrame: 1 })
}

async function viewport(p: Page): Promise<{ w: number; h: number }> {
  const v = p.viewport()
  if (v) return { w: v.width, h: v.height }
  const [w, h] = await p.evaluate(() => [window.innerWidth, window.innerHeight])
  return { w, h }
}

const asAddress = (raw: string) => {
  const t = raw.trim()
  if (/^https?:\/\//i.test(t)) return t
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(t)) return `https://${t}`
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`
}

/** One action from the panel. Returns where the page is now. */
type Told = { ok: boolean; url?: string; title?: string; inside?: boolean; error?: string; text?: string; cursor?: string }

let shape = { at: 0, now: 'default' }
let turn: Promise<unknown> = Promise.resolve()
/** The person's mouse and keyboard, passed on in the order they came: moving, dragging, selecting, shortcuts. */
async function handOn(action: string, args: Record<string, unknown>): Promise<Told> {
  const p = now()
  if (!p) return { ok: false }
  const step = turn.then(async (): Promise<Told> => {
    const { w, h } = await viewport(p)
    const x = Math.round(Number(args.x ?? 0.5) * w)
    const y = Math.round(Number(args.y ?? 0.5) * h)
    const button = args.button === 2 ? 'right' : args.button === 1 ? 'middle' : 'left'
    const mods = (Array.isArray(args.mods) ? args.mods : []).filter((m): m is KeyInput => m === 'Control' || m === 'Shift' || m === 'Alt' || m === 'Meta')
    if (action === 'wheel') {
      await p.mouse.move(x, y)
      await p.mouse.wheel({ deltaX: Number(args.dx) || 0, deltaY: Number(args.dy) || 0 })
      return { ok: true }
    }
    if (action === 'press') {
      for (const m of mods) await p.keyboard.down(m)
      try {
        const key = String(args.key ?? '')
        if (key.length === 1 && !mods.some((m) => m !== 'Shift')) await p.keyboard.type(key)
        else await p.keyboard.press(key as KeyInput)
      } finally {
        for (const m of [...mods].reverse()) await p.keyboard.up(m)
      }
      return { ok: true }
    }
    await p.mouse.move(x, y)
    const clickCount = Math.min(3, Math.max(1, Number(args.clicks) || 1))
    if (args.type === 'down') await p.mouse.down({ button, clickCount })
    else if (args.type === 'up') await p.mouse.up({ button, clickCount })
    // The hand over a link, the bar over text: looked up a few times a second at most.
    else if (Date.now() - shape.at > 90) {
      shape = { at: Date.now(), now: shape.now }
      shape.now = await p.evaluate((px, py) => { const e = document.elementFromPoint(px, py); return e ? getComputedStyle(e).cursor : 'default' }, x, y).then((c) => (c === 'auto' ? 'default' : c.startsWith('url') ? 'pointer' : c)).catch(() => 'default')
    }
    return { ok: true, cursor: shape.now }
  })
  turn = step.catch(() => {})
  return step
}

export async function panelAction(action: string, args: Record<string, unknown>, onFrame?: (f: Frame) => void): Promise<Told> {
  try {
    if (action === 'mode') return { ok: true, inside: insideMode() }
    if (action === 'setMode') {
      await setInside(args.inside !== false)
      if (sink) await attach()
      return { ok: true, inside: insideMode() }
    }
    if (action === 'stop') {
      sink = null
      if (follower) clearInterval(follower)
      follower = null
      await stopCast()
      return { ok: true }
    }
    if (action === 'start') {
      sink = onFrame ?? null
      await attach()
      if (follower) clearInterval(follower)
      // The agent may open a new tab or the browser may restart: keep showing whatever it is on.
      follower = setInterval(() => {
        // Only follow a browser that is running. A closed browser stays closed:
        // relaunching it here is what reopened Chrome after you closed it.
        if (!sink || !browser?.connected) return
        if (!cast || cast.page.isClosed() || cast.page !== now()) void attach().catch(() => {})
      }, 700)
    }
    // Sent with every picture and every move of the mouse: answered at once, with nothing looked up.
    if (action === 'seen') return cast?.seen(), { ok: true }
    if (action === 'pointer' || action === 'wheel' || action === 'press') return await handOn(action, args)
    const p = await page()
    switch (action) {
      case 'start':
        break
      case 'new-tab': {
        const q = watch(await fresh(await ensureBrowser()))
        setNow(q)
        await attach()
        return { ok: true, url: q.url(), title: '', inside: insideMode() }
      }
      case 'copy': {
        const text = await p.evaluate(() => {
          const box = document.activeElement as HTMLInputElement | null
          return String(window.getSelection() ?? '') || (box && typeof box.selectionStart === 'number' ? box.value.slice(box.selectionStart, box.selectionEnd ?? 0) : '')
        }).catch(() => '')
        return { ok: true, text }
      }
      case 'navigate':
        await p.goto(asAddress(String(args.url ?? '')), { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
        break
      case 'click': {
        const { w, h } = await viewport(p)
        await p.mouse.click(Math.round(Number(args.x) * w), Math.round(Number(args.y) * h))
        break
      }
      case 'scroll': {
        const { w, h } = await viewport(p)
        await p.mouse.move(Math.round(Number(args.x ?? 0.5) * w), Math.round(Number(args.y ?? 0.5) * h))
        await p.mouse.wheel({ deltaY: Math.max(-2000, Math.min(2000, Number(args.dy) || 0)) })
        break
      }
      case 'type':
        // The person is typing, so any field is fine, passwords included.
        await p.keyboard.type(String(args.text ?? '').slice(0, 2000))
        break
      case 'key':
        await p.keyboard.press(String(args.key ?? 'Enter') as KeyInput)
        break
      case 'back':
        await p.goBack({ timeout: 15_000 }).catch(() => {})
        break
      case 'forward':
        await p.goForward({ timeout: 15_000 }).catch(() => {})
        break
      case 'reload':
        await p.reload({ timeout: 30_000 }).catch(() => {})
        break
      case 'resize': {
        // Inside AGI-S the page is drawn at the panel's shape, so it fills the panel
        // instead of floating in a letterbox. A separate window keeps its own size.
        if (!insideMode()) break
        const width = Math.round(Math.max(720, Math.min(1600, Number(args.width) || 1280)))
        const height = Math.round(Math.max(480, Math.min(1600, Number(args.height) || 820)))
        // As many real pixels as the panel shows, so text is as sharp as in a window of its own.
        const deviceScaleFactor = Math.max(1, Math.min(2, Number(args.sharp) || 1))
        const v = p.viewport()
        if (!v || Math.abs(v.width - width) > 8 || Math.abs(v.height - height) > 8 || Math.abs((v.deviceScaleFactor ?? 1) - deviceScaleFactor) > 0.05) await p.setViewport({ width, height, deviceScaleFactor })
        break
      }
      default:
        return { ok: false, error: 'Unknown action.' }
    }
    return { ok: true, url: p.url(), title: await p.title().catch(() => ''), inside: insideMode() }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}
