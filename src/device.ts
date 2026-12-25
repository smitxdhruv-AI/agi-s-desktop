import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { app, clipboard, desktopCapturer, nativeImage, Notification, screen, shell } from 'electron'
import { forTask, runBrowserCall } from './browser'
import { namedForDeletion } from './doomed'
import { hiddenRead, hiddenSearch, type PageRecipe } from './search'
import { codeMap } from './codemap'
import { checkCode } from './codecheck'
import { Printout } from './printout'
import { drawMarks, parseMarks } from './marks'

/**
 * The device host: runs the agent's device_* calls on this computer.
 *
 * Rules enforced here, on the user's machine, whatever the server asks:
 *  - Files and shell commands only inside folders the user granted — or
 *    anywhere, once the user turns on Full PC access (a native dialog in the
 *    main process confirms it; a web page cannot switch it on by itself).
 *  - Paths are resolved to their real location first, so a link inside a
 *    granted folder cannot reach outside it.
 *  - Typing is refused when the focused field is a password field.
 *  - Every action is announced to the window (the "AGI-S is working" bar) and
 *    Ctrl+Alt+Esc stops the task at once.
 *
 * Approval of each action happens in the app before a call reaches here; this
 * layer is the second lock, not the first.
 */

export type Reply = { ok: boolean; output: string; image?: string; uploads?: Array<{ path: string; base64: string }> }

const GRANTS_FILE = () => path.join(app.getPath('userData'), 'granted-folders.json')
const isWin = process.platform === 'win32'
const norm = (p: string) => (isWin ? p.toLowerCase() : p)

export async function loadGrants(): Promise<string[]> {
  try {
    const list = JSON.parse(await readFile(GRANTS_FILE(), 'utf8'))
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}

export async function addGrant(folder: string): Promise<string[]> {
  const real = await realpath(folder)
  const list = await loadGrants()
  if (!list.some((g) => norm(g) === norm(real))) list.push(real)
  await mkdir(path.dirname(GRANTS_FILE()), { recursive: true })
  await writeFile(GRANTS_FILE(), JSON.stringify(list, null, 2))
  return list
}

export async function removeGrant(folder: string): Promise<string[]> {
  const list = (await loadGrants()).filter((g) => norm(g) !== norm(folder))
  await writeFile(GRANTS_FILE(), JSON.stringify(list, null, 2))
  return list
}

/**
 * AGI-S's own workspace on the PC: a folder in the person's home that it may
 * always use, with or without Full access, for downloads, builds, scripts and
 * scratch work. Background work happens here, out of the way of the person's
 * own files, and nothing outside it is touched unless they granted it.
 */
export const workspaceDir = (): string => path.join(app.getPath('home'), 'AGI-S Workspace')
async function ensureWorkspace(): Promise<string> {
  const dir = workspaceDir()
  await mkdir(dir, { recursive: true })
  return realpath(dir)
}

/* ── Full PC access ──────────────────────────────────────────────────────── */

const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json')
let fullAccess: boolean | null = null

export async function getFullAccess(): Promise<boolean> {
  if (fullAccess === null) {
    try {
      fullAccess = JSON.parse(await readFile(SETTINGS_FILE(), 'utf8'))?.fullAccess === true
    } catch {
      fullAccess = false
    }
  }
  return fullAccess
}

/** Only the main process calls this, after the user confirmed in a native dialog. */
export async function setFullAccess(on: boolean): Promise<boolean> {
  fullAccess = on
  await mkdir(path.dirname(SETTINGS_FILE()), { recursive: true })
  await writeFile(SETTINGS_FILE(), JSON.stringify({ fullAccess: on }, null, 2))
  return on
}

class Denied extends Error {}

/** Real path inside a granted folder, or throws. Missing files are checked by their nearest existing parent. */
async function guard(p: unknown, mustExist = true): Promise<string> {
  const full = await getFullAccess()
  // A command with no folder runs in AGI-S's own workspace, out of the way of the person's files.
  if (typeof p !== 'string' || !p.trim()) return ensureWorkspace()
  // People say "Desktop\\report.xlsx" or "~/Documents": a path that is not absolute is read from the home folder.
  const raw = p.trim().replace(/^~(?=$|[\\/])/, app.getPath('home'))
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(app.getPath('home'), raw)
  // The workspace is always allowed, so background work never needs a folder grant first.
  const grants = [...(await loadGrants()), await ensureWorkspace()]
  let probe = target
  let real: string | null = null
  for (;;) {
    real = await realpath(probe).catch(() => null)
    if (real) break
    if (mustExist && probe === target) throw new Denied(`no such file or folder: ${target}`)
    const up = path.dirname(probe)
    if (up === probe) break
    probe = up
  }
  if (!real) throw new Denied('path does not exist')
  const resolved = probe === target ? real : path.join(real, path.relative(probe, target))
  if (full) return resolved
  const inside = grants.some((g) => norm(resolved) === norm(g) || norm(resolved).startsWith(norm(g) + path.sep))
  if (!inside) throw new Denied(`${target} is outside the folders granted to AGI-S: ${grants.join(', ')}. The user can add it, or turn on Full PC access.`)
  return resolved
}

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…[${s.length - n} characters cut]` : s)

/* ── Files and shell ─────────────────────────────────────────────────────── */

async function listDir(args: Record<string, unknown>): Promise<Reply> {
  if (!args.path) {
    if (await getFullAccess()) {
      const home = app.getPath('home')
      const drives = isWin ? (await powershell('(Get-PSDrive -PSProvider FileSystem).Root -join "`n"').catch(() => '')).trim() : '/'
      return { ok: true, output: `Full PC access is on: any folder can be used.\nAGI-S workspace (for downloads, builds and scratch work): ${await ensureWorkspace()}\nHome: ${home}\nDesktop: ${app.getPath('desktop')}\nDocuments: ${app.getPath('documents')}\nDownloads: ${app.getPath('downloads')}\nDrives:\n${drives}` }
    }
    const grants = await loadGrants()
    return { ok: true, output: `AGI-S workspace (always yours to use): ${await ensureWorkspace()}\n${grants.length ? `Granted folders:\n${grants.join('\n')}` : 'No other folders granted yet.'}` }
  }
  const dir = await guard(args.path)
  const names = (await readdir(dir)).slice(0, 500)
  const lines = await Promise.all(
    names.map(async (n) => {
      const st = await stat(path.join(dir, n)).catch(() => null)
      return st ? `${st.isDirectory() ? 'dir ' : 'file'}  ${n}${st.isFile() ? `  ${st.size} B` : ''}` : `?     ${n}`
    }),
  )
  return { ok: true, output: `${dir}\n${lines.join('\n') || '(empty)'}` }
}

