import type { Page } from 'puppeteer-core'

/**
 * The interaction test (25 Dec 2026): a page that looks finished can still have a button that does
 * nothing or a form that goes nowhere. browser_check used to only look; this clicks.
 *
 * In the page it watches four things around every click: the page changing (any DOM or attribute
 * change), a request leaving (fetch, XHR, beacon), the address changing (navigation, history, hash),
 * and a window or dialog opening. A control after which none of these happen is dead. Errors thrown
 * by the page during the click are caught too. Every form is filled with sample values of the right
 * kind and submitted the same way.
 *
 * Local pages (localhost, 127.0.0.1, file) are tested in full: they are drafts. A live site is tested
 * only when asked, and even then controls that could change real data (pay, delete, send, sign out)
 * are listed but never clicked.
 */

export const INTERACT_SETUP = `(() => {
  if (window.__agisProbe) return true;
  const s = { m: 0, net: 0, open: 0, dialog: 0, nowhere: 0, errors: [] };
  new MutationObserver((list) => { for (const r of list) { if (r.type === 'attributes' && r.attributeName === 'data-agis-probe') continue; s.m++; } })
    .observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  const f = window.fetch; if (f) window.fetch = function () { s.net++; return f.apply(this, arguments); };
  const send = XMLHttpRequest.prototype.send; XMLHttpRequest.prototype.send = function () { s.net++; return send.apply(this, arguments); };
  if (navigator.sendBeacon) { const b = navigator.sendBeacon.bind(navigator); navigator.sendBeacon = function () { s.net++; return b.apply(null, arguments); }; }
  window.open = function () { s.open++; return null; };
  window.alert = function () { s.dialog++; };
  window.confirm = function () { s.dialog++; return true; };
  window.prompt = function () { s.dialog++; return 'test'; };
  const ps = history.pushState, rs = history.replaceState;
  history.pushState = function () { s.open++; return ps.apply(this, arguments); };
  history.replaceState = function () { s.open++; return rs.apply(this, arguments); };
  window.addEventListener('hashchange', () => { s.open++; });
  window.addEventListener('error', (e) => { if (e && e.message) s.errors.push(String(e.message).slice(0, 160)); });
  window.addEventListener('unhandledrejection', (e) => { s.errors.push(String((e && e.reason && (e.reason.message || e.reason)) || 'promise rejected').slice(0, 160)); });
  // A submit the page does not handle itself would leave the page: count it and stop it, so the test can go on.
  window.addEventListener('submit', (e) => { if (!e.defaultPrevented) { const a = e.target && e.target.getAttribute && e.target.getAttribute('action'); if (a && a !== '#') s.open++; else s.nowhere++; e.preventDefault(); } });
  const RISKY = /\\b(delete|remove|pay|payment|buy|checkout|purchase|place order|order now|unsubscribe|log ?out|sign ?out|deactivate|cancel (my )?(subscription|account|plan)|transfer|withdraw)\\b/i;
  const LEAVES = /\\b(log ?out|sign ?out)\\b/i;
  const label = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || el.title || el.getAttribute('name') || el.id || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 60);
  const shown = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 2 && r.height > 2 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled && el.getAttribute('aria-disabled') !== 'true'; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const reset = () => { s.m = 0; s.net = 0; s.open = 0; s.dialog = 0; s.nowhere = 0; s.errors = []; };
  const result = () => ({ changed: s.m > 0, net: s.net, moved: s.open, dialog: s.dialog, nowhere: s.nowhere, errors: s.errors.slice(0, 3) });
  const field = (el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || el.type || 'a field').trim().slice(0, 40);
  window.__agisProbe = {
    list: (local) => {
      const els = [...document.querySelectorAll('button, [role=button], input[type=button], input[type=reset], summary, [onclick], a[href^="#"], a[href^="javascript:"], a:not([href])')]
        .filter((el) => !el.closest('form') || el.type === 'button' || el.getAttribute('type') === 'button' || el.tagName === 'A' || el.tagName === 'SUMMARY');
      const out = []; const seen = new Set();
      for (const el of els) {
        if (!shown(el)) continue;
        const name = label(el); const key = name + '|' + el.tagName;
        if (seen.has(key)) continue; seen.add(key);
        const risky = local ? LEAVES.test(name) : RISKY.test(name);
        el.setAttribute('data-agis-probe', String(out.length));
        out.push({ id: out.length, name, risky });
        if (out.length >= 30) break;
      }
      return out;
    },
    fire: async (id) => {
      const el = document.querySelector('[data-agis-probe="' + id + '"]');
      if (!el) return null;
      reset(); el.click(); await wait(700);
      return result();
    },
    forms: () => [...document.querySelectorAll('form')].filter(shown).slice(0, 5).map((f, i) => {
      f.setAttribute('data-agis-form', String(i));
      const h = f.querySelector('h1,h2,h3,legend'); const b = f.querySelector('[type=submit], button:not([type=button])');
      return { id: i, name: ((h && h.innerText) || f.getAttribute('aria-label') || f.id || (b && label(b)) || 'form ' + (i + 1)).trim().slice(0, 60) };
    }),
    submit: async (id, local) => {
      const f = document.querySelector('[data-agis-form="' + id + '"]');
      if (!f) return null;
      const b = f.querySelector('[type=submit], button:not([type=button])');
      if (!local && b && RISKY.test(label(b))) return { skipped: label(b) };
      for (const el of f.querySelectorAll('input, textarea, select')) {
        if (el.disabled || el.readOnly || el.type === 'hidden') continue;
        const t = (el.type || '').toLowerCase(); const n = (el.name + ' ' + el.id + ' ' + (el.placeholder || '')).toLowerCase();
        if (el.tagName === 'SELECT') { const o = [...el.options].find((o) => o.value && !o.disabled); if (o) el.value = o.value; }
        else if (t === 'checkbox' || t === 'radio') { if (el.required || t === 'radio') el.checked = true; }
        else if (t === 'email' || /mail/.test(n)) el.value = 'test@example.com';
        else if (t === 'tel' || /phone|mobile|tel/.test(n)) el.value = '9876543210';
        else if (t === 'number' || t === 'range') el.value = el.min || '1';
        else if (t === 'date') el.value = '2027-01-15';
        else if (t === 'time') el.value = '10:30';
        else if (t === 'url' || /website|url/.test(n)) el.value = 'https://example.com';
        else if (t === 'password') el.value = 'Test-pass-2027';
        else if (t === 'file' || t === 'submit' || t === 'button' || t === 'image' || t === 'reset') continue;
        else if (!el.value) el.value = el.tagName === 'TEXTAREA' ? 'This is a test message.' : 'Test';
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const bad = [...f.querySelectorAll('input, textarea, select')].filter((el) => el.willValidate && !el.checkValidity()).map((el) => field(el) + ' (' + el.validationMessage.replace(/\\.$/, '') + ')').slice(0, 3);
      reset();
      if (b) b.click(); else if (f.requestSubmit) f.requestSubmit(); else f.submit();
      await wait(1200);
      return Object.assign(result(), { invalid: bad });
    },
  };
  return true;
})()`

