import { BrowserWindow, session } from 'electron'

/**
 * Web search through the person's own internet connection, out of sight.
 *
 * A hidden Chromium window (never shown, its own cookie store) opens an ordinary search
 * results page, the same page the person would see, and reads the results from it. No
 * search API and no key: it is the person's PC searching the web, a few searches at a
 * time, as they would. If the search page answers with a "prove you are human" check, the
 * search stops and says so; AGI-S never tries to get past such a check.
 */

export type Hit = { title: string; url: string; snippet: string }
export type SearchReply = { ok: boolean; output: string }

let win: BrowserWindow | null = null
let idle: NodeJS.Timeout | null = null
let queue: Promise<unknown> = Promise.resolve()

function hiddenWindow(): BrowserWindow {
  if (win && !win.isDestroyed()) return win
  const ses = session.fromPartition('persist:agis-search')
  // The browser's own Chromium version, without the app's and Electron's names: a made-up
  // version would not match what the engine itself reports, and search pages notice that.
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|agis[\w-]*|AGI-S[\w-]*)\/\S+/gi, ''))
  win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, images: false } })
  win.webContents.setAudioMuted(true)
  // Nothing from a results page may open a window or a download.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  ses.on('will-download', (e) => e.preventDefault())
  return win
}

/** Closes the hidden window after five quiet minutes, so it uses no memory between tasks. */
function closeLater(): void {
  if (idle) clearTimeout(idle)
  idle = setTimeout(() => {
    if (win && !win.isDestroyed()) win.destroy()
    win = null
  }, 5 * 60_000)
}

