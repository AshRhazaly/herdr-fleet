import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, openSync, closeSync, statSync, unlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FleetPaths } from './paths.ts'
import { unsettled, type Item } from './queue.ts'
import { listAgents, startAgent, waitAgent, closeAgent, notify } from './herdr.ts'
import {
  saveWorker, getWorker, listWorkers, updateWorker, maxWorkers, nextToStart, vanished, beatFile,
  type Worker, type Repo,
} from './workers.ts'
import { config, repoDir, repoGithub, leadsDir, leadNames, toLocal, HOME_REPO } from './config.ts'

const exec = promisify(execFile)

// Worktrees live outside every checkout, so a worker never touches the one you work in.
const WORKTREES = (): string => process.env.FLEET_WORKTREES ?? join(process.env.FLEET_HOME ?? join(homedir(), '.fleet'), 'worktrees')
const workerBrief = (): string => join(leadsDir(), '_worker.md')

// ── Parsing: what you typed → where it runs ────────────────────────────

// "@name" at the start of a request forces where it runs: a repo name, a lead name (its repo), or @home.
const targets = (): Record<string, Repo> => ({
  [HOME_REPO]: HOME_REPO,
  ...Object.fromEntries(Object.keys(config().repos).map((r) => [r, r])),
  ...Object.fromEntries(config().leads.map((l) => [l.name, l.repo])),
})

const isPrCommand = (command: string | undefined): boolean => !!command && config().prCommands.includes(command)

// The configured repo a GitHub PR link points at, if any.
const repoOfUrl = (owner: string, name: string): Repo | undefined =>
  Object.keys(config().repos).find((r) => repoGithub(r)?.toLowerCase() === `${owner}/${name}`.toLowerCase())

export type Parsed = { line: string; repo: Repo; command?: string; pr?: number; preapproved?: string }

// "<request> then: <outward steps>" approves those steps at dispatch, so the worker does them
// after filing without waiting in the queue. Opt-in per request; the line itself stays whole.
const preapprovedIn = (line: string): string | undefined => line.match(/\sthen:\s+(\S.*)$/is)?.[1]?.trim()

// Only for PR commands on a known PR: "then:" in an ordinary request stays plain text.
export const parseLine = (raw: string): Parsed => {
  const base = parseTarget(raw)
  const pre = base.pr && isPrCommand(base.command) ? preapprovedIn(base.line) : undefined
  return pre ? { ...base, preapproved: pre } : base
}

const parseTarget = (raw: string): Parsed => {
  let line = raw.trim()
  let forced: Repo | undefined
  const at = line.match(/^@([a-z-]+)\s+/)
  if (at) {
    const known = targets()
    forced = known[at[1] ?? '']
    if (!forced) throw new Error(`unknown target @${at[1]}, want @${Object.keys(known).join(' @')}`)
    line = line.slice(at[0].length).trim()
  }
  if (!line) throw new Error('nothing to dispatch')
  const command = line.match(/^\/([\w:-]+)/)?.[1]?.split(':').pop()
  const url = line.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/)
  const linked = url ? repoOfUrl(url[1] ?? '', url[2] ?? '') : undefined
  // A PR in a repo the config does not know runs in the home workspace, without a worktree.
  if (url && linked) return { line, command, repo: forced ?? linked, pr: Number(url[3]) }
  const prRepo = config().prRepo
  const bare = !url && prRepo && isPrCommand(command) ? line.match(/\s#?(\d{1,6})(?=\s|$)/) : null
  if (bare && prRepo) return { line, command, repo: forced ?? prRepo, pr: Number(bare[1]) }
  return { line, command, repo: forced ?? HOME_REPO }
}

const hhmm = (now: Date): string => toLocal(now).toISOString().slice(11, 16).replace(':', '')

export const workerName = (p: Parsed, taken: string[], now = new Date()): string => {
  const cmd = p.command ?? ''
  const base = (config().shortNames[cmd] ?? (cmd.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 14).replace(/-+$/, '') || 'task'))
  const stem = `${base}-${p.pr ?? hhmm(now)}`
  if (!taken.includes(stem)) return stem
  for (let i = 2; ; i++) if (!taken.includes(`${stem}-${i}`)) return `${stem}-${i}`
}

// ── Starting a worker ──────────────────────────────────────────────────

// Repos other than the home workspace get a detached worktree, so workers never touch your checkout.
const prepareCwd = async (w: Worker): Promise<{ cwd: string; worktree?: string }> => {
  if (w.repo === HOME_REPO) return { cwd: repoDir(HOME_REPO) }
  const repo = repoDir(w.repo)
  const worktree = join(WORKTREES(), w.repo, w.name)
  if (existsSync(worktree)) return { cwd: worktree, worktree }
  mkdirSync(join(WORKTREES(), w.repo), { recursive: true })
  const ref = `refs/fleet/${w.name}`
  const src = w.pr ? `+pull/${w.pr}/head:${ref}` : `+HEAD:${ref}`
  await exec('git', ['-C', repo, 'fetch', '--quiet', 'origin', src])
  await exec('git', ['-C', repo, 'worktree', 'add', '--detach', worktree, ref])
  return { cwd: worktree, worktree }
}

