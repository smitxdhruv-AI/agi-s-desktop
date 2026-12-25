import { spawn } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * A check of code files AGI-S has just written, where they join (25 Dec 2026).
 *
 * What an engine gets wrong most when it writes code across several files is not the logic inside one file. It is
 * the joins: an import of a file that does not exist, a name imported from a file that never defines it, a Python
 * file with a slip that only shows when it runs. Each costs a failed run and a step spent reading the error, and
 * some never show until a person opens that page. This looks at the changed files on the computer where the
 * project is and reports:
 *
 * - relative imports that lead to no file (JavaScript, TypeScript, Vue, Svelte; Python relative imports), with the
 *   closest file that does exist;
 * - names imported from one of the project's own files that the file does not contain, with what it does export;
 * - Python syntax errors with their line, when Python is installed (the file is parsed, never run).
 *
 * Reading only: it never runs the project's code and writes nothing. It stays silent when it cannot tell
 * (path aliases, packages, generated files, `export *`).
 */

export interface Finding {
  file: string
  line: number
  message: string
}

const JS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro)$/i
const JS_CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const PY = /\.pyw?$/i
/** Files a bundler loads as they are: the import must name a real file. */
const ASSET = /\.(css|scss|sass|less|styl|json|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|wav|txt|md|html?|wasm|graphql|gql|ya?ml|csv|glsl|frag|vert)$/i
/** Imports that tools create while building: not there until the project is built, and not a mistake. */
const MADE_BY_TOOLS = /\$|generated|\.gen\b|__generated__|\.svelte-kit|\.next|\.nuxt|^virtual:|\/dist\/|\/build\/|\.d$/

const isFile = (p: string): Promise<boolean> => stat(p).then((s) => s.isFile(), () => false)
const isDir = (p: string): Promise<boolean> => stat(p).then((s) => s.isDirectory(), () => false)
const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** The file a relative JavaScript import leads to; 'dir' for a folder it may resolve inside; null when nothing is there. */
export async function resolveJs(from: string, spec: string): Promise<string | 'dir' | null> {
  const bare = spec.replace(/[?#].*$/, '')
  const target = path.resolve(path.dirname(from), bare)
  if (ASSET.test(bare)) return (await isFile(target)) ? target : null
  if (await isFile(target)) return target
  const stem = target.replace(/\.(js|mjs|cjs|jsx)$/i, '')
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.d.ts', '.json', '.vue', '.svelte', '.astro']) {
    if (await isFile(stem + ext)) return stem + ext
    if (stem !== target && (await isFile(target + ext))) return target + ext
  }
  if (await isDir(target)) {
    for (const name of ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs', 'index.cjs', 'index.vue', 'index.svelte']) if (await isFile(path.join(target, name))) return path.join(target, name)
    return 'dir'
  }
  return null
}

/** Small edit distance, enough to say "did you mean". */
function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 6) return 99
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = row
  }
  return prev[b.length]
}