async function readText(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path)
  const st = await stat(file)
  if (st.size > 5 * 1024 * 1024) return { ok: false, output: 'File is larger than 5 MB; read it with a shell command instead.' }
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/)
  const a = Math.max(1, Number(args.start_line ?? 1))
  const b = Math.min(lines.length, Number(args.end_line ?? lines.length))
  return { ok: true, output: cap(`${file} (lines ${a}-${b} of ${lines.length})\n` + lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(5)}  ${l}`).join('\n'), 60_000) }
}

/** A file's bytes, a piece at a time, so a task can work on it with code instead of reading it out word by word. */
async function readBinary(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path)
  const st = await stat(file)
  if (!st.isFile()) return { ok: false, output: `${file} is a folder, not a file.` }
  const from = Math.max(0, Math.floor(Number(args.offset) || 0))
  const want = Math.min(4 * 1024 * 1024, Math.max(1, Math.floor(Number(args.length) || 3 * 1024 * 1024)), Math.max(0, st.size - from))
  const out = Buffer.alloc(want)
  const handle = await open(file, 'r')
  try {
    const { bytesRead } = want ? await handle.read(out, 0, want, from) : { bytesRead: 0 }
    return { ok: true, output: `${file}: bytes ${from}-${from + bytesRead} of ${st.size} bytes`, uploads: [{ path: path.basename(file), base64: out.subarray(0, bytesRead).toString('base64') }] }
  } finally {
    await handle.close()
  }
}

/* ── Checkpoints: every file AGI-S changes can be put back ───────────────── */

/** `task` ties a change to the AGI-S task that made it, for Rewind. `dir` marks a folder AGI-S created. */
type Checkpoint = { path: string; backup: string | null; at: number; task?: string; dir?: boolean; command?: string }

/** Which task the current call belongs to (calls from several tasks can run at once). */
const taskScope = new AsyncLocalStorage<string>()
const CHECKPOINT_DIR = () => path.join(app.getPath('userData'), 'checkpoints')
const CHECKPOINT_LOG = () => path.join(CHECKPOINT_DIR(), 'log.json')

async function readLog(): Promise<Checkpoint[]> {
  try {
    return JSON.parse(await readFile(CHECKPOINT_LOG(), 'utf8')) as Checkpoint[]
  } catch {
    return []
  }
}

/**
 * Saves what a file looked like before AGI-S touches it (or notes that it did
 * not exist), so the change can be undone from the session panel or by the
 * agent. Large files (>25 MB) are not copied; the last 400 checkpoints are kept.
 */
async function checkpoint(file: string): Promise<void> {
  await mkdir(CHECKPOINT_DIR(), { recursive: true })
  const st = await stat(file).catch(() => null)
  let backup: string | null = null
  if (st?.isFile()) {
    if (st.size > 25 * 1024 * 1024) return
    backup = path.join(CHECKPOINT_DIR(), `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${path.basename(file)}`)
    await writeFile(backup, await readFile(file))
  }
  // Folders this write will create, so Rewind can take them away again.
  const created: Checkpoint[] = []
  const task = taskScope.getStore()
  for (let dir = path.dirname(file); dir && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (await stat(dir).catch(() => null)) break
    created.unshift({ path: dir, backup: null, at: Date.now(), task, dir: true })
  }
  await appendLog([...created, { path: file, backup, at: Date.now(), task }])
}

const LOG_LIMIT = 800

async function appendLog(entries: Checkpoint[]): Promise<void> {
  const log = [...(await readLog()), ...entries]
  const keep = log.slice(-LOG_LIMIT)
  for (const old of log.slice(0, -LOG_LIMIT)) if (old.backup) await rm(old.backup, { force: true }).catch(() => {})
  await writeFile(CHECKPOINT_LOG(), JSON.stringify(keep))
}

/* ── Assistant pack: speak, notify, know the machine, control media and power ── */

const winOnly = (what: string): Reply => ({ ok: false, output: `${what} is not available on this system.` })
const isMac = process.platform === 'darwin'

/** Runs a program with arguments (never through a shell) and returns what it printed. */
function run(cmd: string, argv: string[], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { windowsHide: true })
    let out = ''
    let err = ''
    const t = setTimeout(() => p.kill(), timeoutMs)
    p.stdout.on('data', (d) => (out += String(d)))
    p.stderr.on('data', (d) => (err += String(d)))
    p.on('error', (e) => {
      clearTimeout(t)
      reject(e)
    })
    p.on('close', (code) => {
      clearTimeout(t)
      if (code === 0) resolve(out.trim())
      else reject(new Error(err.trim() || `${cmd} exited with ${code}`))
    })
  })
}

/** macOS and Linux: the machine at a glance from Node itself, plus the disk. */
async function systemInfoUnix(): Promise<Reply> {
  const os = await import('node:os')
  const gb = (n: number) => (n / 1024 ** 3).toFixed(1)
  const cpu = os.cpus()[0]?.model?.trim() ?? 'unknown CPU'
  const lines = [
    `Computer: ${os.hostname()}  |  ${isMac ? 'macOS' : 'Linux'} ${os.release()}`,
    `CPU: ${cpu} × ${os.cpus().length}  load ${os.loadavg()[0].toFixed(2)}`,
    `Memory: ${gb(os.totalmem() - os.freemem())} of ${gb(os.totalmem())} GB used`,
    `Up for: ${Math.round(os.uptime() / 3600)} hours`,
  ]
  const disk = await run('df', ['-h', os.homedir()]).catch(() => '')
  if (disk) lines.push(`Disk:\n${disk}`)
  if (isMac) {
    const batt = await run('pmset', ['-g', 'batt']).catch(() => '')
    if (batt) lines.push(`Battery: ${batt.split('\n').slice(1).join(' ').trim()}`)
  }
  const top = await run('ps', ['-A', '-o', 'rss=,comm=', '-m']).catch(() => run('ps', ['-eo', 'rss=,comm=', '--sort=-rss']).catch(() => ''))
  if (top)
    lines.push(
      'Heaviest apps (memory):',
      ...top
        .split('\n')
        .slice(0, 6)
        .map((l) => {
          const [kb, ...name] = l.trim().split(/\s+/)
          return `  ${path.basename(name.join(' '))} ${Math.round(Number(kb) / 1024)} MB`
        }),
    )
  return { ok: true, output: lines.join('\n') }
}

/** macOS and Linux: installed apps by name; open one with device_open. */
async function installedAppsUnix(q: string): Promise<Reply> {
  const os = await import('node:os')
  const dirs = isMac
    ? ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')]
    : ['/usr/share/applications', path.join(os.homedir(), '.local/share/applications'), '/var/lib/flatpak/exports/share/applications']
  const names = new Set<string>()
  for (const d of dirs) {
    const items = await readdir(d).catch(() => [] as string[])
    for (const i of items) {
      if (isMac && i.endsWith('.app')) names.add(i.slice(0, -4))
      else if (!isMac && i.endsWith('.desktop')) names.add(i.slice(0, -8))
    }
  }
  const list = [...names].filter((n) => n.toLowerCase().includes(q.toLowerCase())).sort().slice(0, 80)
  return { ok: true, output: list.length ? `APP (open with device_open, target = the name)\n${list.join('\n')}` : `No installed app matches "${q}".` }
}
const psQuote = (t: string) => `'${t.replace(/'/g, "''")}'`

/** Says text aloud through the PC's speakers (Windows speech). */
async function speak(args: Record<string, unknown>): Promise<Reply> {
  const text = String(args.text ?? '').replace(/[\r\n]+/g, ' ').slice(0, 1_200)
  if (!text.trim()) return { ok: false, output: 'Nothing to say.' }
  if (!isWin) {
    try {
      if (isMac) await run('say', [text], 90_000)
      else await run('spd-say', ['-w', text], 90_000).catch(() => run('espeak', [text], 90_000))
      return { ok: true, output: `Said aloud: ${text.slice(0, 120)}` }
    } catch {
      return winOnly('Speaking')
    }
  }
  await powershell(`Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = 1; $s.Speak(${psQuote(text)})`, 90_000)
  return { ok: true, output: `Said aloud: ${text.slice(0, 120)}` }
}

/** The machine at a glance: CPU, memory, disks, battery, network, uptime, the heaviest processes. */
async function systemInfo(): Promise<Reply> {
  if (!isWin) return systemInfoUnix()
  const out = await powershell(
    [
      '$os = Get-CimInstance Win32_OperatingSystem; $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1',
      '"PC: $env:COMPUTERNAME  |  $($os.Caption) $($os.Version)"',
      '"CPU: $($cpu.Name.Trim())  load $($cpu.LoadPercentage)%"',
      '"Memory: $([math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory)/1MB,1)) of $([math]::Round($os.TotalVisibleMemorySize/1MB,1)) GB used"',
      'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { "Disk $($_.DeviceID) $([math]::Round($_.FreeSpace/1GB,1)) GB free of $([math]::Round($_.Size/1GB,1)) GB" }',
      '$b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue; if ($b) { "Battery: $($b.EstimatedChargeRemaining)% $(if ($b.BatteryStatus -eq 2) {\'(charging)\'} else {\'(on battery)\'})" }',
      '$n = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -First 1; if ($n) { "Network: $($n.Name) ($($n.IPv4Connectivity))" } else { "Network: offline" }',
      '"Up since: $($os.LastBootUpTime)"',
      '"Heaviest apps (memory):"; Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 6 | ForEach-Object { "  $($_.ProcessName) $([math]::Round($_.WorkingSet64/1MB)) MB" }',
    ].join('; '),
    30_000,
  )
  return { ok: true, output: out || '(no information returned)' }
}