export const isLocalPage = (url: string): boolean => /^file:|^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(url)

type Fired = { changed: boolean; net: number; moved: number; dialog: number; nowhere?: number; errors: string[]; invalid?: string[]; skipped?: string }

/** Clicks every control and submits every form. Returns problems (for the report's list) and a one-line summary. */
export async function testControls(p: Page, url: string, local: boolean, budgetMs = 60_000): Promise<{ problems: string[]; summary: string }> {
  const until = Date.now() + budgetMs
  const problems: string[] = []
  const dead: string[] = []
  const notClicked: string[] = []
  let clicked = 0
  let submitted = 0
  // Reloading wipes the page's markers, so they are put back the same way (same order, same numbers).
  const reopen = async () => {
    await p.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 }).catch(() => {})
    await p.evaluate(INTERACT_SETUP).catch(() => {})
    await p.evaluate(`window.__agisProbe.list(${local}); window.__agisProbe.forms()`).catch(() => {})
  }
  const page = (u: string) => u.replace(/#.*$/, '')
  await p.evaluate(INTERACT_SETUP)
  const controls = ((await p.evaluate(`window.__agisProbe.list(${local})`).catch(() => [])) ?? []) as Array<{ id: number; name: string; risky: boolean }>
  for (const c of controls) {
    if (Date.now() > until) break
    if (c.risky) {
      notClicked.push(c.name)
      continue
    }
    const before = p.url()
    let r: Fired | null = null
    try {
      r = (await p.evaluate(`window.__agisProbe.fire(${c.id})`)) as Fired | null
    } catch {
      // The click left the page (a real navigation): it did something.
      clicked++
      await reopen()
      continue
    }
    if (!r) continue
    clicked++
    if (r.errors.length) problems.push(`Clicking "${c.name}" throws an error: ${r.errors[0]}`)
    else if (!r.changed && !r.net && !r.moved && !r.dialog && p.url() === before) dead.push(c.name)
    await p.keyboard.press('Escape').catch(() => {})
    if (page(p.url()) !== page(before)) await reopen()
  }
  if (dead.length) problems.push(`${dead.length > 1 ? 'Buttons that do' : 'A button that does'} nothing when clicked (no change on the page, no request, no navigation): ${dead.map((d) => `"${d}"`).join(', ')}.`)
  const forms = ((await p.evaluate('window.__agisProbe.forms()').catch(() => [])) ?? []) as Array<{ id: number; name: string }>
  for (const f of forms) {
    if (Date.now() > until) break
    let r: Fired | null = null
    try {
      r = (await p.evaluate(`window.__agisProbe.submit(${f.id}, ${local})`)) as Fired | null
    } catch {
      submitted++
      await reopen()
      continue
    }
    if (!r) continue
    if (r.skipped) {
      notClicked.push(`${f.name} (submit: ${r.skipped})`)
      continue
    }
    submitted++
    if (r.errors.length) problems.push(`Submitting the "${f.name}" form throws an error: ${r.errors[0]}`)
    else if (r.invalid?.length) problems.push(`The "${f.name}" form will not accept ordinary sample values: ${r.invalid.join('; ')}.`)
    else if (!r.changed && !r.net && !r.moved && !r.dialog) problems.push(`The "${f.name}" form does nothing when submitted: ${r.nowhere ? 'it has no address to send to and no script, so it only reloads the page' : 'no message, no request, nowhere to go'}.`)
    await reopen()
  }
  const summary =
    `Interaction test: clicked ${clicked} control${clicked === 1 ? '' : 's'} and submitted ${submitted} form${submitted === 1 ? '' : 's'}` +
    (notClicked.length ? `; not clicked because they could change real data: ${notClicked.slice(0, 6).map((n) => `"${n}"`).join(', ')}` : '') +
    (problems.length ? '.' : ', and every one did something.')
  return { problems, summary }
}
