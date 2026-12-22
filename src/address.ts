import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Which address this installation opens.
 *
 * New installations use app.agi-s.in. One that was already in use stays where it is: the sign-in and anything kept
 * on this computer belong to the address they were made at, and moving it would sign the person out for no gain.
 * The choice is written down once, so it never changes under anyone later.
 */
export const NEW_ADDRESS = 'https://app.agi-s.in'
export const OLD_ADDRESS = 'https://agi-s.onrender.com'

export function homeAddress(userData: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGIS_APP_URL) return env.AGIS_APP_URL
  const file = path.join(userData, 'app-address.txt')
  try {
    const kept = readFileSync(file, 'utf8').trim()
    if (kept === NEW_ADDRESS || kept === OLD_ADDRESS) return kept
  } catch {
    /* not chosen yet */
  }
  const usedBefore = existsSync(path.join(userData, 'IndexedDB')) || existsSync(path.join(userData, 'Local Storage'))
  const url = usedBefore ? OLD_ADDRESS : NEW_ADDRESS
  try {
    mkdirSync(userData, { recursive: true })
    writeFileSync(file, url)
  } catch {
    // The choice cannot be kept, so the next start would find this one's data and choose differently: stay on the old one.
    return OLD_ADDRESS
  }
  return url
}
