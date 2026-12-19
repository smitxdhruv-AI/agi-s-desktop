import { BrowserWindow, screen } from 'electron'

/**
 * What you see while AGI-S uses your computer: a thin silver outline that
 * breathes around the whole screen, and the AGI-S cursor, a small spark that
 * glides to where it is about to act, leaves a short trail and rings when it
 * clicks. A pill at the top says what it is doing.
 *
 * The window is click-through, never takes focus, and is hidden from screen
 * capture, so AGI-S's own screenshots never include it.
 */

let win: BrowserWindow | null = null
let ready: Promise<void> | null = null
let idle: ReturnType<typeof setTimeout> | undefined

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
@property --a { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
html,body{margin:0;height:100%;overflow:hidden;background:transparent;font-family:"Segoe UI Variable","Segoe UI",system-ui,sans-serif}
#edge{position:fixed;inset:0;border-radius:10px;padding:2.5px;opacity:0;transition:opacity .45s ease;
  background:conic-gradient(from var(--a),#ffffff,#8d8d96 18%,#f4f4f6 34%,#6d6d76 52%,#ffffff 70%,#a8a8b0 86%,#ffffff);
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;
  animation:spin 6s linear infinite}
#glow{position:fixed;inset:0;opacity:0;transition:opacity .45s ease;box-shadow:inset 0 0 28px 2px rgba(230,230,236,.35),inset 0 0 90px rgba(190,190,200,.12)}
body.on #edge,body.on #glow{opacity:1}
@keyframes spin{to{--a:360deg}}
#pill{position:fixed;top:14px;left:50%;transform:translate(-50%,-8px);opacity:0;transition:opacity .35s ease,transform .45s cubic-bezier(.16,1,.3,1);
  display:flex;align-items:center;gap:8px;padding:7px 14px 7px 10px;border-radius:999px;background:rgba(16,16,18,.86);color:#f2f2f4;font-size:12.5px;
  box-shadow:0 0 0 1px rgba(255,255,255,.14),0 8px 30px rgba(0,0,0,.35);white-space:nowrap}
body.on #pill{opacity:1;transform:translate(-50%,0)}
#pill b{font-weight:600;letter-spacing:.01em}
#pill i{font-style:normal;color:#a9a9b2}
#cur{position:fixed;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;opacity:0;transition:opacity .3s ease;will-change:transform}
body.on #cur.seen{opacity:1}
#cur svg{position:absolute;inset:0;filter:drop-shadow(0 0 6px rgba(255,255,255,.9)) drop-shadow(0 0 14px rgba(170,170,185,.7));animation:twinkle 2.4s ease-in-out infinite}
@keyframes twinkle{50%{transform:rotate(45deg) scale(.86)}}
.trail{position:fixed;width:6px;height:6px;margin:-3px 0 0 -3px;border-radius:50%;background:#fff;pointer-events:none;animation:fade .55s ease-out forwards}
@keyframes fade{from{opacity:.75;transform:scale(1)}to{opacity:0;transform:scale(.2)}}
.ring{position:fixed;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;border:1.5px solid rgba(255,255,255,.95);pointer-events:none;animation:ring .6s cubic-bezier(.16,1,.3,1) forwards;box-shadow:0 0 12px rgba(255,255,255,.6)}
@keyframes ring{to{transform:scale(5.5);opacity:0}}
@media (prefers-reduced-motion:reduce){#edge,#cur svg{animation:none}}
</style></head><body>
<div id="glow"></div><div id="edge"></div>
<div id="pill"><svg width="14" height="14" viewBox="0 0 24 24"><path d="M12 0 L14.2 9.8 L24 12 L14.2 14.2 L12 24 L9.8 14.2 L0 12 L9.8 9.8 Z" fill="#fff"/></svg><b>AGI-S</b><i id="what">is using your computer</i></div>
<div id="cur"><svg viewBox="0 0 24 24"><path d="M12 0 L14.2 9.8 L24 12 L14.2 14.2 L12 24 L9.8 14.2 L0 12 L9.8 9.8 Z" fill="#fff"/></svg></div>
<script>
const cur=document.getElementById('cur'),what=document.getElementById('what');let x=innerWidth/2,y=innerHeight/2,raf=0;
function place(nx,ny){cur.style.transform='translate('+nx+'px,'+ny+'px)'}
place(x,y);
function glide(tx,ty,done){cancelAnimationFrame(raf);const sx=x,sy=y,t0=performance.now(),d=Math.min(520,180+Math.hypot(tx-sx,ty-sy)*.35);let last=0;
  const step=n=>{const k=Math.min(1,(n-t0)/d),e=1-Math.pow(1-k,3);x=sx+(tx-sx)*e;y=sy+(ty-sy)*e;place(x,y);
    if(n-last>28&&k<1){last=n;const t=document.createElement('div');t.className='trail';t.style.left=x+'px';t.style.top=y+'px';document.body.appendChild(t);setTimeout(()=>t.remove(),600)}
    if(k<1)raf=requestAnimationFrame(step);else done&&done()};raf=requestAnimationFrame(step)}
window.agis=m=>{
  if(m.off){document.body.classList.remove('on');return}
  document.body.classList.add('on');if(m.label)what.textContent=m.label;
  if(typeof m.x==='number'){cur.classList.add('seen');glide(m.x,m.y,()=>{if(m.click){const r=document.createElement('div');r.className='ring';r.style.left=x+'px';r.style.top=y+'px';document.body.appendChild(r);setTimeout(()=>r.remove(),700)}})}
};
</script></body></html>`

function ensure(): Promise<void> {
  if (win && !win.isDestroyed() && ready) return ready
  const d = screen.getPrimaryDisplay()
  win = new BrowserWindow({
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true)
  // Kept out of screenshots, so the agent never sees its own outline or cursor.
  win.setContentProtection(true)
  win.setVisibleOnAllWorkspaces(true)
  ready = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HTML)}`).then(() => {})
  win.on('closed', () => {
    win = null
    ready = null
  })
  return ready
}