/** Apps installed on this PC (Start menu), optionally filtered by name; open one with device_open. */
async function installedApps(args: Record<string, unknown>): Promise<Reply> {
  const q = String(args.query ?? '').replace(/[^\w .+\-]/g, '').slice(0, 40)
  if (!isWin) return installedAppsUnix(q)
  const out = await powershell(`Get-StartApps | Where-Object { $_.Name -like ${psQuote(`*${q}*`)} } | Sort-Object Name | Select-Object -First 80 | ForEach-Object { "$($_.Name) | $($_.AppID)" }`, 30_000)
  return { ok: true, output: out ? `APP | ID (open with device_open, target "shell:AppsFolder\\<ID>")\n${out}` : `No installed app matches "${q}".` }
}

const MEDIA: Record<string, number> = { play_pause: 0xb3, next: 0xb0, previous: 0xb1, stop: 0xb2, volume_up: 0xaf, volume_down: 0xae, mute: 0xad }

/** Media and volume keys: whatever is playing, in any app. */
async function mediaKey(args: Record<string, unknown>): Promise<Reply> {
  const action = String(args.action ?? '')
  const vk = MEDIA[action]
  if (!vk) return { ok: false, output: `action must be one of: ${Object.keys(MEDIA).join(', ')}` }
  const times = Math.min(Math.max(Math.round(Number(args.times ?? 1)) || 1, 1), 50)
  if (!isWin) {
    try {
      const step = action === 'volume_up' ? 6 * times : action === 'volume_down' ? -6 * times : 0
      if (isMac) {
        if (step) await run('osascript', ['-e', `set volume output volume ((output volume of (get volume settings)) + ${step})`])
        else if (action === 'mute') await run('osascript', ['-e', 'set volume output muted not (output muted of (get volume settings))'])
        else await run('osascript', ['-e', `tell application "System Events" to key code ${{ play_pause: 49, next: 124, previous: 123, stop: 49 }[action] ?? 49}`])
      } else {
        if (step) await run('pactl', ['set-sink-volume', '@DEFAULT_SINK@', `${step > 0 ? '+' : ''}${step}%`])
        else if (action === 'mute') await run('pactl', ['set-sink-mute', '@DEFAULT_SINK@', 'toggle'])
        else await run('playerctl', [{ play_pause: 'play-pause', next: 'next', previous: 'previous', stop: 'stop' }[action] ?? 'play-pause'])
      }
      return { ok: true, output: `${action}${times > 1 && !step ? ` ×${times}` : ''} sent.` }
    } catch (e) {
      return { ok: false, output: `Media control failed: ${(e as Error).message.slice(0, 160)}` }
    }
  }
  await powershell(
    `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte v, byte s, uint f, System.UIntPtr e);'; 1..${times} | ForEach-Object { [W.K]::keybd_event(${vk},0,0,[UIntPtr]::Zero); [W.K]::keybd_event(${vk},0,2,[UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }`,
    20_000,
  )
  return { ok: true, output: `${action}${times > 1 ? ` ×${times}` : ''} sent.` }
}

/** Lock the screen or put the PC to sleep. */
async function power(args: Record<string, unknown>): Promise<Reply> {
  const action = String(args.action ?? '')
  if (!isWin) {
    if (action !== 'lock' && action !== 'sleep') return { ok: false, output: 'action must be "lock" or "sleep".' }
    try {
      if (isMac) await run('pmset', action === 'lock' ? ['displaysleepnow'] : ['sleepnow'])
      else await run(action === 'lock' ? 'loginctl' : 'systemctl', action === 'lock' ? ['lock-session'] : ['suspend'])
      return { ok: true, output: action === 'lock' ? 'Screen locked.' : 'The computer is going to sleep.' }
    } catch (e) {
      return { ok: false, output: `Power control failed: ${(e as Error).message.slice(0, 160)}` }
    }
  }
  if (action === 'lock') await powershell('rundll32.exe user32.dll,LockWorkStation', 10_000)
  else if (action === 'sleep') await powershell('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState("Suspend", $false, $false)', 15_000)
  else return { ok: false, output: 'action must be "lock" or "sleep".' }
  return { ok: true, output: action === 'lock' ? 'Screen locked.' : 'The PC is going to sleep.' }
}

/** Commands cannot be undone, but Rewind lists them so the person knows what else ran. */
async function noteCommand(command: string): Promise<void> {
  const task = taskScope.getStore()
  if (!task) return
  await mkdir(CHECKPOINT_DIR(), { recursive: true })
  await appendLog([{ path: '', backup: null, at: Date.now(), task, command: command.slice(0, 300) }])
}

/**
 * Rewind: undo everything one task changed on this PC, newest first. Changed
 * files get their old contents back, files and folders AGI-S created go to the
 * Recycle Bin (a folder only when it is empty again), and commands it ran are
 * listed, since those cannot be taken back. `preview` reports without changing.
 */
async function rewindTask(args: Record<string, unknown>): Promise<Reply> {
  const task = String(args.task ?? '').slice(0, 64)
  if (!task) return { ok: false, output: 'Which task? (task id missing)' }
  const log = await readLog()
  const mine = log.filter((c) => c.task === task)
  const files = mine.filter((c) => !c.dir && !c.command)
  const commands = mine.filter((c) => c.command).map((c) => c.command as string)
  if (!mine.length) return { ok: true, output: 'This task did not change anything on this PC that can be rewound.' }
  // Each file once, back to its state before the task's FIRST change to it.
  const firstTouch = new Map<string, Checkpoint>()
  for (const c of files) if (!firstTouch.has(c.path.toLowerCase())) firstTouch.set(c.path.toLowerCase(), c)
  if (args.preview === true) {
    const restore = [...firstTouch.values()].filter((c) => c.backup).length
    const remove = [...firstTouch.values()].filter((c) => !c.backup).length
    return {
      ok: true,
      output: JSON.stringify({ restore, remove, folders: mine.filter((c) => c.dir).length, commands: commands.length, files: [...firstTouch.values()].map((c) => c.path).slice(0, 50) }),
    }
  }
  let restored = 0
  let removed = 0
  const problems: string[] = []
  for (const c of [...firstTouch.values()].reverse()) {
    try {
      if (c.backup) {
        await mkdir(path.dirname(c.path), { recursive: true })
        await writeFile(c.path, await readFile(c.backup))
        restored += 1
      } else if (await stat(c.path).catch(() => null)) {
        await shell.trashItem(c.path)
        removed += 1
      }
    } catch (e) {
      problems.push(`${c.path}: ${(e as Error).message}`)
    }
  }
  let folders = 0
  for (const c of mine.filter((x) => x.dir).reverse()) {
    const left = await readdir(c.path).catch(() => null)
    if (left && left.length === 0) {
      await shell.trashItem(c.path).then(() => (folders += 1)).catch(() => {})
    }
  }
  await writeFile(CHECKPOINT_LOG(), JSON.stringify(log.filter((c) => c.task !== task)))
  const lines = [
    `Rewound: ${restored} file${restored === 1 ? '' : 's'} restored, ${removed} created file${removed === 1 ? '' : 's'} and ${folders} folder${folders === 1 ? '' : 's'} moved to the Recycle Bin.`,
  ]
  if (commands.length) lines.push(`Commands it ran cannot be undone automatically: ${commands.slice(-8).join(' | ')}`)
  if (problems.length) lines.push(`Could not undo: ${problems.slice(0, 5).join('; ')}`)
  return { ok: problems.length === 0, output: lines.join('\n') }
}

/** Puts a file back the way it was before AGI-S's most recent change (a file AGI-S created goes to the Recycle Bin). */
async function restoreFile(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path, false)
  const log = await readLog()
  const norm = (p: string) => (isWin ? p.toLowerCase() : p)
  const i = log.map((c) => norm(c.path)).lastIndexOf(norm(file))
  if (i < 0) return { ok: false, output: `No checkpoint for ${file}: AGI-S has not changed it (or the checkpoint is older than the last 400).` }
  const cp = log[i]
  if (cp.backup) await writeFile(file, await readFile(cp.backup))
  else await shell.trashItem(file).catch(() => {})
  log.splice(i, 1)
  await writeFile(CHECKPOINT_LOG(), JSON.stringify(log))
  return { ok: true, output: cp.backup ? `Restored ${file} to how it was at ${new Date(cp.at).toLocaleString()}.` : `${file} was created by AGI-S; moved it to the Recycle Bin.` }
}

