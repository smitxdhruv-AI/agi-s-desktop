import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * The project map (25 Dec 2026): before changing code in a project it did not write, AGI-S reads a short map of it
 * instead of guessing: every source file with its size, what it defines (functions, classes, components, types,
 * exports) and which of the project's own files it imports, plus which files are used the most. The coding agents
 * that fix the most real bugs start the same way: find the code first, then change it.
 *
 * Plain reading with patterns, no compiler: fast on any project in any common language, and it never runs code.
 */

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'coverage', '__pycache__', '.venv', 'venv', 'env', '.mypy_cache', '.pytest_cache', 'target', 'bin', 'obj', '.idea', '.vscode', 'vendor', 'Pods', '.gradle', '.turbo', '.cache', 'release'])
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|swift|lua|luau|c|h|cpp|hpp|vue|svelte)$/i

type Lang = 'js' | 'py' | 'go' | 'rs' | 'java' | 'cs' | 'rb' | 'php' | 'swift' | 'lua' | 'c'
const langOf = (file: string): Lang => {
  const e = path.extname(file).toLowerCase()
  if (/^\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte)$/.test(e)) return 'js'
  if (e === '.py') return 'py'
  if (e === '.go') return 'go'
  if (e === '.rs') return 'rs'
  if (e === '.java' || e === '.kt') return 'java'
  if (e === '.cs') return 'cs'
  if (e === '.rb') return 'rb'
  if (e === '.php') return 'php'
  if (e === '.swift') return 'swift'
  if (e === '.lua' || e === '.luau') return 'lua'
  return 'c'
}

