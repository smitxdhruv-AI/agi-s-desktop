/**
 * browser_check: a page tested the way a careful person would before handing
 * it over, at one screen width. Facts are measured in the page itself (not
 * guessed from a picture): errors, overflow, broken images, unreadable text,
 * small tap targets, low contrast, missing basics. The screenshot goes back to
 * the agent for the design judgement only it can make.
 *
 * Runs in the page; returns plain data. Kept dependency-free on purpose.
 */
export const PAGE_CHECK = `(() => {
  const vw = document.documentElement.clientWidth
  const out = { title: document.title || '', lang: document.documentElement.lang || '', viewportMeta: !!document.querySelector('meta[name=viewport]'),
    h1: document.querySelectorAll('h1').length, height: document.documentElement.scrollHeight, overflow: [], brokenImages: [], noAlt: 0,
    smallText: 0, smallTargets: [], lowContrast: [], emptyLinks: 0, unnamedButtons: 0, deadAnchors: [], placeholders: [], repeatedOptions: [] }
  const label = (el) => {
    const t = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
    const id = el.id ? '#' + el.id : ''
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : ''
    return el.tagName.toLowerCase() + id + cls + (t ? ' "' + t + '"' : '')
  }
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05 }
  // Wider than the screen: the commonest phone bug.
  if (document.documentElement.scrollWidth > vw + 1) {
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect()
      if (r.right > vw + 1 && r.width > 0 && visible(el) && getComputedStyle(el).position !== 'fixed') out.overflow.push(label(el) + ' right edge ' + Math.round(r.right) + 'px')
      if (out.overflow.length >= 6) break
    }
  }
  for (const img of document.images) {
    if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) out.brokenImages.push((img.getAttribute('src') || '').slice(0, 120))
    if (!img.hasAttribute('alt')) out.noAlt++
  }
  const lum = (c) => { const m = c.match(/[\\d.]+/g); if (!m) return null; const [r, g, b, a] = m.map(Number); if (a !== undefined && a < 0.9) return null
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage && s.backgroundImage !== 'none') return null; const l = lum(s.backgroundColor); if (l !== null) return l } return lum('rgb(255,255,255)') }
  let textChecked = 0
  for (const el of document.body.querySelectorAll('p,span,a,li,button,label,h1,h2,h3,h4,h5,h6,td,th,small,strong,em,div')) {
    if (textChecked > 400) break
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1)
    if (!own || !visible(el)) continue
    textChecked++
    const s = getComputedStyle(el)
    const size = parseFloat(s.fontSize)
    if (size < 12) out.smallText++
    const fg = lum(s.color), bg = bgOf(el)
    if (fg !== null && bg !== null) {
      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)
      const large = size >= 24 || (size >= 18.6 && Number(s.fontWeight) >= 700)
      if (ratio < (large ? 3 : 4.5) && out.lowContrast.length < 6) out.lowContrast.push(label(el) + ' ratio ' + ratio.toFixed(2))
    }
  }
  for (const el of document.querySelectorAll('a,button,[role=button],input,select,textarea')) {
    if (!visible(el)) continue
    const r = el.getBoundingClientRect()
    // Hidden skip links and links inside a sentence are exempt (WCAG 2.5.8).
    const inSentence = getComputedStyle(el).display === 'inline' && el.closest('p,li,td,dd,blockquote,figcaption')
    if (vw < 600 && r.width > 2 && r.height > 2 && !inSentence && (r.width < 40 || r.height < 40) && out.smallTargets.length < 6) out.smallTargets.push(label(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height))
    if (el.tagName === 'A' && (!el.getAttribute('href') || el.getAttribute('href') === '#')) out.emptyLinks++
    if ((el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') && !(el.innerText || '').trim() && !el.getAttribute('aria-label') && !el.getAttribute('title')) out.unnamedButtons++
  }
  // Dead ends: an in-page link to a section that does not exist goes nowhere.
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    const id = decodeURIComponent((a.getAttribute('href') || '').slice(1))
    if (id && id !== 'top' && !document.getElementById(id) && !document.getElementsByName(id).length && out.deadAnchors.length < 8) out.deadAnchors.push(label(a) + ' -> #' + id)
  }
  // Unfinished content left in the page.
  const body = document.body.innerText || ''
  for (const re of [/lorem ipsum/i, /\[(your|insert|add|company|name|placeholder)[^\]]{0,30}\]/i, /\bTODO\b/, /example\.com/i, /\b(555[- ]\d{4}|123[- ]456[- ]7890)\b/, /John Doe|Jane Doe/]) {
    const m = body.match(re)
    if (m && out.placeholders.length < 6) out.placeholders.push(m[0])
  }
  // A list filled twice by the app's own code: the same choice appearing more than once in one select.
  for (const sel of document.querySelectorAll('select')) {
    const seen = new Set()
    for (const o of sel.options) {
      const t = (o.textContent || '').trim()
      if (t && seen.has(t)) { if (out.repeatedOptions.length < 4) out.repeatedOptions.push(label(sel) + ' repeats "' + t + '"'); break }
      seen.add(t)
    }
  }
  return out
})()`