async function writeText(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path, false)
  const content = String(args.content ?? '')
  // Long files are written in parts: the first call creates the file, later ones add to its end.
  if (args.append === true) {
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, content, 'utf8')
    const size = (await stat(file)).size
    return { ok: true, output: `Added ${content.length} characters to ${file} (now ${size} bytes).` }
  }
  await checkpoint(file)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content, 'utf8')
  return { ok: true, output: `Wrote ${file}` }
}

/* ── Coding tools: exact edits, search and globbing, like Claude Code ───── */

/** Replaces one exact piece of text. Refuses ambiguous or missing matches, so an edit never lands in the wrong place. */
async function editText(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path)
  const oldText = String(args.old_text ?? '')
  const newText = String(args.new_text ?? '')
  if (!oldText) return { ok: false, output: 'old_text is required (copy it exactly from device_read_file, without the line numbers).' }
  const raw = await readFile(file, 'utf8')
  // Files on Windows are often CRLF while the model writes LF: match either way, keep the file's style.
  const crlf = raw.includes('\r\n')
  const body = crlf ? raw.replace(/\r\n/g, '\n') : raw
  const want = oldText.replace(/\r\n/g, '\n')
  const count = body.split(want).length - 1
  if (count === 0) return { ok: false, output: `old_text was not found in ${file}. Read the file again and copy the text exactly, including indentation.` }
  if (count > 1 && args.replace_all !== true) return { ok: false, output: `old_text appears ${count} times in ${file}. Include more surrounding lines so it is unique, or set replace_all.` }
  await checkpoint(file)
  const next = args.replace_all === true ? body.split(want).join(newText.replace(/\r\n/g, '\n')) : body.replace(want, () => newText.replace(/\r\n/g, '\n'))
  await writeFile(file, crlf ? next.replace(/\n/g, '\r\n') : next, 'utf8')
  const line = body.slice(0, body.indexOf(want)).split('\n').length
  return { ok: true, output: `Edited ${file} (${args.replace_all === true ? `${count} places` : `at line ${line}`}).` }
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'target', '__pycache__', '.venv', 'venv', '.cache', 'Library', 'Temp', 'obj', 'bin'])

async function* walk(root: string, depth = 0): AsyncGenerator<string> {
  if (depth > 12) return
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = path.join(root, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) yield* walk(full, depth + 1)
    } else if (e.isFile()) yield full
  }
}

/** Glob with ** and * (and ? and {a,b}), relative to the folder. */
function globToRegex(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*'
        i += 1
        if (glob[i + 1] === '/') i += 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '{') re += '('
    else if (c === '}') re += ')'
    else if (c === ',') re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

async function globFiles(args: Record<string, unknown>): Promise<Reply> {
  const root = await guard(args.folder)
  const pattern = String(args.pattern ?? '**/*')
  const re = globToRegex(pattern)
  const out: string[] = []
  for await (const f of walk(root)) {
    const rel = path.relative(root, f).split(path.sep).join('/')
    if (re.test(rel)) out.push(rel)
    if (out.length >= 500) break
  }
  return { ok: true, output: out.length ? `${out.length}${out.length >= 500 ? '+' : ''} files in ${root} matching ${pattern}:\n${out.join('\n')}` : `No files in ${root} match ${pattern}.` }
}

async function searchFiles(args: Record<string, unknown>): Promise<Reply> {
  const root = await guard(args.folder)
  let re: RegExp
  try {
    re = new RegExp(String(args.pattern ?? ''), args.case_sensitive === true ? '' : 'i')
  } catch (e) {
    return { ok: false, output: `Bad regular expression: ${(e as Error).message}` }
  }
  const only = typeof args.glob === 'string' && args.glob ? globToRegex(args.glob) : null
  const hits: string[] = []
  let files = 0
  for await (const f of walk(root)) {
    const rel = path.relative(root, f).split(path.sep).join('/')
    if (only && !only.test(rel) && !only.test(path.basename(f))) continue
    const st = await stat(f).catch(() => null)
    if (!st || st.size > 2 * 1024 * 1024) continue
    const text = await readFile(f, 'utf8').catch(() => '')
    if (!text || text.includes('\u0000')) continue
    files += 1
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (re.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
        if (hits.length >= 300) break
      }
    }
    if (hits.length >= 300) break
  }
  return { ok: true, output: hits.length ? `${hits.length}${hits.length >= 300 ? '+' : ''} matches (${files} files searched):\n${hits.join('\n')}` : `No matches for /${String(args.pattern)}/ in ${files} files under ${root}.` }
}

function runShell(args: Record<string, unknown>, cwd: string): Promise<Reply> {
  const seconds = Math.min(Math.max(1, Number(args.timeout_seconds ?? 120) || 120), 600)
  const timeout = seconds * 1000
  const command = String(args.command ?? '')
  const [cmd, argv] = isWin
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]]
    : [process.env.SHELL || '/bin/bash', ['-lc', command]]
  return new Promise((resolve) => {
    const proc = spawn(cmd, argv, { cwd, windowsHide: true })
    const out = new Printout(60_000)
    const err = new Printout(30_000)
    let timedOut = false
    proc.stdout.on('data', (d: Buffer) => out.add(d.toString()))
    proc.stderr.on('data', (d: Buffer) => err.add(d.toString()))
    const timer = setTimeout(() => {
      timedOut = true
      // The whole tree: a shell that is killed alone leaves the program it started running.
      if (isWin && proc.pid) spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true })
      else proc.kill()
    }, timeout)
    proc.on('close', (code) => {
      clearTimeout(timer)
      const printed = `stdout:\n${out.text() || '(empty)'}${err.text() ? `\nstderr:\n${err.text()}` : ''}`
      // Said in words: a stopped command otherwise looks like a failure with no reason.
      if (timedOut) resolve({ ok: false, output: `TIMED OUT after ${seconds} s: the command was still running and was stopped. It did not fail by itself. For work that takes longer, pass a larger timeout_seconds (up to 600) or start it with device_process_start and wait on it.\n${printed}` })
      else resolve({ ok: code === 0, output: `exit code ${code}\n${printed}` })
    })
    proc.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, output: `could not start shell: ${e.message}` })
    })
  })
}

/* ── Long-running processes ──────────────────────────────────────────────── */

/**
 * Installs, downloads, builds and renders run for minutes or hours. They are
 * started in the background, their output kept in a rolling buffer, and the
 * agent waits on them with one call (up to 10 minutes per wait) instead of
 * polling — a wait costs no model calls while it blocks.
 */
type Job = { id: string; name: string; command: string; started: number; out: string[]; exit: number | null; proc: ReturnType<typeof spawn> }
const jobs = new Map<string, Job>()
let jobSeq = 0
const MAX_LINES = 4_000

function startJob(args: Record<string, unknown>, cwd: string): Reply {
  const command = String(args.command ?? '')
  if (!command.trim()) return { ok: false, output: 'command is empty' }
  const id = `p${++jobSeq}`
  const [cmd, argv] = isWin
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]]
    : [process.env.SHELL || '/bin/bash', ['-lc', command]]
  const proc = spawn(cmd, argv, { cwd, windowsHide: true })
  const job: Job = { id, name: String(args.name ?? command.slice(0, 60)), command, started: Date.now(), out: [], exit: null, proc }
  const push = (d: Buffer) => {
    for (const line of d.toString().split(/\r?\n|\r/)) if (line.trim()) job.out.push(line)
    if (job.out.length > MAX_LINES) job.out.splice(0, job.out.length - MAX_LINES)
  }
  proc.stdout?.on('data', push)
  proc.stderr?.on('data', push)
  proc.on('close', (code) => (job.exit = code ?? -1))
  proc.on('error', (e) => (job.out.push(`failed to start: ${e.message}`), (job.exit = -1)))
  jobs.set(id, job)
  return { ok: true, output: `Started background process ${id} (${job.name}). Use device_process_wait to wait for it or for a line of output.` }
}