const DEFS: Record<Lang, RegExp[]> = {
  js: [
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/gm,
    /^\s*class\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*const\s+([A-Z][\w$]*)\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm,
  ],
  py: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^class\s+([A-Za-z_]\w*)/gm],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm, /^type\s+([A-Za-z_]\w*)/gm],
  rs: [/^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait|mod)\s+([A-Za-z_]\w*)/gm, /^\s*(?:async\s+)?fn\s+([A-Za-z_]\w*)/gm],
  java: [/^\s*(?:public|protected|private|internal)?\s*(?:static\s+)?(?:final\s+|abstract\s+|data\s+|open\s+)*(?:class|interface|enum|object|record|fun)\s+([A-Za-z_]\w*)/gm, /^\s*(?:public|protected|private)\s+(?:static\s+)?[\w<>\[\], ]+\s+([a-z]\w*)\s*\([^;]*$/gm],
  cs: [/^\s*(?:public|internal|protected|private)?\s*(?:static\s+|sealed\s+|abstract\s+|partial\s+)*(?:class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/gm, /^\s*(?:public|protected|private|internal)\s+(?:static\s+|async\s+|override\s+|virtual\s+)*[\w<>\[\], ]+\s+([A-Z]\w*)\s*\(/gm],
  rb: [/^\s*def\s+(?:self\.)?([a-z_]\w*[?!]?)/gm, /^\s*(?:class|module)\s+([A-Z]\w*)/gm],
  php: [/^\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/gm, /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?function\s+([A-Za-z_]\w*)/gm],
  swift: [/^\s*(?:public\s+|private\s+|internal\s+)?(?:final\s+)?(?:class|struct|enum|protocol|func)\s+([A-Za-z_]\w*)/gm],
  lua: [/^\s*(?:local\s+)?function\s+([\w.:]+)/gm, /^\s*local\s+([A-Z]\w*)\s*=\s*\{\s*\}/gm],
  c: [/^[A-Za-z_][\w\s\*]*\s\**([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?\s*$/gm, /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/gm],
}

const IMPORTS: Record<Lang, RegExp[]> = {
  js: [/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g, /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]/gm],
  py: [/^\s*from\s+(\.+[\w.]*)\s+import/gm],
  go: [], rs: [/^\s*mod\s+(\w+)\s*;/gm], java: [], cs: [], rb: [/\brequire_relative\s+['"]([^'"]+)['"]/g], php: [/\b(?:require|include)(?:_once)?\s*\(?\s*['"](\.{0,2}\/[^'"]+)['"]/g], swift: [], lua: [/\brequire\s*\(?\s*['"]([^'"]+)['"]/g], c: [/^\s*#include\s+"([^"]+)"/gm],
}

const SKIP_NAMES = new Set(['if', 'for', 'while', 'switch', 'return', 'catch', 'main', 'constructor', 'else'])

/** What a file defines, in order, without repeats. */
export function definitionsIn(text: string, file: string): string[] {
  const out: string[] = []
  for (const re of DEFS[langOf(file)]) for (const m of text.matchAll(re)) if (m[1] && !SKIP_NAMES.has(m[1]) && !out.includes(m[1])) out.push(m[1])
  return out
}

/** The project's own files a file imports, as written (resolved against the project later). */
export function importsIn(text: string, file: string): string[] {
  const out: string[] = []
  for (const re of IMPORTS[langOf(file)]) for (const m of text.matchAll(re)) if (m[1] && !out.includes(m[1])) out.push(m[1])
  return out
}

async function walk(root: string, max: number): Promise<{ files: string[]; skipped: number }> {
  const files: string[] = []
  let skipped = 0
  const queue = [root]
  while (queue.length) {
    const dir = queue.shift()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') && e.name !== '.github') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) queue.push(full)
      } else if (CODE.test(e.name) && !/\.(min|bundle)\.js$|\.d\.ts$/.test(e.name)) {
        if (files.length < max) files.push(full)
        else skipped++
      }
    }
  }
  return { files, skipped }
}

/** Matches an import as written to a file in the project. */
function resolveImport(from: string, spec: string, known: Set<string>): string | null {
  const base = spec.startsWith('.') && !spec.startsWith('./') && !spec.startsWith('../') ? spec.replace(/^\.+/, (d) => '../'.repeat(d.length - 1) || './').replace(/\./g, '/') : spec
  const target = path.normalize(path.join(path.dirname(from), base))
  const stem = target.replace(/\.(js|mjs|cjs|jsx)$/, '')
  for (const c of [target, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`, `${stem}.mjs`, `${stem}.py`, `${stem}.lua`, `${stem}.luau`, `${stem}.rs`, path.join(stem, 'index.ts'), path.join(stem, 'index.tsx'), path.join(stem, 'index.js'), path.join(stem, '__init__.py'), path.join(stem, 'mod.rs')]) if (known.has(c)) return c
  return null
}

/**
 * What a project has besides its source: its tests, its pipeline, what sits at the top, and the scripts it can run.
 * Said in the map so that nobody has to guess whether they exist: "no tests" and "no pipeline" are claims this answers.
 */
async function alsoHere(root: string, rels: string[]): Promise<string> {
  const out: string[] = []
  const tests = rels.filter((r) => /(^|\/)(tests?|__tests__|e2e|specs?)\//i.test(r) || /\.(test|spec)\.[a-z]+$/i.test(r) || /(^|\/)test_[^/]+\.py$/i.test(r))
  if (tests.length) {
    const by = new Map<string, number>()
    for (const t of tests) {
      const m = /^(.*?(?:^|\/)(?:tests?|__tests__|e2e|specs?))\//i.exec(t)
      const dir = m ? m[1] : t.includes('/') ? t.slice(0, t.lastIndexOf('/')) : '.'
      by.set(dir, (by.get(dir) ?? 0) + 1)
    }
    const where = [...by].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, n]) => `${d} ${n}`)
    out.push(`Tests: ${tests.length} files (${where.join(', ')}${by.size > 6 ? ', …' : ''}).`)
  } else out.push('Tests: none found (no test folders, no *.test.* or *.spec.* files).')
  const names = async (dir: string) => (await readdir(path.join(root, dir)).catch(() => [] as string[])).sort()
  const workflows = (await names('.github/workflows')).filter((n) => /\.ya?ml$/i.test(n))
  const top = await names('.')
  const otherCi = top.filter((n) => /^(\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile|bitbucket-pipelines\.yml)$/i.test(n)).concat((await names('.circleci')).length ? ['.circleci'] : [])
  out.push(workflows.length || otherCi.length ? `Pipeline: ${[workflows.length ? `.github/workflows (${workflows.slice(0, 6).join(', ')}${workflows.length > 6 ? ', …' : ''})` : '', ...otherCi].filter(Boolean).join(', ')}.` : 'Pipeline: none found (.github/workflows and the usual pipeline files are not there).')
  const docs = top.filter((n) => /\.md$/i.test(n))
  const notable = top.filter((n) => /^(README|LICENSE|Dockerfile|docker-compose|package\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml|\.env\.example|render\.yaml|vercel\.json|wrangler\.)/i.test(n) && !/\.md$/i.test(n))
  if (docs.length || notable.length) out.push(`At the top: ${[docs.length ? `${docs.length} .md files (${docs.slice(0, 5).join(', ')}${docs.length > 5 ? ', …' : ''})` : '', ...notable.slice(0, 10)].filter(Boolean).join(', ')}.`)
  const scripts: string[] = []
  for (const dir of ['.', ...top.filter((n) => !n.startsWith('.') && !SKIP_DIRS.has(n)).slice(0, 40)]) {
    const text = await readFile(path.join(root, dir, 'package.json'), 'utf8').catch(() => '')
    if (!text) continue
    try {
      const keys = Object.keys((JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {})
      if (keys.length) scripts.push(`${dir === '.' ? 'root' : dir}: ${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''}`)
    } catch {
      /* not JSON: nothing to say */
    }
    if (scripts.length >= 6) break
  }
  if (scripts.length) out.push(`Scripts: ${scripts.join('; ')}.`)
  const hosting = await hostingFiles(root, top)
  if (hosting) out.push(hosting)
  return `${out.join('\n')}\n`
}

/** A file that describes where the project is hosted, by its name. */
const HOSTS: Array<[RegExp, string]> = [
  [/^wrangler(\.[\w-]+)*\.(toml|jsonc?)$/i, 'Cloudflare Workers'],
  [/^vercel\.json$/i, 'Vercel'],
  [/^netlify\.toml$/i, 'Netlify'],
  [/^render(\.[\w-]+)?\.ya?ml$/i, 'Render'],
  [/^fly\.toml$/i, 'Fly.io'],
  [/^railway\.(json|toml)$/i, 'Railway'],
  [/^firebase\.json$/i, 'Firebase Hosting'],
  [/^app\.ya?ml$/i, 'Google App Engine'],
  [/^amplify\.ya?ml$/i, 'AWS Amplify'],
  [/^serverless\.ya?ml$/i, 'Serverless Framework'],
  [/^Procfile$/, 'a Procfile host'],
  [/^(Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/i, 'a container'],
]

/**
 * Where the project says it is hosted. A repository often keeps the files of a host it has left beside those of the
 * one it uses now; read alone, the old file is taken for the present (measured: a review reported "runs on a free
 * plan that sleeps" from a file of the host the project had moved away from). So every such file is listed, by host,
 * and when there is more than one host the map says the files cannot settle which is live.
 */
async function hostingFiles(root: string, top: string[]): Promise<string> {
  const found = new Map<string, string[]>()
  let listed = 0
  const look = async (dir: string, depth: number, names?: string[]): Promise<void> => {
    if (listed >= 150) return
    listed += 1
    const entries = names ?? (await readdir(path.join(root, dir)).catch(() => [] as string[])).sort()
    const dirs: string[] = []
    for (const n of entries) {
      const host = HOSTS.find(([re]) => re.test(n))?.[1]
      if (host) found.set(host, [...(found.get(host) ?? []), dir === '.' ? n : `${dir}/${n}`])
      else if (depth < 2 && !n.startsWith('.') && !SKIP_DIRS.has(n) && !/\.[a-z0-9]{1,6}$/i.test(n)) dirs.push(n)
    }
    for (const d of dirs.slice(0, depth === 0 ? 40 : 12)) {
      const full = dir === '.' ? d : `${dir}/${d}`
      if ((await stat(path.join(root, full)).catch(() => null))?.isDirectory()) await look(full, depth + 1)
    }
  }
  await look('.', 0, top)
  if (!found.size) return ''
  const parts = [...found].map(([host, files]) => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''} (${host})`)
  // A container file beside one host is how that host is fed, not a second host.
  const hosts = [...found.keys()].filter((h) => h !== 'a container')
  return `Hosting files: ${parts.join('; ')}.${hosts.length > 1 ? ' More than one host is described here: the files do not say which one serves people today. Check the live address, or say it is not known.' : ''}`
}

/** The map, as text the engine reads: most-used files first, then every file with what it defines and imports. */
export async function codeMap(root: string, opts: { maxFiles?: number; maxChars?: number } = {}): Promise<string> {
  const maxFiles = opts.maxFiles ?? 1_500
  const maxChars = opts.maxChars ?? 14_000
  const info = await stat(root).catch(() => null)
  if (!info?.isDirectory()) return `${root} is not a folder.`
  const { files, skipped } = await walk(root, maxFiles)
  if (!files.length) return `No source code files found in ${root} (node_modules, build output and hidden folders are skipped).`
  const known = new Set(files.map((f) => path.normalize(f)))
  const rows: Array<{ rel: string; lines: number; defs: string[]; deps: string[] }> = []
  const usedBy = new Map<string, number>()
  for (const f of files) {
    const text = await readFile(f, 'utf8').catch(() => '')
    if (text.length > 2_000_000) continue
    const deps = importsIn(text, f).map((s) => resolveImport(f, s, known)).filter((x): x is string => Boolean(x))
    for (const d of deps) usedBy.set(d, (usedBy.get(d) ?? 0) + 1)
    rows.push({ rel: path.relative(root, f).split(path.sep).join('/'), lines: text.split('\n').length, defs: definitionsIn(text, f), deps: deps.map((d) => path.relative(root, d).split(path.sep).join('/')) })
  }
  const totalLines = rows.reduce((n, r) => n + r.lines, 0)
  const central = [...usedBy].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([f, n]) => `${path.relative(root, f).split(path.sep).join('/')} (imported by ${n})`)
  const head =
    `PROJECT MAP of ${root}: ${rows.length} source files, ${totalLines.toLocaleString('en-US')} lines${skipped ? ` (${skipped} more files not listed)` : ''}.\n` +
    (await alsoHere(root, rows.map((r) => r.rel)).catch(() => '')) +
    (central.length ? `Most used inside the project: ${central.join(', ')}.\n` : '') +
    'Each line: file (lines): what it defines | -> project files it imports.\n'
  const lines = rows.map((r) => `${r.rel} (${r.lines}): ${r.defs.slice(0, 14).join(', ')}${r.defs.length > 14 ? `, +${r.defs.length - 14}` : ''}${r.deps.length ? ` | -> ${r.deps.slice(0, 8).join(', ')}` : ''}`)
  let body = lines.join('\n')
  if (head.length + body.length > maxChars) {
    // Too big to list whole: folders with their file counts, then the most-used files in full.
    const byDir = new Map<string, { files: number; lines: number }>()
    for (const r of rows) {
      const d = r.rel.includes('/') ? r.rel.slice(0, r.rel.lastIndexOf('/')) : '.'
      const x = byDir.get(d) ?? { files: 0, lines: 0 }
      byDir.set(d, { files: x.files + 1, lines: x.lines + r.lines })
    }
    const dirs = [...byDir].sort((a, b) => b[1].lines - a[1].lines).map(([d, x]) => `${d}/ (${x.files} files, ${x.lines.toLocaleString('en-US')} lines)`)
    const top = new Set([...usedBy].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([f]) => path.relative(root, f).split(path.sep).join('/')))
    const keep = lines.filter((l) => top.has(l.slice(0, l.indexOf(' ('))))
    body = `Folders by size:\n${dirs.slice(0, 60).join('\n')}\n\nThe most-used files:\n${keep.join('\n')}`.slice(0, maxChars - head.length - 120) +
      '\n\n(The project is too big to list every file here. Run device_code_map on one folder for its full map.)'
  }
  return head + body
}