export interface PageFacts {
  title: string
  lang: string
  viewportMeta: boolean
  h1: number
  height: number
  overflow: string[]
  brokenImages: string[]
  noAlt: number
  smallText: number
  smallTargets: string[]
  lowContrast: string[]
  emptyLinks: number
  unnamedButtons: number
  deadAnchors: string[]
  placeholders: string[]
  repeatedOptions?: string[]
}

/** The report the agent reads: problems first, each one something it can fix. */
export function describeFacts(url: string, width: number, status: number | undefined, loadMs: number, f: PageFacts, errors: string[], tried?: { problems: string[]; summary: string }): string {
  const problems: string[] = [...(tried?.problems ?? [])]
  if (status && status >= 400) problems.push(`The page answered HTTP ${status}.`)
  for (const e of errors.slice(0, 8)) problems.push(`Console/network: ${e.slice(0, 200)}`)
  if (f.overflow.length) problems.push(`Wider than the ${width}px screen (sideways scrolling) because of: ${f.overflow.join('; ')}.`)
  if (f.brokenImages.length) problems.push(`Broken images: ${f.brokenImages.join(', ')}.`)
  if (f.lowContrast.length) problems.push(`Text too faint to read (contrast below WCAG AA): ${f.lowContrast.join('; ')}.`)
  if (f.smallTargets.length) problems.push(`Tap targets smaller than 40px on a phone: ${f.smallTargets.join('; ')}.`)
  if (f.smallText) problems.push(`${f.smallText} text element(s) under 12px.`)
  if (!f.viewportMeta) problems.push('No <meta name="viewport">: phones will show a zoomed-out desktop page.')
  if (!f.title) problems.push('No <title>.')
  if (f.h1 !== 1) problems.push(`${f.h1} <h1> elements (one is expected).`)
  if (f.noAlt) problems.push(`${f.noAlt} image(s) without alt text.`)
  if (f.emptyLinks) problems.push(`${f.emptyLinks} link(s) that go nowhere (href missing or "#").`)
  if (f.deadAnchors?.length) problems.push(`Links to sections that do not exist: ${f.deadAnchors.join('; ')}.`)
  if (f.placeholders?.length) problems.push(`Unfinished placeholder content: ${f.placeholders.join(', ')}.`)
  if (f.repeatedOptions?.length) problems.push(`Choices listed twice (the list is filled more than once): ${f.repeatedOptions.join('; ')}.`)
  if (f.unnamedButtons) problems.push(`${f.unnamedButtons} button(s) with no text or label.`)
  if (loadMs > 4000) problems.push(`Slow: ${(loadMs / 1000).toFixed(1)} s to load.`)
  return (
    `Checked ${url} at ${width}px wide (page ${f.height}px tall, loaded in ${(loadMs / 1000).toFixed(1)} s, title "${f.title.slice(0, 80)}").\n` +
    (tried ? `${tried.summary}\n` : '') +
    (problems.length ? `PROBLEMS MEASURED (${problems.length}):\n${problems.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : 'No measured problems: no errors, no overflow, images load, text is readable.') +
    '\n\nThe screenshot follows. Judge it as a demanding design lead would, against this bar, and fix whatever falls short:\n' +
    '- Made for this subject: its palette, type, imagery and words come from the business and its customers, not a template. A stranger could tell what it is and who it is for within five seconds.\n' +
    '- One clear visual idea carried through, and one memorable element; everything else quiet and consistent.\n' +
    '- Not the generic AI look: no purple-blue gradient hero, no row of three identical icon cards, no emoji as icons, no "Welcome to X" or "Unlock the power of" copy, no invented stats, testimonials or logos.\n' +
    '- Hierarchy and rhythm: one obvious headline, a clear type scale, consistent spacing, aligned edges, comfortable line length.\n' +
    '- Complete: real content, real contact routes, every link, button and form leads somewhere and works, nothing left as a placeholder.\n' +
    '- On a phone: nothing cut off or crowded, tap targets large, the main action reachable without hunting.'
  )
}