const ENGINES = [
  {
    name: 'DuckDuckGo',
    url: (q: string) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    read: `(() => {
      const check = /anomaly|captcha|unusual|made by a human|bots use/i.test(document.body?.textContent?.slice(0, 1500) || '') && !document.querySelector('a.result__a')
      const hits = [...document.querySelectorAll('.result:not(.result--ad)')].map((r) => {
        const a = r.querySelector('a.result__a')
        if (!a) return null
        let url = a.href
        const m = /[?&]uddg=([^&]+)/.exec(url)
        if (m) try { url = decodeURIComponent(m[1]) } catch { url = m[1] }
        return { title: (a.textContent || '').trim(), url, snippet: (r.querySelector('.result__snippet')?.textContent || '').trim() }
      }).filter(Boolean)
      return { check, hits }
    })()`,
  },
  {
    name: 'Bing',
    url: (q: string) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en-IN&cc=IN`,
    // Read in the page: organic results only, never ads.
    read: `(() => {
      const check = /captcha|unusual traffic|verify you are human/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 600)) || !!document.querySelector('#b_captcha, .captcha')
      const hits = [...document.querySelectorAll('#b_results > li.b_algo')].map((li) => {
        const a = li.querySelector('h2 a')
        const p = li.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, p')
        return a ? { title: (a.textContent || '').trim(), url: a.href, snippet: (p?.textContent || '').trim() } : null
      }).filter(Boolean)
      return { check, hits }
    })()`,
  },
]

/** Bing's result links go through a redirect (bing.com/ck/a?...&u=a1<base64url>); the real address is inside. */
export function unwrapBing(url: string): string {
  const m = /^https:\/\/www\.bing\.com\/ck\/a\?.*[?&]u=a1([^&]+)/.exec(url)
  if (!m) return url
  try {
    const decoded = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return /^https?:\/\//.test(decoded) ? decoded : url
  } catch {
    return url
  }
}

const STOP = new Set(
  'what when where which while with from that this have does did will would about into than then them they their there these those your best most more much many some show find tell give near last next latest today current'.split(
    ' ',
  ),
)

/** The longer words of the query, for telling a results page that answered from one that did not. */
export function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])].filter((t) => !STOP.has(t))
}

/** Keeps the results that mention at least one of the query's words; an engine that answers with unrelated pages is treated as having no answer. */
export function onTopic(hits: Hit[], query: string): Hit[] {
  const terms = queryTerms(query)
  if (!terms.length) return hits
  return hits.filter((h) => {
    const text = `${h.title} ${h.snippet} ${h.url}`.toLowerCase()
    return terms.some((t) => text.includes(t))
  })
}

let lastLoad = 0

async function searchOnce(query: string, max: number): Promise<SearchReply> {
  const w = hiddenWindow()
  let checked = false
  for (const engine of ENGINES) {
    try {
      // A short gap between searches, the pace of a person, not of a script.
      const wait = lastLoad + 2500 - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      lastLoad = Date.now()
      // A results page may redirect first (Bing does): loading is not waited on as such,
      // the page is read every half second until results or a human check appear.
      void w.loadURL(engine.url(query)).catch(() => undefined)
      let found: { check: boolean; hits: Hit[] } = { check: false, hits: [] }
      const until = Date.now() + 15_000
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 500))
        if (w.webContents.isLoading() && Date.now() < until - 12_000) continue
        found =
          ((await w.webContents.executeJavaScript(engine.read, true).catch((e) => (process.env.AGIS_SEARCH_DEBUG ? console.log('search read failed', engine.name, String(e)) : undefined, null))) as
            typeof found | null) ?? found
        if (found.check || found.hits.length) break
      }
      const { check, hits } = found
      if (check) {
        checked = true
        continue
      }
      const clean = hits
        .map((h) => ({ ...h, url: unwrapBing(h.url) }))
        .filter((h) => h.title.trim().length > 0 && /^https?:\/\//.test(h.url) && !/bing\.com\/(aclick|images\/create)|duckduckgo\.com\/y\.js/.test(h.url))
      const relevant = onTopic(clean, query).slice(0, max)
      if (relevant.length) return { ok: true, output: JSON.stringify({ engine: engine.name, results: relevant }) }
    } catch {
      /* try the next engine */
    }
  }
  return { ok: false, output: checked ? 'The search pages asked for a human check, so the search stopped (AGI-S does not get past those).' : 'The search pages did not load.' }
}

/** One search at a time, so the hidden window is never asked to be on two pages at once. */
export function hiddenSearch(query: string, max = 6): Promise<SearchReply> {
  const run = queue.then(() => searchOnce(query.trim().slice(0, 300), Math.min(10, Math.max(1, max))))
  queue = run.catch(() => undefined).finally(closeLater)
  return run
}

/* ── Read a page, out of sight ─────────────────────────────────────────────
 * The general ability behind web search: open one public page in the hidden window and
 * return what is on it. Which page, what to wait for and which parts to read are data the
 * AGI-S server sends (a URL, CSS selectors, a pattern for "prove you are human" pages), so
 * how AGI-S searches improves with each server release, without a new desktop app.
 * The app runs no code it is sent: the reader below is fixed, and selectors only select.
 */

export type PageRecipe = {
  url: string
  /** CSS selector that means the page is ready (results showed up). */
  waitFor?: string
  /** One item per container: its link, and the text beside it. */
  items?: { container: string; link: string; snippet?: string }
  /** A pattern that marks a "prove you are human" page; when it matches, the read stops. */
  check?: string
  /** Characters of the page's visible text to return as well (0 to 20000). */
  text?: number
  timeoutMs?: number
  /** Least time between two page loads, like a person, not a script. */
  gapMs?: number
}

const PRIVATE = /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[)|\.(local|internal|localhost)$/i

/** Only public http(s) pages: never the PC itself or anything on its local network. */
export function publicUrl(raw: string): URL | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (PRIVATE.test(u.hostname)) return null
    return u
  } catch {
    return null
  }
}

const READER = (r: { waitFor: string; items: PageRecipe['items'] | null; check: string; text: number }) => `(() => {
  const r = ${JSON.stringify(r)}
  const sel = (q, root) => { try { return q ? [...(root || document).querySelectorAll(q)] : [] } catch { return [] } }
  let check = false
  if (r.check) { try { check = new RegExp(r.check, 'i').test(document.title + ' ' + (document.body?.innerText || '').slice(0, 1500)) } catch {} }
  const ready = r.waitFor ? sel(r.waitFor).length > 0 : document.readyState === 'complete'
  const items = r.items ? sel(r.items.container).map((c) => {
    const a = sel(r.items.link, c)[0]
    if (!a) return null
    const s = r.items.snippet ? sel(r.items.snippet, c)[0] : null
    return { title: (a.textContent || '').trim().slice(0, 300), url: a.href || '', snippet: ((s && s.textContent) || '').trim().slice(0, 600) }
  }).filter(Boolean).slice(0, 30) : []
  return { ready, check, title: document.title.slice(0, 300), url: location.href, items, text: r.text ? (document.body?.innerText || '').slice(0, r.text) : '' }
})()`

async function readOnce(recipe: PageRecipe): Promise<SearchReply> {
  const url = publicUrl(String(recipe.url ?? ''))
  if (!url) return { ok: false, output: 'Only public web pages can be read this way.' }
  const w = hiddenWindow()
  const gap = Math.min(10_000, Math.max(1_000, Number(recipe.gapMs) || 2_500))
  const wait = lastLoad + gap - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastLoad = Date.now()
  void w.loadURL(url.toString()).catch(() => undefined)
  const script = READER({
    waitFor: String(recipe.waitFor ?? '').slice(0, 300),
    items: recipe.items && typeof recipe.items.container === 'string' && typeof recipe.items.link === 'string'
      ? { container: recipe.items.container.slice(0, 300), link: recipe.items.link.slice(0, 300), snippet: String(recipe.items.snippet ?? '').slice(0, 300) }
      : null,
    check: String(recipe.check ?? '').slice(0, 300),
    text: Math.min(20_000, Math.max(0, Number(recipe.text) || 0)),
  })
  type Read = { ready: boolean; check: boolean; title: string; url: string; items: Hit[]; text: string }
  let last: Read | null = null
  const until = Date.now() + Math.min(30_000, Math.max(3_000, Number(recipe.timeoutMs) || 15_000))
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500))
    last = ((await w.webContents.executeJavaScript(script, true).catch(() => null)) as Read | null) ?? last
    if (last && (last.check || (last.ready && !w.webContents.isLoading()) || (last.ready && last.items.length))) break
  }
  if (!last) return { ok: false, output: 'The page did not load.' }
  if (last.check) return { ok: false, output: 'The page asked for a human check, so the read stopped (AGI-S does not get past those).' }
  return { ok: true, output: JSON.stringify({ ...last, items: last.items.map((h) => ({ ...h, url: unwrapBing(h.url) })) }) }
}

/** One page at a time, in the same hidden window and at the same pace as searches. */
export function hiddenRead(recipe: PageRecipe): Promise<SearchReply> {
  const run = queue.then(() => readOnce(recipe))
  queue = run.catch(() => undefined).finally(closeLater)
  return run
}
