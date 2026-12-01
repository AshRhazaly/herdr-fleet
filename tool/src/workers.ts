import { readdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { FleetPaths } from './paths.ts'
import { config } from './config.ts'

// A worker is a short-lived Claude agent started by `fleet dispatch` for one request.
//   waiting  queued behind the concurrency cap
//   running  started, has not filed its queue item yet (holds a slot)
//   filed    filed its item, idle until you decide (frees its slot, stays open)
//   closed   its Herdr space closed after its item was done or rejected, or the agent vanished
//   failed   could not be started; `error` says why
export type WorkerState = 'waiting' | 'running' | 'filed' | 'closed' | 'failed'

// "home", or a name from "repos" in the config.
export type Repo = string

export type Worker = {
  name: string
  line: string
  repo: Repo
  cwd: string
  pr?: number
  worktree?: string
  state: WorkerState
  created: string
  // The Herdr space id (fleet-<name>) and the hc terminal address (t7).
  workspace?: string
  pane?: string
  item_id?: string
  error?: string
  // When it closed, and whether it was still working then: it died before it filed anything.
  closed_at?: string
  died?: boolean
  // Outward steps you approved when dispatching ("... then: post S findings inline").
  preapproved?: string
  // Set by the supervisor while a running worker looks stuck; says why.
  stalled?: string
  // Times the supervisor restarted it after it died.
  retries?: number
}

// A worker's Claude hooks touch this file on every prompt, tool call and stop.
export const beatFile = (paths: FleetPaths, name: string): string => join(paths.workers, `${name}.beat`)

export const lastBeat = (paths: FleetPaths, name: string): Date | undefined => {
  try {
    return statSync(beatFile(paths, name)).mtime
  } catch {
    return undefined
  }
}

const file = (paths: FleetPaths, name: string): string => join(paths.workers, `${name}.json`)

export const saveWorker = (paths: FleetPaths, w: Worker): Worker => {
  const target = file(paths, w.name)
  writeFileSync(`${target}.tmp`, `${JSON.stringify(w, null, 2)}\n`)
  renameSync(`${target}.tmp`, target)
  return w
}

export const getWorker = (paths: FleetPaths, name: string): Worker | undefined => {
  try {
    return JSON.parse(readFileSync(file(paths, name), 'utf8')) as Worker
  } catch {
    return undefined
  }
}

export const listWorkers = (paths: FleetPaths): Worker[] =>
  readdirSync(paths.workers)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      const w = getWorker(paths, f.slice(0, -5))
      return w ? [w] : []
    })
    .sort((a, b) => a.created.localeCompare(b.created))

export const updateWorker = (paths: FleetPaths, name: string, patch: Partial<Worker>): Worker | undefined => {
  const w = getWorker(paths, name)
  return w ? saveWorker(paths, { ...w, ...patch }) : undefined
}

export const maxWorkers = (): number => {
  const n = Number(process.env.FLEET_MAX_WORKERS ?? config().maxWorkers)
  return Number.isInteger(n) && n > 0 ? n : 4
}

const live = (w: Worker): boolean => w.state === 'running' || w.state === 'filed'

// Workers that are no longer running (closed by hand in the app, a reboot) stop holding a slot.
export const vanished = (workers: Worker[], agentNames: string[]): Worker[] =>
  workers.filter((w) => live(w) && !agentNames.includes(w.name))

// Oldest waiting workers that fit under the cap.
export const nextToStart = (workers: Worker[], cap: number): Worker[] => {
  const running = workers.filter((w) => w.state === 'running').length
  return workers.filter((w) => w.state === 'waiting').slice(0, Math.max(0, cap - running))
}

const RECENT_MS = 2 * 3600_000

// A worker that closed in the last two hours stays in the line, so finishing does not look like
// crashing: "done" closed after its item was settled, "died" stopped before it filed one.
export const recentlyClosed = (w: Worker, now: Date): boolean =>
  w.state === 'closed' && !!w.closed_at && now.getTime() - Date.parse(w.closed_at) < RECENT_MS

// The word shown for a worker: its state, or what became of it.
export const label = (w: Worker): string => {
  if (w.state === 'closed') return w.died ? 'died' : 'done'
  if (w.state === 'running' && w.stalled) return 'stalled'
  return w.state
}

export const shown = (workers: Worker[], now = new Date()): Worker[] =>
  workers.filter((w) => w.state !== 'closed' || recentlyClosed(w, now))

export const summary = (workers: Worker[], now = new Date()): string => {
  const list = shown(workers, now)
  if (!list.length) return 'no workers'
  return list.map((w) => `${w.name} ${label(w)}`).join(' · ')
}