/** The file in the folder an import points into whose name is closest to the one asked for. */
async function closestFile(from: string, spec: string): Promise<string> {
  const target = path.resolve(path.dirname(from), spec.replace(/[?#].*$/, ''))
  const dir = path.dirname(target)
  const want = path.basename(target).replace(/\.\w+$/, '').toLowerCase()
  const names = await readdir(dir).catch(() => [] as string[])
  const best = names
    .map((n) => {
      const have = n.replace(/\.\w+$/, '').toLowerCase()
      // "format" for "formatting": one name inside the other is as close as a typo.
      const inside = want.length >= 3 && have.length >= 3 && (have.startsWith(want) || want.startsWith(have))
      return { n, d: inside ? 1 : distance(want, have) }
    })
    .filter((x) => x.d <= Math.max(2, Math.floor(want.length / 3)))
    .sort((a, b) => a.d - b.d)[0]
  if (!best) return names.length ? '' : ` The folder ${path.basename(dir)}/ does not exist either.`
  const rel = path.relative(path.dirname(from), path.join(dir, best.n)).replace(/\\/g, '/')
  return ` Closest: ${rel.startsWith('.') ? rel : `./${rel}`}`
}

const word = (name: string): RegExp => new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`)
const EXPORTED = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gm

/** What a JavaScript or TypeScript file exports by name, for "it exports: …". */
function exportsOf(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(EXPORTED)) out.add(m[1])
  for (const m of text.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(',')) {
    const name = part.trim().split(/\s+as\s+/).pop()?.trim()
    if (name && /^[A-Za-z_$][\w$]*$/.test(name)) out.add(name)
  }
  return [...out]
}

async function checkJs(file: string, text: string, allowed: (f: string) => Promise<boolean>): Promise<Finding[]> {
  const out: Finding[] = []
  // Comments hold examples of imports that are not imports.
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (c, lead: string) => lead + ' '.repeat(c.length - lead.length))
  type Use = { spec: string; names: string[]; index: number }
  const uses: Use[] = []
  const namesOf = (list: string): string[] =>
    list
      .split(',')
      .map((p) => p.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
      .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && n !== 'default')
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g)) uses.push({ spec: m[2], names: namesOf(m[1]), index: m.index ?? 0 })
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) uses.push({ spec: m[2], names: namesOf(m[1].replace(/:\s*[A-Za-z_$][\w$]*/g, '')), index: m.index ?? 0 })
  for (const re of [/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g, /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/gm]) {
    for (const m of code.matchAll(re)) if (!uses.some((u) => u.spec === m[1])) uses.push({ spec: m[1], names: [], index: m.index ?? 0 })
  }
  const seen = new Set<string>()
  for (const u of uses) {
    if (MADE_BY_TOOLS.test(u.spec)) continue
    const target = path.resolve(path.dirname(file), u.spec.replace(/[?#].*$/, ''))
    if (!(await allowed(path.dirname(target)))) continue
    const found = await resolveJs(file, u.spec)
    if (found === null) {
      if (seen.has(u.spec)) continue
      seen.add(u.spec)
      out.push({ file, line: lineAt(code, u.index), message: `imports "${u.spec}", but there is no such file.${await closestFile(file, u.spec)}` })
      continue
    }
    if (found === 'dir' || !u.names.length || !JS_CODE.test(found) || /\.d\.ts$/i.test(found)) continue
    const size = await stat(found).then((s) => s.size, () => 0)
    if (!size || size > 1_000_000) continue
    const their = await readFile(found, 'utf8').catch(() => '')
    // Re-exports and assembled exports: what the file hands on cannot be read off its text.
    if (!their || /\bexport\s*\*|module\.exports\s*=\s*(?:require|\{\s*\.\.\.)|Object\.assign\(\s*(?:module\.)?exports/.test(their)) continue
    const missing = u.names.filter((n) => !word(n).test(their))
    if (!missing.length) continue
    const has = exportsOf(their)
    const near = has.length ? ` It exports: ${has.sort((a, b) => distance(missing[0].toLowerCase(), a.toLowerCase()) - distance(missing[0].toLowerCase(), b.toLowerCase())).slice(0, 8).join(', ')}${has.length > 8 ? ', …' : ''}.` : ''
    out.push({ file, line: lineAt(code, u.index), message: `imports ${missing.map((n) => `"${n}"`).join(', ')} from "${u.spec}", but ${path.basename(found)} has no such name.${near}` })
  }
  return out
}

async function checkPyImports(file: string, text: string, allowed: (f: string) => Promise<boolean>): Promise<Finding[]> {
  const out: Finding[] = []
  for (const m of text.matchAll(/^[ \t]*from[ \t]+(\.+)([\w.]*)[ \t]+import[ \t]+(\(([^)]*)\)|[^\n#]+)/gm)) {
    const dots = m[1].length
    const base = path.resolve(path.dirname(file), ...Array(dots - 1).fill('..'))
    if (!(await allowed(base))) continue
    const names = (m[4] ?? m[3])
      .replace(/#[^\n]*/g, '')
      .split(',')
      .map((p) => p.trim().split(/\s+as\s+/)[0].trim())
      .filter((n) => /^[A-Za-z_]\w*$/.test(n))
    const line = lineAt(text, m.index ?? 0)
    if (!m[2]) {
      // from . import a, b: each is a module beside this file, or a name the package defines.
      const init = await readFile(path.join(base, '__init__.py'), 'utf8').catch(() => '')
      for (const n of names) {
        if ((await isFile(path.join(base, `${n}.py`))) || (await isDir(path.join(base, n))) || (init && word(n).test(init))) continue
        out.push({ file, line, message: `imports "${n}" from its own package, but there is no ${n}.py or ${n}/ beside it.` })
      }
      continue
    }
    const stem = path.join(base, ...m[2].split('.'))
    const asFile = `${stem}.py`
    const asInit = path.join(stem, '__init__.py')
    const target = (await isFile(asFile)) ? asFile : (await isFile(asInit)) ? asInit : null
    if (!target) {
      if (await isDir(stem)) continue
      out.push({ file, line, message: `imports from "${m[1]}${m[2]}", but there is no ${path.basename(stem)}.py or ${path.basename(stem)}/ there.` })
      continue
    }
    const their = await readFile(target, 'utf8').catch(() => '')
    if (!their || /^\s*from\s+\S+\s+import\s+\*|__getattr__|__all__\s*\+?=\s*[^\[(]/m.test(their)) continue
    const missing: string[] = []
    for (const n of names) {
      if (word(n).test(their)) continue
      if (target === asInit && ((await isFile(path.join(stem, `${n}.py`))) || (await isDir(path.join(stem, n))))) continue
      missing.push(n)
    }
    if (missing.length) out.push({ file, line, message: `imports ${missing.map((n) => `"${n}"`).join(', ')} from "${m[1]}${m[2]}", but ${path.basename(target)} has no such name.` })
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Python syntax, with the project's own interpreter when it has one

const PARSE = [
  'import ast,sys,json',
  'out=[]',
  'for p in sys.argv[1:]:',
  '    try:',
  '        ast.parse(open(p,"rb").read(), p)',
  '    except SyntaxError as e:',
  '        out.append({"file":p,"line":e.lineno or 0,"msg":str(e.msg),"text":(e.text or "").strip()[:160]})',
  '    except Exception:',
  '        pass',
  'print("AGIS_PARSED "+".".join(map(str,sys.version_info[:3]))+" "+json.dumps(out))',
].join('\n')

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, out })
    }
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(cmd, args, { windowsHide: true })
    } catch {
      resolve({ code: null, out: '' })
      return
    }
    const timer = setTimeout(() => {
      proc.kill()
      finish(null)
    }, timeoutMs)
    proc.stdout?.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-200_000)))
    proc.on('error', () => finish(null))
    proc.on('close', (code) => finish(code))
  })
}

/** The interpreter of a virtual environment in or above the file's folder, if the project has one. */
async function venvPython(file: string): Promise<string | null> {
  let dir = path.dirname(file)
  for (let i = 0; i < 6; i++) {
    for (const env of ['.venv', 'venv', 'env']) {
      for (const exe of [path.join(dir, env, 'Scripts', 'python.exe'), path.join(dir, env, 'bin', 'python')]) if (await isFile(exe)) return exe
    }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/** undefined: not looked for yet. null: this computer has no Python that runs. */
let systemPython: string[] | null | undefined

async function parsePython(files: string[]): Promise<Finding[]> {
  if (!files.length) return []
  const own = await venvPython(files[0])
  const candidates: string[][] = own ? [[own]] : systemPython ? [systemPython] : systemPython === null ? [] : process.platform === 'win32' ? [['python'], ['py', '-3'], ['python3']] : [['python3'], ['python']]
  for (const c of candidates) {
    const r = await run(c[0], [...c.slice(1), '-c', PARSE, ...files], 20_000)
    const m = /AGIS_PARSED (\S+) (\[.*\])\s*$/s.exec(r.out)
    if (!m) continue
    if (!own) systemPython = c
    let list: Array<{ file: string; line: number; msg: string; text: string }> = []
    try {
      list = JSON.parse(m[2])
    } catch {
      return []
    }
    const out: Finding[] = []
    for (const e of list) {
      // A file still being written ends early: that is not a slip.
      const total = await readFile(e.file, 'utf8').then((t) => t.trimEnd().split('\n').length, () => 0)
      if (e.line >= total && /EOF|never closed|expected an indented block|unterminated/i.test(e.msg)) continue
      out.push({ file: e.file, line: e.line, message: `Python ${m[1]} cannot parse it: ${e.msg}${e.text ? `  →  ${e.text}` : ''}` })
    }
    return out
  }
  if (!own && systemPython === undefined) systemPython = null
  return []
}

/**
 * Checks the given files. `allowed` says whether a folder may be read (the folders the person granted).
 * The report starts with "CHECKED n files: no problems." or "CHECKED n files: m problems:" and one line per problem.
 */
export async function checkCode(paths: string[], allowed: (folder: string) => Promise<boolean> = async () => true): Promise<string> {
  const files = [...new Set(paths)].slice(0, 30)
  const findings: Finding[] = []
  const python: string[] = []
  let looked = 0
  for (const file of files) {
    const size = await stat(file).then((s) => (s.isFile() ? s.size : -1), () => -1)
    if (size < 0 || size > 1_000_000) continue
    if (!JS.test(file) && !PY.test(file)) continue
    const text = await readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    looked++
    if (JS.test(file)) findings.push(...(await checkJs(file, text, allowed).catch(() => [])))
    else {
      python.push(file)
      findings.push(...(await checkPyImports(file, text, allowed).catch(() => [])))
    }
  }
  findings.push(...(await parsePython(python).catch(() => [])))
  if (!findings.length) return `CHECKED ${looked} file${looked === 1 ? '' : 's'}: no problems.`
  const root = files.length > 1 ? commonDir(files) : path.dirname(files[0])
  const rel = (f: string) => path.relative(root, f).replace(/\\/g, '/') || path.basename(f)
  const shown = findings.slice(0, 12)
  return (
    `CHECKED ${looked} file${looked === 1 ? '' : 's'}: ${findings.length} problem${findings.length === 1 ? '' : 's'} (in ${root}):\n` +
    shown.map((f) => `- ${rel(f.file)}:${f.line}: ${f.message}`).join('\n') +
    (findings.length > shown.length ? `\n- and ${findings.length - shown.length} more` : '')
  )
}

function commonDir(files: string[]): string {
  const split = files.map((f) => path.dirname(f).split(path.sep))
  const out: string[] = []
  for (let i = 0; split.every((p) => p.length > i && p[i] === split[0][i]); i++) out.push(split[0][i])
  return out.join(path.sep) || path.dirname(files[0])
}
