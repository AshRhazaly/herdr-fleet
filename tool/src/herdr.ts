import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

// The fleet runs on the Herdr app. Two programs:
//   hc         herdr-core: runs every terminal and agent, and keeps them alive when the window closes.
//   herdr-app  the window. Only used to name the space an agent shows up in.
// An agent is a named hc terminal. The label herdr.space=<id> makes the app show it as its own space.

const run = promisify(execFile)

const hcBin = (): string => process.env.HC_BIN ?? 'hc'
const appBin = (): string => process.env.HERDR_APP_BIN ?? 'herdr-app'

export class HerdrError extends Error {
  readonly args: string[]
  readonly stderr: string
  constructor(message: string, args: string[], stderr: string) {
    super(message)
    this.name = 'HerdrError'
    this.args = args
    this.stderr = stderr
  }
}

type ExecFailure = { stderr?: string; message?: string }

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return {}
  }
}

const call = async (bin: string, label: string, args: string[], env?: NodeJS.ProcessEnv): Promise<unknown> => {
  try {
    const { stdout } = await run(bin, args, { maxBuffer: 8 * 1024 * 1024, ...(env ? { env } : {}) })
    return parse(stdout.trim())
  } catch (err: unknown) {
    const e = err as ExecFailure
    const reason = e.stderr?.trim() || e.message || 'unknown error'
    throw new HerdrError(`${label} ${args.join(' ')} failed: ${reason}`, args, e.stderr ?? '')
  }
}

export const hc = async (args: string[], env?: NodeJS.ProcessEnv): Promise<unknown> => call(hcBin(), 'hc', args, env)
const app = async (args: string[]): Promise<unknown> => call(appBin(), 'herdr-app', args)

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {})
const str = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''))
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const seconds = (ms: number): string => String(Math.max(1, Math.round(ms / 1000)))

export type AgentState = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown'
// name: the hc terminal name, '' for one nobody named. It survives /clear and core restarts.
export type Agent = { name: string; state: AgentState; address: string }

// hc reports status as a word, or as { app, state }. A plain shell reports none.
const stateOf = (v: unknown): AgentState => {
  const word = typeof v === 'string' ? v : str(rec(v).state)
  return (word || 'unknown') as AgentState
}

const asAgent = (v: unknown): Agent => {
  const r = rec(v)
  return { name: typeof r.name === 'string' ? r.name : '', state: stateOf(r.status), address: str(r.address) }
}

// Every live terminal, agents and plain shells alike.
export const listAgents = async (): Promise<Agent[]> =>
  arr(rec(await hc(['ls', '--json'])).terminals)
    .filter((t) => str(rec(t).state) === 'live')
    .map(asAgent)

// typed: send the text bare, as a person typing it would. From inside a terminal hc tags what it
// sends to an agent as <hc from="t8 chief">text</hc>, and a tagged /clear is chat, not a command.
// hc knows the sender by HC_TERMINAL_ID, so a typed send leaves that out.
export type PromptOpts = { wait?: boolean; timeoutMs?: number; typed?: boolean }

const withoutSender = (): NodeJS.ProcessEnv => {
  const { HC_TERMINAL_ID: _sender, ...rest } = process.env
  return rest
}

// hc refuses to type into an agent that is blocked on a permission prompt. That is wanted:
// the person answers the prompt in the app, and the caller sees the failure.
export const promptAgent = async (name: string, text: string, opts: PromptOpts = {}): Promise<unknown> => {
  const args = ['send', name, text]
  if (opts.wait) args.push('--wait')
  if (opts.wait && opts.timeoutMs) args.push('--timeout', seconds(opts.timeoutMs))
  return hc(args, opts.typed ? withoutSender() : undefined)
}

export const spaceId = (name: string): string => `fleet-${name}`

// The core starts programs with its own environment, which has no node, gh or fleet on PATH.
// Going through the login shell gives the agent the same PATH a terminal tab has.
// DISABLE_AUTO_UPDATE stops oh-my-zsh asking "Would you like to update?" before the agent starts,
// which leaves the space stuck on a prompt nobody sees.
const viaLoginShell = (argv: string[]): string[] => ['env', 'DISABLE_AUTO_UPDATE=true', process.env.SHELL ?? '/bin/zsh', '-lic', 'exec "$@"', 'fleet', ...argv]

export type StartOpts = { name: string; cwd: string; argv?: string[] }
export type Started = { address: string; space: string }

// argv: the program and its arguments, e.g. ['claude', '<first message>']. Omitted: a plain shell.
// --no-parent: fleet often runs inside an agent's terminal, and a child would die with that agent.
export const startAgent = async (o: StartOpts): Promise<Started> => {
  const space = spaceId(o.name)
  const args = ['run', '--bg', '--json', '--keep', '--no-parent', '--name', o.name, '--cwd', o.cwd, '--label', `herdr.space=${space}`]
  if (o.argv?.length) args.push('--', ...viaLoginShell(o.argv))
  const started = rec(await hc(args))
  await nameSpace(space, o.name)
  return { address: str(started.address), space }
}

// The app names a new space after its folder, and takes a moment to pick the terminal up.
// With the window closed every try fails and the folder name stays.
const nameSpace = async (space: string, name: string): Promise<void> => {
  const tries = Number(process.env.FLEET_RENAME_TRIES ?? 6)
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(400)
    const ok = await app(['do', 'space.rename', '--id', space, '--name', name]).then(() => true, () => false)
    if (ok) return
  }
}

// Returns when the agent stops working, or after the timeout with it still running.
export const waitAgent = async (name: string, timeoutMs: number): Promise<unknown> =>
  hc(['wait', name, '--timeout', seconds(timeoutMs)])

// Ends the agent's program. Its pane goes with it, and the space once that was its last pane.
export const closeAgent = async (name: string): Promise<void> => {
  await hc(['kill', name]).catch(() => undefined)
  await hc(['rm', name]).catch(() => undefined)
}

// The app posts its own toast when an agent finishes or needs you. This covers what it cannot see.
export const notify = async (title: string, body: string): Promise<void> => {
  if (process.env.FLEET_NOTIFY === '0') return
  const script = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run']
  await run('osascript', [...script, title, body]).catch(() => undefined)
}
