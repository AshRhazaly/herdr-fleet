import type { FleetPaths } from './paths.ts'
import { listAgents, notify, type Agent, type AgentState } from './herdr.ts'
import { listWorkers, updateWorker, lastBeat, shown, label, type Worker } from './workers.ts'
import { drain, retry } from './dispatch.ts'

// The supervisor: one pass finds workers that died or went quiet, says so, and keeps the
// waiting line moving. `fleet loop` runs a pass every few minutes; `fleet supervise` runs one now.

const MIN = 60_000
// A worker whose agent sits idle this long without filing has stopped short.
export const IDLE_STALL_MS = 10 * MIN
// A worker that claims to be working but has touched nothing for this long is probably hung.
export const QUIET_STALL_MS = 30 * MIN

export type Health = {
  name: string
  state: string
  agent: AgentState | 'gone'
  // Minutes since the worker's last prompt, tool call or stop. Undefined: no heartbeat on disk.
  quietMin?: number
  task: string
  // Why a running worker counts as stalled, if it does.
  stalled?: string
}

const minutes = (ms: number): number => Math.round(ms / MIN)

const stallReason = (w: Worker, agent: AgentState | 'gone', quietMs: number): string | undefined => {
  if (w.state !== 'running' || agent === 'gone' || agent === 'blocked') return undefined
  if (agent === 'working') return quietMs >= QUIET_STALL_MS ? `working but silent for ${minutes(quietMs)} min` : undefined
  return quietMs >= IDLE_STALL_MS ? `${agent} for ${minutes(quietMs)} min without filing` : undefined
}

// Pure: what each visible worker looks like right now.
export const health = (workers: Worker[], agents: Agent[], beats: Record<string, Date | undefined>, now = new Date()): Health[] =>
  shown(workers, now).map((w) => {
    const live = agents.find((a) => a.name === w.name)
    const agent = live ? live.state : 'gone'
    const beat = beats[w.name]
    // No heartbeat (started before hooks existed): fall back to how long ago it was created.
    const quietMs = now.getTime() - (beat ?? new Date(w.created)).getTime()
    return {
      name: w.name,
      state: label(w),
      agent: w.state === 'closed' || w.state === 'waiting' || w.state === 'failed' ? 'gone' : agent,
      ...(beat ? { quietMin: minutes(quietMs) } : {}),
      task: w.line.replace(/\s+/g, ' ').slice(0, 60),
      stalled: stallReason(w, agent, quietMs),
    }
  })

const beatsOf = (paths: FleetPaths, workers: Worker[]): Record<string, Date | undefined> =>
  Object.fromEntries(workers.map((w) => [w.name, lastBeat(paths, w.name)]))

export const status = async (paths: FleetPaths, now = new Date()): Promise<Health[]> => {
  const workers = listWorkers(paths)
  return health(workers, await listAgents(), beatsOf(paths, workers), now)
}

export const table = (rows: Health[]): string => {
  if (!rows.length) return 'no workers'
  const cells = rows.map((r) => [
    r.name,
    r.stalled ? 'stalled' : r.state,
    r.agent === 'gone' ? '-' : r.agent,
    r.quietMin === undefined ? '-' : `${r.quietMin}m ago`,
    r.stalled ? `${r.task}  (${r.stalled})` : r.task,
  ])
  const head = ['worker', 'state', 'agent', 'last activity', 'task']
  const width = head.map((h, i) => Math.max(h.length, ...cells.map((c) => (c[i] ?? '').length)))
  const line = (c: string[]): string => c.map((x, i) => (i === c.length - 1 ? x : x.padEnd(width[i] ?? 0))).join('  ').trimEnd()
  return [line(head), ...cells.map(line)].join('\n')
}

// FLEET_AUTO_RETRY=1: restart a worker that died before filing, once. Off by default, because a
// worker you closed by hand in the app looks the same as one that crashed. Never for a worker with
// pre-approved outward steps: a second run could post twice.
const autoRetry = (): boolean => process.env.FLEET_AUTO_RETRY === '1'

const RETRY_WINDOW_MS = 30 * MIN

const retryable = (w: Worker, now: Date): boolean =>
  w.state === 'closed' && !!w.died && !w.preapproved && (w.retries ?? 0) < 1 &&
  !!w.closed_at && now.getTime() - Date.parse(w.closed_at) < RETRY_WINDOW_MS

// One pass. Returns a line per thing that changed, for the loop's log.
export const supervise = async (paths: FleetPaths, now = new Date()): Promise<string[]> => {
  const out: string[] = []
  const before = listWorkers(paths)
  // Marks vanished workers closed (died if they never filed) and starts waiting ones.
  await drain(paths)
  const after = listWorkers(paths)
  for (const w of after) {
    const was = before.find((b) => b.name === w.name)
    if (w.state === 'closed' && w.died && was?.state === 'running') out.push(`${w.name} died before filing`)
  }
  if (autoRetry()) {
    for (const w of after.filter((x) => retryable(x, now))) {
      updateWorker(paths, w.name, { retries: (w.retries ?? 0) + 1 })
      await retry(paths, w.name)
      await notify(`Worker ${w.name} restarted`, 'It died before filing; running the same request again.')
      out.push(`${w.name} restarted after dying`)
    }
  }
  for (const row of await status(paths, now)) {
    const w = listWorkers(paths).find((x) => x.name === row.name)
    if (!w || w.state !== 'running') continue
    if (row.stalled && !w.stalled) {
      updateWorker(paths, w.name, { stalled: row.stalled })
      await notify(`Worker ${w.name} stalled`, row.stalled)
      out.push(`${w.name} stalled: ${row.stalled}`)
    }
    if (!row.stalled && w.stalled) {
      updateWorker(paths, w.name, { stalled: undefined })
      out.push(`${w.name} active again`)
    }
  }
  return out
}
