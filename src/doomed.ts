import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/**
 * The files a deleting command names, so they can be copied before it runs and Rewind can bring them back.
 *
 * Read from the command as it is written: quoted and bare paths, the usual home variables, `*` and `?` in the last part,
 * and what is inside a folder that goes as a whole. What a command works out by itself while running cannot be known here.
 */
const DELETES = /(?:^|[\s;&|({"'`])(?:remove-item|del|erase|rd|rmdir|rm|ri|unlink)(?=\s|$)|\]::delete|\.delete\(|\bos\.(?:remove|unlink)|\bshutil\.rmtree|(?:rm|unlink)Sync\s*\(/i
const MOST_FILES = 80
const MOST_BYTES = 200 * 1024 * 1024

export async function namedForDeletion(command: string, cwd: string, home: string): Promise<string[]> {
  if (!DELETES.test(command)) return []
  const plain = command.replace(/\$env:userprofile|\$\{?home\}?|%userprofile%/gi, () => home).replace(/(^|[\s"'(])~(?=[\\/])/g, (_, before: string) => before + home)
  const words = [...plain.matchAll(/"([^"\n]+)"|'([^'\n]+)'|([^\s"';|&(){},]+)/g)].map((m) => (m[1] ?? m[2] ?? m[3]).trim()).filter((w) => w && !/^[-$]/.test(w))
  const found = new Set<string>()
  let bytes = 0
  const take = async (file: string, depth: number): Promise<void> => {
    if (found.size >= MOST_FILES || bytes >= MOST_BYTES || depth > 5) return
    const st = await stat(file).catch(() => null)
    if (st?.isFile()) {
      if (!found.has(file)) bytes += st.size
      found.add(file)
    } else if (st?.isDirectory() && depth > 0) for (const name of await readdir(file).catch(() => [])) await take(path.join(file, name), depth + 1)
  }
  for (const w of words) {
    const at = path.resolve(cwd, w)
    const last = path.basename(at)
    if (/[*?]/.test(last)) {
      const like = new RegExp(`^${last.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      for (const name of await readdir(path.dirname(at)).catch(() => [])) if (like.test(name)) await take(path.join(path.dirname(at), name), 1)
    } else if (at !== path.resolve(cwd)) await take(at, /[\\/]/.test(w) || /\.\w+$/.test(w) ? 1 : 0)
  }
  return [...found]
}