const jobSummary = (j: Job, tail: number) => {
  const secs = Math.round((Date.now() - j.started) / 1000)
  const state = j.exit === null ? `running for ${secs}s` : `finished with exit code ${j.exit} after ${secs}s`
  return `${j.id} (${j.name}): ${state}\nlast ${Math.min(tail, j.out.length)} lines:\n${j.out.slice(-tail).join('\n') || '(no output yet)'}`
}

async function waitJob(args: Record<string, unknown>): Promise<Reply> {
  const j = jobs.get(String(args.id ?? ''))
  if (!j) return { ok: false, output: `No process ${args.id}. Running: ${[...jobs.keys()].join(', ') || 'none'}` }
  const timeout = Math.min(Number(args.timeout_seconds ?? 120), 600) * 1000
  const until = typeof args.until_text === 'string' && args.until_text ? args.until_text.toLowerCase() : null
  const seen = j.out.length
  const t0 = Date.now()
  while (j.exit === null && Date.now() - t0 < timeout) {
    if (until && j.out.slice(seen).some((l) => l.toLowerCase().includes(until))) break
    await new Promise((r) => setTimeout(r, 1000))
  }
  return { ok: j.exit === null || j.exit === 0, output: jobSummary(j, Number(args.tail_lines ?? 40)) }
}

function stopJob(args: Record<string, unknown>): Reply {
  const j = jobs.get(String(args.id ?? ''))
  if (!j) return { ok: false, output: `No process ${args.id}.` }
  if (j.exit === null) {
    if (isWin && j.proc.pid) spawn('taskkill', ['/PID', String(j.proc.pid), '/T', '/F'], { windowsHide: true })
    else j.proc.kill()
  }
  return { ok: true, output: `Stopped ${j.id}.` }
}

/** Every background process ends when the app quits. */
export function stopAllJobs() {
  for (const j of jobs.values()) if (j.exit === null) stopJob({ id: j.id })
}

/* ── Screen, accessibility, input ────────────────────────────────────────── */

/**
 * The front window's UI elements via Windows UI Automation, numbered: name,
 * type, centre and box in screen pixels. The numbers are drawn on the
 * screenshot as marks, so the agent can click "mark 12" instead of guessing
 * pixels. The box lets it place points inside a canvas or document exactly.
 */
const UIA_SCRIPT = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if (-not ([System.Management.Automation.PSTypeName]'AgisFg').Type) {
Add-Type 'using System; using System.Runtime.InteropServices; public static class AgisFg { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }'
}
$AE = [System.Windows.Automation.AutomationElement]
$w = $null
try { $w = $AE::FromHandle([AgisFg]::GetForegroundWindow()) } catch {}
if (-not $w) { $w = $AE::FocusedElement }
$f = $null
try { $f = $AE::FocusedElement } catch {}
"WINDOW: " + $w.Current.Name
if ($f) { "FOCUSED: " + $f.Current.Name + " [" + $f.Current.ControlType.ProgrammaticName.Replace('ControlType.','') + "]" + $(if ($f.Current.IsPassword) {" PASSWORD"} else {""}) }
$wr = $w.Current.BoundingRectangle
"[0] Window | {0} | {1},{2} | box {3},{4} {5}x{6}" -f ($w.Current.Name -replace '\\s+',' '), [int]($wr.X + $wr.Width/2), [int]($wr.Y + $wr.Height/2), [int]$wr.X, [int]$wr.Y, [int]$wr.Width, [int]$wr.Height
$always = @('Button','Edit','MenuItem','TabItem','Hyperlink','CheckBox','RadioButton','ComboBox','ListItem','TreeItem','Document','SplitButton','Slider','DataItem','MenuBarItem')
$named = @('Text','Pane','Custom','Image','Group','List','ToolBar')
$areas = @('Pane','Custom','Image','Document')
$wa = [Math]::Max(1, $wr.Width * $wr.Height)
$seen = @{}
$n = 0
foreach ($e in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
  $c = $e.Current
  if ($c.IsOffscreen) { continue }
  $t = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
  $r = $c.BoundingRectangle
  if ($r.Width -le 2 -or $r.Height -le 2) { continue }
  $nm = ($c.Name -replace '\\s+',' ').Trim()
  if ($always -notcontains $t) {
    if ($named -notcontains $t) { continue }
    if (-not $nm) {
      # An unnamed area is kept only when it is big (a canvas, a document view) but not the whole window (a layout frame).
      if ($areas -notcontains $t) { continue }
      $share = $r.Width * $r.Height / $wa
      if ($r.Width * $r.Height -lt 90000 -or $share -gt 0.8) { continue }
    }
  }
  if (-not $c.IsEnabled -and $t -ne 'Text') { continue }
  # One mark per control: a list item and the button inside it share a name and a centre.
  $key = '{0}|{1}|{2}' -f $nm, [int](($r.X + $r.Width/2) / 6), [int](($r.Y + $r.Height/2) / 6)
  if ($seen.ContainsKey($key)) { continue }
  $seen[$key] = 1
  $n++
  "[{0}] {1} | {2} | {3},{4} | box {5},{6} {7}x{8}" -f $n, $t, $nm.Substring(0, [Math]::Min(70, $nm.Length)), [int]($r.X + $r.Width/2), [int]($r.Y + $r.Height/2), [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height
  if ($n -ge 160) { break }
}
`

/**
 * Runs a PowerShell script and returns what it printed.
 *
 * The script goes in as -EncodedCommand, never over stdin: "-Command -" reads
 * stdin like an interactive console, where a block spread over several lines
 * (an if, a foreach) waits for a blank line that never comes and is silently
 * dropped. That left the agent with no list of controls and no window list.
 * Scripts too long for a command line go through a temporary .ps1 file.
 */
function powershell(script: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    const body = `$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`
    const encoded = Buffer.from(body, 'utf16le').toString('base64')
    let file: string | null = null
    let args: string[]
    if (encoded.length < 30_000) args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]
    else {
      file = path.join(app.getPath('temp'), `agis-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`)
      // UTF-8 with a byte-order mark, so Windows PowerShell reads non-English text correctly.
      writeFileSync(file, '\ufeff' + body, 'utf8')
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]
    }
    const p = spawn('powershell.exe', args, { windowsHide: true })
    let out = ''
    p.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')))
    const t = setTimeout(() => p.kill(), timeoutMs)
    const done = () => {
      clearTimeout(t)
      if (file) rm(file, { force: true }).catch(() => {})
      resolve(out.trim())
    }
    p.on('close', done)
    p.on('error', done)
  })
}


/* ── Windows and UI Automation ───────────────────────────────────────────── */

/** Arguments reach PowerShell as base64 JSON, never spliced into the script text. */
const psArgs = (a: unknown) => `$A = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(a)).toString('base64')}')) | ConvertFrom-Json\n`