export const systemPrompt = (w: Pick<Worker, 'name' | 'preapproved'>): string => {
  const owner = config().owner
  return (
    `You are fleet worker "${w.name}", dispatched by ${owner}. Do the request in the first message fully. ` +
    `Never act outward (PR comments or reviews, push, merge, chat messages, tickets, shared docs, email) unless ${owner} approves that step in the queue (fleet: execute, or a fleet: reply naming it). ` +
    (w.preapproved
      ? `One exception, approved by ${owner} at dispatch: "${w.preapproved}". File your item first, then do exactly those steps and nothing beyond them, following "Pre-approved steps" in the worker brief. `
      : '') +
    `Read ${workerBrief()} before you file your result to the queue, then stop.`
  )
}

// Heartbeat: Claude's own hooks touch the beat file, so the supervisor can tell a quiet worker
// from a dead one without reading its terminal.
export const beatSettings = (beat: string): string => {
  const hook = [{ hooks: [{ type: 'command', command: `touch '${beat.replaceAll("'", `'\\''`)}'` }] }]
  return JSON.stringify({ hooks: { UserPromptSubmit: hook, PostToolUse: hook, Stop: hook } })
}

// The request is the agent's first message, so it cannot be lost to a session that is still booting.
// FLEET_WORKER=1 marks the session as a fleet agent, for any hook of yours that should skip them.
// Claude Code gets heartbeat hooks and a system prompt. Any other agent gets the worker rules and
// the request as one opening message, and has no heartbeat.
export const workerArgv = (w: Worker, beat: string, agent = config().workerAgent): string[] =>
  agent?.length
    ? ['env', 'FLEET_WORKER=1', ...agent, `${systemPrompt(w)}\n\nThe request:\n${w.line}`]
    : [
        'env', 'FLEET_WORKER=1', 'claude', '--permission-mode', 'auto',
        '--settings', beatSettings(beat),
        '--append-system-prompt', systemPrompt(w), w.line,
      ]

const startWorker = async (paths: FleetPaths, w: Worker): Promise<void> => {
  const { cwd, worktree } = await prepareCwd(w)
  const argv = workerArgv(w, beatFile(paths, w.name))
  const started = await startAgent({ name: w.name, cwd, argv })
  writeFileSync(beatFile(paths, w.name), '')
  updateWorker(paths, w.name, { state: 'running', cwd, worktree, workspace: started.space, pane: started.address, stalled: undefined })
}

// ── Draining the waiting line ──────────────────────────────────────────

const LOCK_STALE_MS = 10 * 60_000

const withLock = async (paths: FleetPaths, fn: () => Promise<void>): Promise<boolean> => {
  const lock = join(paths.workers, '.drain.lock')
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock)
  let fd: number
  try {
    fd = openSync(lock, 'wx')
  } catch {
    return false
  }
  try {
    await fn()
  } finally {
    closeSync(fd)
    unlinkSync(lock)
  }
  return true
}

const drainOnce = async (paths: FleetPaths): Promise<void> => {
  const names = (await listAgents()).map((a) => a.name)
  for (const gone of vanished(listWorkers(paths), names)) {
    const died = gone.state === 'running'
    updateWorker(paths, gone.name, {
      state: 'closed',
      error: 'agent no longer running',
      closed_at: new Date().toISOString(),
      died,
      stalled: undefined,
    })
    // It never filed, so nothing in the queue will say it is gone.
    if (died) await notify(`Worker ${gone.name} died`, `Stopped before filing. fleet workers retry ${gone.name}`)
  }
  for (;;) {
    const [next] = nextToStart(listWorkers(paths), maxWorkers())
    if (!next) return
    try {
      await startWorker(paths, next)
      console.log(`started ${next.name}`)
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err)
      updateWorker(paths, next.name, { state: 'failed', error })
      console.error(`${next.name} failed: ${error}`)
      // Do not leave a half-started space behind in the sidebar.
      await closeAgent(next.name)
      await notify(`Worker ${next.name} failed`, error.slice(0, 200))
    }
  }
}

// Starts waiting workers while slots are free. Safe to call from anywhere, any number of times.
export const drain = async (paths: FleetPaths): Promise<void> => {
  // If another drain holds the lock it will pick our worker up: the holder re-checks below.
  const ran = await withLock(paths, () => drainOnce(paths))
  if (!ran) return
  if (nextToStart(listWorkers(paths), maxWorkers()).length) await drain(paths)
}

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url))

export const spawnDetached = (paths: FleetPaths, args: string[]): void => {
  const log = openSync(join(paths.workers, 'fleet-bg.log'), 'a')
  spawn(process.execPath, [CLI, ...args], { detached: true, stdio: ['ignore', log, log], env: process.env }).unref()
}

// ── Entry points ───────────────────────────────────────────────────────

export const dispatch = async (paths: FleetPaths, raw: string, o: { wait?: boolean } = {}): Promise<string> => {
  const parsed = parseLine(raw)
  const taken = [...leadNames(), ...listWorkers(paths).map((w) => w.name)]
  const name = workerName(parsed, taken)
  const created = new Date().toISOString()
  saveWorker(paths, {
    name, line: parsed.line, repo: parsed.repo, cwd: repoDir(parsed.repo), pr: parsed.pr, state: 'waiting', created,
    ...(parsed.preapproved ? { preapproved: parsed.preapproved } : {}),
  })
  const all = listWorkers(paths)
  const running = all.filter((w) => w.state === 'running').length
  const ahead = all.filter((w) => w.state === 'waiting' && w.name !== name && w.created <= created).length
  if (o.wait) await drain(paths)
  else spawnDetached(paths, ['workers', 'drain'])
  const where = parsed.pr ? `${parsed.repo}#${parsed.pr}` : parsed.repo
  if (running + ahead < maxWorkers()) return `${name} starting in ${where}`
  return `${name} queued (${running}/${maxWorkers()} busy, ${ahead} ahead) in ${where}`
}

export const reap = async (paths: FleetPaths, name: string, o: { afterIdle?: boolean } = {}): Promise<void> => {
  const w = getWorker(paths, name)
  if (!w || w.state === 'closed') return
  if (o.afterIdle) await waitAgent(name, 15 * 60_000).catch(() => undefined)
  // Still owes you something (another open item, a reply in progress): keep it.
  if (unsettled(paths, name).length) return
  await closeAgent(name)
  updateWorker(paths, name, { state: 'closed', closed_at: new Date().toISOString() })
  await drain(paths)
}

// Put a failed worker back in line with the same name and request.
export const retry = async (paths: FleetPaths, name: string): Promise<void> => {
  const w = getWorker(paths, name)
  if (!w) throw new Error(`no worker ${name}`)
  if (w.state !== 'failed' && !w.died) throw new Error(`${name} is ${w.state}, only failed or died workers can be retried`)
  const { error: _dropped, died: _died, closed_at: _closedAt, stalled: _stalled, ...rest } = w
  saveWorker(paths, { ...rest, state: 'waiting' })
  await drain(paths)
}

// Queue hooks: keep worker state in step with its item.
export const afterAdd = (paths: FleetPaths, item: Item): void => {
  if (!getWorker(paths, item.lead)) return
  updateWorker(paths, item.lead, { state: 'filed', item_id: item.id })
  spawnDetached(paths, ['workers', 'drain'])
}

export const afterDecide = async (paths: FleetPaths, item: Item): Promise<void> => {
  if (item.status === 'rejected' && getWorker(paths, item.lead)) await reap(paths, item.lead)
}

// `fleet done` and `fleet revise --done` run inside the worker itself, so close it from outside
// once its turn ends.
export const afterDone = (paths: FleetPaths, item: Item): void => {
  if (item.status === 'done' && getWorker(paths, item.lead)) {
    spawnDetached(paths, ['workers', 'reap', item.lead, '--after-idle'])
  }
}

// Remove worktrees of closed workers once their PR is merged or closed (or they had no PR and are clean).
export const prune = async (paths: FleetPaths): Promise<string[]> => {
  const out: string[] = []
  for (const w of listWorkers(paths).filter((x) => x.state === 'closed' && x.worktree && existsSync(x.worktree))) {
    const repo = repoDir(w.repo)
    if (w.pr) {
      const github = repoGithub(w.repo)
      const state = github ? (await exec('gh', ['pr', 'view', String(w.pr), '--repo', github, '--json', 'state', '-q', '.state'])).stdout.trim() : 'UNKNOWN'
      if (state === 'OPEN') {
        out.push(`${w.name}: kept, PR #${w.pr} still open`)
        continue
      }
    }
    try {
      await exec('git', ['-C', repo, 'worktree', 'remove', w.worktree ?? ''])
      await exec('git', ['-C', repo, 'update-ref', '-d', `refs/fleet/${w.name}`]).catch(() => undefined)
      updateWorker(paths, w.name, { worktree: undefined })
      out.push(`${w.name}: worktree removed`)
    } catch (err: unknown) {
      out.push(`${w.name}: kept, ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
    }
  }
  return out
}
