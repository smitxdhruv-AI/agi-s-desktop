import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The address AGI-S opens, for every installation.
 *
 * Installations from before 23 Dec 2026 used OLD_ADDRESS. That one runs on another host and can be switched off, which
 * left those apps with nothing to talk to, so they move too. What the page kept on this computer (the sign-in, drafts,
 * settings) belongs to the address it was kept at: move.ts takes it along, so nobody has to sign in again.
 */
export const NEW_ADDRESS = 'https://app.agi-s.in'
export const OLD_ADDRESS = 'https://agi-s.onrender.com'

const noteIn = (userData: string) => path.join(userData, 'app-address.txt')

export function homeAddress(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGIS_APP_URL || NEW_ADDRESS
}

/** Whether this installation still has things kept at the old address that were not taken along yet. */
export function hasOldThings(userData: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AGIS_APP_URL) return false
  try {
    if (readFileSync(noteIn(userData), 'utf8').trim() === NEW_ADDRESS) return false
  } catch {
    /* never noted */
  }
  return existsSync(path.join(userData, 'Local Storage'))
}

export function noteMoved(userData: string): void {
  try {
    mkdirSync(userData, { recursive: true })
    writeFileSync(noteIn(userData), NEW_ADDRESS)
  } catch {
    // Not noted: the next start looks again, and never overwrites anything newer.
  }
}
