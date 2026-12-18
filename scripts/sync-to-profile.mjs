/**
 * Restore or refresh the profile's copy of dsh-workbuddy-connect.
 *
 * Written because copying into a live profile can make DSH's HMR replace the
 * bundle that is currently serving the conversation. If that happens, this
 * script is the way back without hunting through paths by hand.
 *
 * Usage:
 *   node scripts/sync-to-profile.mjs --restore   # roll back to the backup
 *   node scripts/sync-to-profile.mjs --apply     # copy this checkout in
 *   node scripts/sync-to-profile.mjs --status    # report what is installed
 */

import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PROFILE = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const TARGET = join(PROFILE, 'node_modules', 'dsh-workbuddy-connect')
const BACKUP = `${TARGET}.bak-20261130`
const SOURCE = join(import.meta.dirname, '..')

/** Read a package's version, or report its absence. */
function versionOf(dir) {
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) return '(missing)'
  return JSON.parse(readFileSync(manifest, 'utf8')).version
}

/** Whether the installed copy carries the memory subpath build. */
function hasMemory(dir) {
  return existsSync(join(dir, 'lib', 'memory', 'index.js'))
}

function status() {
  console.log(`profile:  ${PROFILE}`)
  console.log(`source:   ${SOURCE} v${versionOf(SOURCE)} memory=${hasMemory(SOURCE)}`)
  console.log(`target:   ${TARGET} v${versionOf(TARGET)} memory=${hasMemory(TARGET)}`)
  console.log(`backup:   ${BACKUP} v${versionOf(BACKUP)} memory=${hasMemory(BACKUP)}`)
}

/** Copy the checkout over the installed copy, keeping package metadata intact. */
function apply() {
  if (!existsSync(TARGET)) throw new Error(`installed package not found: ${TARGET}`)
  for (const entry of ['lib', 'locale', 'cordis.patch.yml', 'package.json']) {
    const from = join(SOURCE, entry)
    if (!existsSync(from)) throw new Error(`missing build output: ${from}`)
    const to = join(TARGET, entry)
    if (statSync(from).isDirectory()) {
      if (existsSync(to)) rmSync(to, { recursive: true, force: true })
      cpSync(from, to, { recursive: true })
    } else {
      cpSync(from, to)
    }
  }
  console.log('copied. installed state:')
  status()
}

/** Put the backup back. */
function restore() {
  if (!existsSync(BACKUP)) throw new Error(`no backup to restore: ${BACKUP}`)
  if (existsSync(TARGET)) rmSync(TARGET, { recursive: true, force: true })
  cpSync(BACKUP, TARGET, { recursive: true })
  console.log('restored from backup. installed state:')
  status()
}

const mode = process.argv.includes('--restore')
  ? 'restore'
  : process.argv.includes('--apply') ? 'apply' : 'status'

if (mode === 'restore') restore()
else if (mode === 'apply') apply()
else status()
