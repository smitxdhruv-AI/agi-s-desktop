import { BrowserWindow } from 'electron'

/**
 * Numbered marks on a screenshot ("set of marks").
 *
 * The model reads screenshots well but is poor at naming exact pixels: in a
 * real run it aimed at Paint's blue swatch and clicked 800 px away. Drawing a
 * numbered box on every control it can use lets it say "click mark 14"; the
 * box's real centre comes from Windows UI Automation, so the click lands.
 */

export interface Mark {
  n: number
  /** Box in physical screen pixels. */
  x: number
  y: number
  w: number
  h: number
}

/** Reads "[12] Button | Blue | 1183,198 | box 1170,185 26x26" lines. */
export function parseMarks(tree: string): Mark[] {
  const out: Mark[] = []
  for (const m of tree.matchAll(/^\[(\d+)\][^\n]*\| box (-?\d+),(-?\d+) (\d+)x(\d+)\s*$/gm)) {
    out.push({ n: Number(m[1]), x: Number(m[2]), y: Number(m[3]), w: Number(m[4]), h: Number(m[5]) })
  }
  return out
}

let painter: BrowserWindow | null = null
let ready: Promise<void> | null = null

function ensure(): Promise<void> {
  if (painter && !painter.isDestroyed() && ready) return ready
  painter = new BrowserWindow({
    show: false,
    width: 200,
    height: 200,
    focusable: false,
    skipTaskbar: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  painter.on('closed', () => {
    painter = null
    ready = null
  })
  ready = painter.loadURL('data:text/html;charset=utf-8,<!doctype html><title>marks</title>').then(() => {})
  return ready
}

/* Runs inside the hidden page: draws each box and its number, returns base64 JPEG. */
const DRAW = `async (src, marks, k) => {
  const img = new Image()
  img.src = (src.startsWith('/9j/') ? 'data:image/jpeg;base64,' : 'data:image/png;base64,') + src
  await img.decode()
  const c = document.createElement('canvas')
  c.width = img.width; c.height = img.height
  const g = c.getContext('2d')
  g.drawImage(img, 0, 0)
  const colours = ['#ff2d55', '#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#64d2ff']
  g.font = 'bold 12px Segoe UI, Arial, sans-serif'
  g.textBaseline = 'top'
  const big = (m) => m.w * m.h * k * k > 160000
  for (const m of marks) {
    const x = m.x * k, y = m.y * k, w = m.w * k, h = m.h * k
    const col = colours[m.n % colours.length]
    g.lineWidth = big(m) ? 2 : 1.5
    g.strokeStyle = col
    g.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, h - 1))
    const label = String(m.n)
    const tw = g.measureText(label).width + 6
    // Big areas (a canvas, a page) get the label inside their corner so it does not cover neighbours.
    const lx = Math.max(0, Math.min(c.width - tw, x))
    const ly = big(m) ? y + 2 : Math.max(0, y - 15)
    g.fillStyle = col
    g.fillRect(lx, ly, tw, 15)
    g.fillStyle = '#fff'
    g.fillText(label, lx + 3, ly + 1.5)
  }
  return c.toDataURL('image/jpeg', 0.82).split(',')[1]
}`

/**
 * Draws the marks on a screenshot (JPEG or PNG) that was scaled by k from the physical screen.
 * Returns the original image if anything goes wrong: marks help, they are not required.
 */
export async function drawMarks(pngBase64: string, marks: Mark[], k: number): Promise<string> {
  if (!marks.length) return pngBase64
  try {
    await ensure()
    if (!painter || painter.isDestroyed()) return pngBase64
    // Mark 0 is the whole window: its outline adds nothing to the picture.
    const shown = marks.filter((m) => m.n > 0)
    const out = await painter.webContents.executeJavaScript(`(${DRAW})(${JSON.stringify(pngBase64)}, ${JSON.stringify(shown)}, ${k})`, true)
    return typeof out === 'string' && out.length > 100 ? out : pngBase64
  } catch {
    return pngBase64
  } finally {
    closeLater()
  }
}

let idle: ReturnType<typeof setTimeout> | undefined
/** The hidden painter is a whole browser page: closed after two quiet minutes so it uses no memory between tasks. */
function closeLater(): void {
  clearTimeout(idle)
  idle = setTimeout(() => {
    if (painter && !painter.isDestroyed()) painter.destroy()
    painter = null
    ready = null
  }, 2 * 60_000)
  idle.unref?.()
}