const LABELS: Record<string, string> = {
  device_screen: 'is looking at your screen',
  device_click: 'is clicking',
  device_type: 'is typing',
  device_key: 'is pressing keys',
  device_scroll: 'is scrolling',
  device_drag: 'is dragging',
  device_ui_act: 'is using an app',
  device_window: 'is arranging windows',
  device_open: 'is opening an app',
}

/** Tools that act on the screen itself. */
export function isScreenTool(name: string): boolean {
  return name in LABELS
}

/**
 * Shows the outline and moves the cursor before a screen action. x, y are the
 * physical screen pixels the agent uses; the overlay works in window units.
 */
export async function overlayBefore(name: string, args: Record<string, unknown>): Promise<void> {
  try {
    await ensure()
    if (!win || win.isDestroyed()) return
    if (!win.isVisible()) win.showInactive()
    clearTimeout(idle)
    const d = screen.getPrimaryDisplay()
    const msg: Record<string, unknown> = { label: LABELS[name] ?? (name.startsWith('browser_') ? 'is using the browser' : 'is using your computer') }
    const px = Number(args.x)
    const py = Number(args.y)
    if (Number.isFinite(px) && Number.isFinite(py)) {
      msg.x = px / d.scaleFactor
      msg.y = py / d.scaleFactor
      msg.click = name === 'device_click'
    }
    await win.webContents.executeJavaScript(`window.agis(${JSON.stringify(msg)})`, true)
    // Let the cursor arrive before the real click happens.
    if (msg.x !== undefined) await new Promise((r) => setTimeout(r, 380))
  } catch {
    /* the overlay is decoration; the action goes ahead regardless */
  }
}

/** Fades the outline once the agent has stopped using the screen for a moment. */
export function overlayAfter(): void {
  clearTimeout(idle)
  idle = setTimeout(() => {
    if (!win || win.isDestroyed()) return
    void win.webContents.executeJavaScript('window.agis({off:true})', true).catch(() => {})
    setTimeout(() => win && !win.isDestroyed() && win.hide(), 500)
    // A whole-screen window costs real memory on an 8 GB laptop: closed once the agent has left the screen alone for a while.
    idle = setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isVisible()) win.destroy()
    }, 2 * 60_000)
  }, 3500)
}
