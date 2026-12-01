import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { homeDir } from './config.ts'

export type FleetPaths = {
  home: string
  queue: string
  evidence: string
  seen: string
  digest: string
  workers: string
}

export const fleetPaths = (home = process.env.FLEET_HOME ?? join(homedir(), '.fleet')): FleetPaths => ({
  home,
  queue: join(home, 'queue'),
  evidence: join(home, 'evidence'),
  seen: join(home, 'seen'),
  digest: join(home, 'digest.md'),
  workers: join(home, 'workers'),
})

export const ensureDirs = (p: FleetPaths): FleetPaths => {
  for (const dir of [p.queue, p.evidence, p.seen, p.workers]) mkdirSync(dir, { recursive: true })
  return p
}

// What you have told the fleet about how you like things done. The chief appends to it.
export const preferencesFile = (): string => process.env.FLEET_PREFERENCES ?? join(homeDir(), 'preferences.md')