const WIN32 = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if (-not ([System.Management.Automation.PSTypeName]'AgisWin').Type) {
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class AgisWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e);
}
"@
}
$AE = [System.Windows.Automation.AutomationElement]
function TopWindows { $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -and $_.Current.Name -ne 'Program Manager' } }
function FindWindow($t) {
  $all = @(TopWindows)
  $exact = @($all | Where-Object { $_.Current.Name -eq $t })
  if ($exact.Count) { return $exact[0] }
  $part = @($all | Where-Object { $_.Current.Name.IndexOf([string]$t, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  if ($part.Count) { return $part[0] }
  return $null
}
`

const WINDOWS_LIST = WIN32 + `
$fg = [AgisWin]::GetForegroundWindow()
foreach ($w in TopWindows) {
  $h = [IntPtr]$w.Current.NativeWindowHandle
  $p = ''
  try { $p = (Get-Process -Id $w.Current.ProcessId -ErrorAction Stop).ProcessName } catch {}
  $state = if ([AgisWin]::IsIconic($h)) { 'minimised' } elseif ([AgisWin]::IsZoomed($h)) { 'maximised' } else { 'normal' }
  $front = if ($h -eq $fg) { ' (in front)' } else { '' }
  "{0} | {1} | {2}{3}" -f $w.Current.Name, $p, $state, $front
}
`

const WINDOW_CONTROL = WIN32 + `
$w = FindWindow $A.title
if (-not $w) { "NOT FOUND"; exit }
$h = [IntPtr]$w.Current.NativeWindowHandle
switch ($A.action) {
  'minimize' { [void][AgisWin]::ShowWindow($h, 6) }
  'maximize' { [void][AgisWin]::ShowWindow($h, 3); [AgisWin]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [AgisWin]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [void][AgisWin]::SetForegroundWindow($h) }
  'restore'  { [void][AgisWin]::ShowWindow($h, 9) }
  'close'    { [void][AgisWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
  default {
    if ([AgisWin]::IsIconic($h)) { [void][AgisWin]::ShowWindow($h, 9) }
    # Windows only lets the foreground app hand focus over; a tap of Alt makes the request count as user input.
    [AgisWin]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [AgisWin]::keybd_event(0x12,0,2,[UIntPtr]::Zero)
    [void][AgisWin]::SetForegroundWindow($h)
  }
}
"OK " + $w.Current.Name
`

const UI_ACT = WIN32 + `
if ($A.window) { $w = FindWindow $A.window } else { $w = $AE::FromHandle([AgisWin]::GetForegroundWindow()) }
if (-not $w) { "ERR no such window"; exit }
$want = [string]$A.name
$cands = @($w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | Where-Object {
  $c = $_.Current
  $c.IsEnabled -and $c.Name -and ($c.Name.IndexOf($want, [StringComparison]::OrdinalIgnoreCase) -ge 0) -and (-not $A.type -or $c.ControlType.ProgrammaticName -eq ('ControlType.' + $A.type))
})
if (-not $cands.Count) { "ERR no enabled control named like '" + $want + "' in " + $w.Current.Name; exit }
$exact = @($cands | Where-Object { $_.Current.Name -eq $want })
$e = if ($exact.Count) { $exact[0] } else { $cands[0] }
$c = $e.Current
$t = $c.ControlType.ProgrammaticName.Replace('ControlType.','')
$label = $t + " '" + $c.Name + "'"
$act = if ($A.action) { [string]$A.action } else { 'invoke' }
function Pat($p) { $o = $null; if ($e.TryGetCurrentPattern($p, [ref]$o)) { return $o } else { return $null } }
try {
  switch ($act) {
    'set_value' {
      if ($c.IsPassword) { "ERR that is a password field; the user must type it"; exit }
      $v = Pat ([System.Windows.Automation.ValuePattern]::Pattern)
      if (-not $v) { "ERR " + $label + " does not accept text"; exit }
      $v.SetValue([string]$A.value); "OK set " + $label; exit
    }
    'focus' { $e.SetFocus(); "OK focused " + $label; exit }
    'toggle' { $p = Pat ([System.Windows.Automation.TogglePattern]::Pattern); if ($p) { $p.Toggle(); "OK toggled " + $label + " (now " + $p.Current.ToggleState + ")"; exit } }
    'select' { $p = Pat ([System.Windows.Automation.SelectionItemPattern]::Pattern); if ($p) { $p.Select(); "OK selected " + $label; exit } }
    'expand' { $p = Pat ([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if ($p) { $p.Expand(); "OK expanded " + $label; exit } }
    'collapse' { $p = Pat ([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if ($p) { $p.Collapse(); "OK collapsed " + $label; exit } }
  }
  foreach ($pp in @([System.Windows.Automation.InvokePattern]::Pattern, [System.Windows.Automation.TogglePattern]::Pattern, [System.Windows.Automation.SelectionItemPattern]::Pattern, [System.Windows.Automation.ExpandCollapsePattern]::Pattern)) {
    $p = Pat $pp
    if ($p) {
      if ($pp -eq [System.Windows.Automation.InvokePattern]::Pattern) { $p.Invoke() } elseif ($pp -eq [System.Windows.Automation.TogglePattern]::Pattern) { $p.Toggle() } elseif ($pp -eq [System.Windows.Automation.SelectionItemPattern]::Pattern) { $p.Select() } else { $p.Expand() }
      "OK pressed " + $label; exit
    }
  }
  $r = $c.BoundingRectangle
  "CLICK " + [int]($r.X + $r.Width/2) + "," + [int]($r.Y + $r.Height/2) + " " + $label
} catch { "ERR " + $_.Exception.Message }
`

async function listWindows(): Promise<Reply> {
  if (!isWin) return { ok: false, output: 'Window listing is available on Windows only.' }
  const out = await powershell(WINDOWS_LIST, 30_000)
  return { ok: true, output: out ? `WINDOW TITLE | APP | STATE\n${out}` : '(no windows found)' }
}

async function controlWindow(args: Record<string, unknown>): Promise<Reply> {
  if (!isWin) return { ok: false, output: 'Window control is available on Windows only.' }
  const title = String(args.title ?? '').trim()
  if (!title) return { ok: false, output: 'title is required.' }
  const action = ['focus', 'minimize', 'maximize', 'restore', 'close'].includes(String(args.action)) ? String(args.action) : 'focus'
  const out = await powershell(psArgs({ title, action }) + WINDOW_CONTROL, 20_000)
  if (!out.startsWith('OK')) return { ok: false, output: `No window with "${title}" in its title. Call device_windows to see the open windows.` }
  return { ok: true, output: `${action === 'focus' ? 'Brought to front' : action[0].toUpperCase() + action.slice(1) + 'd'}: ${out.slice(3)}` }
}

async function uiAct(args: Record<string, unknown>): Promise<Reply> {
  if (!isWin) return { ok: false, output: 'UI Automation is available on Windows only; use device_screen and device_click.' }
  const name = String(args.name ?? '').trim()
  if (!name) return { ok: false, output: 'name is required.' }
  const out = await powershell(psArgs({ name, type: args.type ? String(args.type) : '', action: args.action ? String(args.action) : 'invoke', value: args.value === undefined ? '' : String(args.value), window: args.window ? String(args.window) : '' }) + UI_ACT, 30_000)
  if (out.startsWith('OK ')) return { ok: true, output: `${out.slice(3)}. Call device_screen to see the result.` }
  const click = /^CLICK (\d+),(\d+) (.*)$/.exec(out)
  if (click) {
    // The control has no automation pattern (common in custom-drawn apps): click its centre instead.
    await mouseClickAt(Number(click[1]), Number(click[2]))
    return { ok: true, output: `Clicked ${click[3]} at (${click[1]}, ${click[2]}). Call device_screen to see the result.` }
  }
  return { ok: false, output: out.replace(/^ERR /, '') || 'UI Automation did not answer.' }
}

async function mouseClickAt(x: number, y: number): Promise<void> {
  const { mouse, Button, Point } = await input()
  await mouse.setPosition(new Point(x, y))
  await mouse.click(Button.LEFT)
}

/**
 * What changed on screen since the last look, measured on a small copy of the
 * screenshot: how much of the screen and where. The agent compares this with
 * what it meant to do (a small sun should not change most of the screen), and
 * "nothing changed" tells it an action missed.
 */
let lastSmall: { w: number; h: number; px: Buffer } | null = null
function changeSince(img: Electron.NativeImage): string {
  const small = img.resize({ width: 160, quality: 'good' })
  const { width: w, height: h } = small.getSize()
  const px = small.toBitmap()
  const prev = lastSmall
  lastSmall = { w, h, px }
  if (!prev || prev.w !== w || prev.h !== h) return ''
  let n = 0
  let x0 = w, y0 = h, x1 = -1, y1 = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      if (Math.abs(px[i] - prev.px[i]) + Math.abs(px[i + 1] - prev.px[i + 1]) + Math.abs(px[i + 2] - prev.px[i + 2]) > 40) {
        n++
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  const share = n / (w * h)
  if (share < 0.0005) return 'CHANGE SINCE LAST LOOK: nothing on the screen changed.'
  const pc = (v: number, of: number) => Math.round((v / of) * 100)
  return `CHANGE SINCE LAST LOOK: ${share < 0.01 ? 'under 1' : Math.round(share * 100)}% of the screen changed, within left ${pc(x0, w)}%-${pc(x1 + 1, w)}%, top ${pc(y0, h)}%-${pc(y1 + 1, h)}% of the screen.`
}

/** A step that must not hold up a look at the screen: past its time, the fallback is used. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))])
}

/** Screen coordinates for the agent are physical pixels of the primary display; screenshots are scaled to match. */
async function screenState(): Promise<Reply> {
  const display = screen.getPrimaryDisplay()
  const phys = { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) }
  // The picture and the list together; each has a time limit so a look always comes back.
  const [sources, tree] = await Promise.all([
    within(desktopCapturer.getSources({ types: ['screen'], thumbnailSize: phys }), 15_000, [] as Electron.DesktopCapturerSource[]),
    isWin ? within(powershell(UIA_SCRIPT, 15_000), 16_000, '') : Promise.resolve('(accessibility list is available on Windows only)'),
  ])
  const shot = sources.find((s) => s.display_id === String(display.id)) ?? sources[0]
  let image: string | undefined
  let shotNote = 'screenshot unavailable'
  let change = ''
  if (shot && !shot.thumbnail.isEmpty()) {
    // Downscale large screens for the vision model; report the factor so coordinates stay physical.
    // 1280 wide JPEG: the marks stay readable, and each step uploads a tenth of the bytes of a full PNG
    // and costs the model about a third fewer image tokens, which is most of a step's wait.
    const maxW = 1280
    const k = phys.width > maxW ? maxW / phys.width : 1
    const img = k < 1 ? shot.thumbnail.resize({ width: Math.round(phys.width * k) }) : shot.thumbnail
    change = changeSince(img)
    const plain = img.toJPEG(82).toString('base64')
    image = await within(drawMarks(plain, parseMarks(tree), k), 6_000, plain)
    shotNote = k < 1 ? `screenshot is scaled by ${k.toFixed(3)}: divide screenshot coordinates by ${k.toFixed(3)} to get screen coordinates` : 'screenshot pixels equal screen coordinates'
  }
  return {
    ok: true,
    image,
    output:
      `Screen ${phys.width}x${phys.height} (coordinates are screen pixels; ${shotNote}).\n` +
      (change ? `${change}\n` : '') +
      `UI ELEMENTS of the front window ([mark] type | name | centre x,y | box left,top widthxheight). The mark numbers are drawn on the screenshot:\n${tree || '(none readable)'}`,
  }
}

type Nut = typeof import('@nut-tree-fork/nut-js')
let nut: Nut | null = null
const input = async (): Promise<Nut> => (nut ??= await import('@nut-tree-fork/nut-js'))

async function click(args: Record<string, unknown>): Promise<Reply> {
  const { mouse, Button, Point } = await input()
  const x = Math.round(Number(args.x))
  const y = Math.round(Number(args.y))
  const bounds = screen.getPrimaryDisplay()
  const maxX = bounds.size.width * bounds.scaleFactor
  const maxY = bounds.size.height * bounds.scaleFactor
  if (!(x >= 0 && y >= 0 && x < maxX && y < maxY)) return { ok: false, output: `(${x}, ${y}) is off the primary screen (${maxX}x${maxY}).` }
  await mouse.setPosition(new Point(x, y))
  const btn = args.button === 'right' ? Button.RIGHT : Button.LEFT
  if (args.double) await mouse.doubleClick(btn)
  else await mouse.click(btn)
  return { ok: true, output: `${args.double ? 'Double-clicked' : 'Clicked'} ${args.button === 'right' ? 'right' : 'left'} at (${x}, ${y}). Call device_screen to see the result.` }
}

async function focusedIsPassword(): Promise<boolean> {
  if (!isWin) return false
  const out = await powershell(
    'Add-Type -AssemblyName UIAutomationClient; [System.Windows.Automation.AutomationElement]::FocusedElement.Current.IsPassword',
    8_000,
  )
  return /true/i.test(out)
}

async function typeText(args: Record<string, unknown>): Promise<Reply> {
  if (await focusedIsPassword()) return { ok: false, output: 'The focused field is a password field. AGI-S never types passwords; ask the user to enter it.' }
  const { keyboard } = await input()
  keyboard.config.autoDelayMs = 4
  try {
    await keyboard.type(String(args.text ?? ''))
  } finally {
    await releaseInput()
  }
  return { ok: true, output: `Typed ${String(args.text ?? '').length} characters.` }
}

const KEY_ALIASES: Record<string, string> = {
  ctrl: 'LeftControl', control: 'LeftControl', alt: 'LeftAlt', shift: 'LeftShift', win: 'LeftSuper', cmd: 'LeftCmd', super: 'LeftSuper',
  enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'Space', backspace: 'Backspace', delete: 'Delete',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
}

async function pressKeys(args: Record<string, unknown>): Promise<Reply> {
  const { keyboard, Key } = await input()
  const names = String(args.keys ?? '').split('+').map((k) => k.trim()).filter(Boolean)
  // System shortcuts belong to the person: they open overlays over every app (Game Bar, voice typing,
  // dictation), lock or sign out, or change the display. The agent uses the app's own keys instead.
  const lower = names.map((n) => n.toLowerCase())
  const win = lower.some((n) => ['win', 'super', 'cmd', 'meta', 'lwin', 'rwin'].includes(n))
  const ctrlAlt = lower.includes('ctrl') && lower.includes('alt')
  if ((win && lower.some((n) => ['g', 'l', 'h', 'p', 'k', 'u', 'alt', 'ctrl', 'shift'].includes(n))) || (ctrlAlt && lower.some((n) => ['delete', 'del', 'end'].includes(n)))) {
    return { ok: false, output: `${names.join('+')} is a Windows system shortcut (it opens an overlay, locks the PC or changes the display), so AGI-S does not press it. Use the app's own keys, device_window or device_open instead.` }
  }
  const keys = names.map((n) => {
    const lower = n.toLowerCase()
    const name = KEY_ALIASES[lower] ?? (lower.length === 1 ? lower.toUpperCase() : /^f\d{1,2}$/.test(lower) ? lower.toUpperCase() : n)
    const key = (Key as unknown as Record<string, number>)[name]
    if (key === undefined) throw new Denied(`unknown key "${n}"`)
    return key
  })
  if (!keys.length) return { ok: false, output: 'No keys given.' }
  try {
    await keyboard.pressKey(...keys)
  } finally {
    // Always let go, even if the press failed or the task was stopped mid-way:
    // a Ctrl or Alt left down makes the person's keyboard type shortcuts instead of letters.
    await keyboard.releaseKey(...[...keys].reverse()).catch(() => {})
    await releaseInput()
  }
  return { ok: true, output: `Pressed ${names.join('+')}.` }
}

/**
 * Lets go of every modifier key and mouse button. Called after every keyboard,
 * typing and drag action, and when a task stops, so nothing AGI-S pressed can
 * stay held down on the person's PC.
 */
export async function releaseInput(): Promise<void> {
  try {
    const { keyboard, mouse, Key, Button } = await input()
    const mods = [Key.LeftControl, Key.RightControl, Key.LeftAlt, Key.RightAlt, Key.LeftShift, Key.RightShift, Key.LeftSuper, Key.RightSuper]
    for (const k of mods) await keyboard.releaseKey(k).catch(() => {})
    await mouse.releaseButton(Button.LEFT).catch(() => {})
    await mouse.releaseButton(Button.RIGHT).catch(() => {})
  } catch {
    /* nothing loaded yet means nothing was pressed */
  }
}

async function openTarget(args: Record<string, unknown>): Promise<Reply> {
  const target = String(args.target ?? '').trim()
  if (/^https:\/\//i.test(target)) {
    await shell.openExternal(target)
    return { ok: true, output: `Opened ${target} in the default browser.` }
  }
  if (path.isAbsolute(target)) {
    const file = await guard(target)
    const err = await shell.openPath(file)
    return err ? { ok: false, output: err } : { ok: true, output: `Opened ${file}.` }
  }
  // An application by name. Strictly validated: it is passed to the OS launcher.
  if (!/^[\w .+-]{1,64}$/.test(target)) return { ok: false, output: 'App names may contain letters, numbers, spaces, dot, plus and dash only.' }
  if (isWin) {
    const out = await powershell(`try { Start-Process -FilePath '${target.replace(/'/g, "''")}' -ErrorAction Stop; 'ok' } catch { $_.Exception.Message }`)
    return { ok: out.trim() === 'ok', output: out.trim() === 'ok' ? `Started ${target}.` : `Could not start ${target}: ${out}` }
  }
  const proc = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', process.platform === 'darwin' ? ['-a', target] : [target], { detached: true, stdio: 'ignore' })
  proc.unref()
  return { ok: true, output: `Asked the system to open ${target}.` }
}


/* ── More hands: scroll, drag, clipboard, looking at image files ─────────── */

async function scroll(args: Record<string, unknown>): Promise<Reply> {
  const { mouse, Point } = await input()
  if (args.x !== undefined && args.y !== undefined) await mouse.setPosition(new Point(Math.round(Number(args.x)), Math.round(Number(args.y))))
  const amount = Math.min(Math.max(Math.round(Number(args.amount ?? 5)), 1), 50)
  const dir = String(args.direction ?? 'down')
  if (dir === 'up') await mouse.scrollUp(amount)
  else if (dir === 'left') await mouse.scrollLeft(amount)
  else if (dir === 'right') await mouse.scrollRight(amount)
  else await mouse.scrollDown(amount)
  return { ok: true, output: `Scrolled ${dir} by ${amount}. Call device_screen to see the result.` }
}

async function drag(args: Record<string, unknown>): Promise<Reply> {
  const { mouse, Point, straightTo } = await input()
  const from = new Point(Math.round(Number(args.from_x)), Math.round(Number(args.from_y)))
  const to = new Point(Math.round(Number(args.to_x)), Math.round(Number(args.to_y)))
  if (![from.x, from.y, to.x, to.y].every((n) => Number.isFinite(n) && n >= 0)) return { ok: false, output: 'Give from_x, from_y, to_x and to_y in screen pixels.' }
  await mouse.setPosition(from)
  try {
    await mouse.drag(straightTo(to))
  } finally {
    await releaseInput()
  }
  return { ok: true, output: `Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}).` }
}

/** An image file on disk, returned for the vision model: renders, video frames, photos, diagrams. */
async function readImage(args: Record<string, unknown>): Promise<Reply> {
  const file = await guard(args.path)
  const img = nativeImage.createFromPath(file)
  if (img.isEmpty()) return { ok: false, output: `${file} is not an image this app can read (PNG, JPEG, BMP, GIF, ICO).` }
  const size = img.getSize()
  const k = size.width > 1600 ? 1600 / size.width : 1
  const out = k < 1 ? img.resize({ width: Math.round(size.width * k) }) : img
  return { ok: true, image: out.toPNG().toString('base64'), output: `${file}: ${size.width}x${size.height}${k < 1 ? ` (shown scaled to ${Math.round(size.width * k)} wide)` : ''}.` }
}

/* ── Dispatch ────────────────────────────────────────────────────────────── */

export async function runDeviceCall(name: string, rawArgs: Record<string, unknown>): Promise<Reply> {
  // The server tags each call with its task (for Rewind); the tools never see the tag.
  const { __task, ...args } = rawArgs
  const task = typeof __task === 'string' ? __task.slice(0, 64) : ''
  return taskScope.run(task, () => runTagged(name, args))
}

async function runTagged(name: string, args: Record<string, unknown>): Promise<Reply> {
  try {
    if (name.startsWith('browser_')) {
      // Downloads land on disk, so they follow the same folder rules as files.
      const a =
        name === 'browser_download'
          ? { ...args, folder: await guard(typeof args.folder === 'string' && args.folder.trim() ? args.folder : app.getPath('downloads'), false) }
          : name === 'browser_upload'
            ? { ...args, path: await guard(args.path) }
            : args
      return await forTask(taskScope.getStore() ?? '', () => runBrowserCall(name, a))
    }
    switch (name) {
      // Web search through this PC's own connection, in a hidden window (search.ts).
      case 'device_web_search':
        return await hiddenSearch(String(args.query ?? ''), Number(args.max ?? 6))
      // Any public page, read out of sight; the server says what to read (search.ts).
      case 'device_page_read':
        return await hiddenRead(args as unknown as PageRecipe)
      case 'device_list_dir':
        return await listDir(args)
      case 'device_read_file':
        return await readText(args)
      case 'device_read_binary':
        return await readBinary(args)
      case 'device_write_file':
        return await writeText(args)
      case 'device_edit_file':
        return await editText(args)
      case 'device_restore_file':
        return await restoreFile(args)
      case 'device_rewind':
        return await rewindTask(args)
      case 'device_notify':
        new Notification({ title: String(args.title ?? 'AGI-S').slice(0, 80), body: String(args.message ?? '').slice(0, 400) }).show()
        return { ok: true, output: 'Notification shown.' }
      case 'device_speak':
        return await speak(args)
      case 'device_system':
        return await systemInfo()
      case 'device_apps':
        return await installedApps(args)
      case 'device_media':
        return await mediaKey(args)
      case 'device_power':
        return await power(args)
      case 'device_glob':
        return await globFiles(args)
      case 'device_code_map':
        return { ok: true, output: await codeMap(await guard(args.folder)) }
      case 'device_check_code': {
        // Changed code files, checked where they join: imports that lead nowhere, names a file does not have, Python that will not parse.
        const asked = (Array.isArray(args.paths) ? args.paths : [args.path]).filter((p): p is string => typeof p === 'string' && Boolean(p.trim())).slice(0, 30)
        const files: string[] = []
        for (const p of asked) {
          const file = await guard(p).catch(() => '')
          if (file) files.push(file)
        }
        if (!files.length) return { ok: false, output: 'Give paths: the code files to check (absolute, inside a granted folder).' }
        return { ok: true, output: await checkCode(files, (folder) => guard(folder, false).then(() => true, () => false)) }
      }
      case 'device_search':
        return await searchFiles(args)
      case 'device_write_binary': {
        // A file AGI-S built on the server (a document, a deck), saved into a folder here.
        const folder = await guard(args.folder, false)
        const name = path.basename(String(args.name ?? 'file')).replace(/[<>:"|?*\x00-\x1f]/g, '_')
        const data = Buffer.from(String(args.base64 ?? ''), 'base64')
        if (!data.length) return { ok: false, output: 'No file data.' }
        await mkdir(folder, { recursive: true })
        const file = path.join(folder, name)
        await checkpoint(file)
        await writeFile(file, data)
        return { ok: true, output: `Saved ${file}` }
      }
      case 'device_shell': {
        const cwd = await guard(args.cwd)
        // What it names for deletion is copied first, so Rewind brings it back.
        for (const file of await namedForDeletion(String(args.command ?? ''), cwd, app.getPath('home')).catch(() => [])) await checkpoint(file).catch(() => {})
        await noteCommand(String(args.command ?? '')).catch(() => {})
        return await runShell(args, cwd)
      }
      case 'device_process_start': {
        const cwd = await guard(args.cwd)
        // What it names for deletion is copied first, so Rewind brings it back.
        for (const file of await namedForDeletion(String(args.command ?? ''), cwd, app.getPath('home')).catch(() => [])) await checkpoint(file).catch(() => {})
        await noteCommand(String(args.command ?? '')).catch(() => {})
        return startJob(args, cwd)
      }
      case 'device_process_wait':
        return await waitJob(args)
      case 'device_process_list':
        return { ok: true, output: [...jobs.values()].map((j) => jobSummary(j, 3)).join('\n\n') || 'No background processes.' }
      case 'device_process_stop':
        return stopJob(args)
      case 'device_screen':
        return await screenState()
      case 'device_click':
        return await click(args)
      case 'device_type':
        return await typeText(args)
      case 'device_key':
        return await pressKeys(args)
      case 'device_open':
        return await openTarget(args)
      case 'device_scroll':
        return await scroll(args)
      case 'device_drag':
        return await drag(args)
      case 'device_clipboard_read':
        return { ok: true, output: String(await Promise.resolve(clipboard.readText())).slice(0, 20_000) || '(the clipboard has no text)' }
      case 'device_clipboard_write':
        clipboard.writeText(String(args.text ?? ''))
        return { ok: true, output: `Copied ${String(args.text ?? '').length} characters to the clipboard.` }
      case 'device_view_image':
        return await readImage(args)
      case 'device_windows':
        return await listWindows()
      case 'device_window':
        return await controlWindow(args)
      case 'device_ui_act':
        return await uiAct(args)
      default:
        return { ok: false, output: `This desktop app does not support ${name}.` }
    }
  } catch (e) {
    return { ok: false, output: e instanceof Denied ? `Refused: ${e.message}` : `Failed: ${(e as Error).message}` }
  }
}
