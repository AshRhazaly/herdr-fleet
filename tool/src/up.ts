import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fleetPaths, ensureDirs, preferencesFile } from './paths.ts'
import { listAgents, startAgent, waitAgent, notify, type Agent } from './herdr.ts'
import { config, expand, homeDir, leadsDir, repoDir, CHIEF, HOME_REPO } from './config.ts'

// Each one is a named terminal in its own Herdr space.
export type LeadSpec = { name: string; cwd: string; brief: string; agent: string[] }
export type ShellSpec = { name: string; cwd: string; argv?: string[] }

const brief = (name: string): string => join(leadsDir(), `${name}.md`)

// The configured leads, then the chief, which sweeps them.
export const leads = (): LeadSpec[] => [
  ...config().leads.map((l) => ({ name: l.name, cwd: repoDir(l.repo), brief: brief(l.name), agent: l.agent ?? config().agent })),
  { name: CHIEF, cwd: repoDir(HOME_REPO), brief: brief(CHIEF), agent: config().agent },
]

// Plain terminals: the shells from the config, and the timer that drives the sweeps.
export const shells = (): ShellSpec[] => [
  ...config().shells.map((s) => ({ name: s.name, cwd: expand(s.cwd), argv: s.argv })),
  { name: 'fleet-loop', cwd: homeDir(), argv: ['fleet', 'loop'] },
]

export type Plan = { startShells: ShellSpec[]; startLeads: LeadSpec[] }

export const plan = (agents: Agent[]): Plan => {
  const running = (name: string): boolean => agents.some((a) => a.name === name)
  return {
    startShells: shells().filter((s) => !running(s.name)),
    startLeads: leads().filter((l) => !running(l.name)),
  }
}

export const briefPrompt = (lead: LeadSpec): string => {
  if (!existsSync(lead.brief)) throw new Error(`fleet up: missing brief ${lead.brief}`)
  return [
    `You are the "${lead.name}" lead in ${config().owner}'s agent fleet.`,
    `Read your standing brief at ${lead.brief} now, then read ${preferencesFile()}.`,
    'Reply with one line confirming your sources and that you are waiting for "fleet: sweep" or "fleet: execute <id>".',
  ].join(' ')
}

// The brief is the agent's first message, so it cannot be lost to a session that is still booting.
export const leadArgv = (lead: LeadSpec): string[] => ['env', 'FLEET_WORKER=1', ...lead.agent, briefPrompt(lead)]

const startLead = async (lead: LeadSpec): Promise<void> => {
  const started = await startAgent({ name: lead.name, cwd: lead.cwd, argv: leadArgv(lead) })
  console.log(`started ${lead.name} (${started.address})`)
  await waitAgent(lead.name, 180_000).catch(() => undefined)
  console.log(`briefed ${lead.name}`)
}

const verify = async (): Promise<Agent[]> => {
  const agents = await listAgents()
  const all = leads()
  const missing = all.filter((l) => !agents.some((a) => a.name === l.name)).map((l) => l.name)
  if (missing.length) throw new Error(`fleet up: agents not running: ${missing.join(', ')}`)
  return agents.filter((a) => all.some((l) => l.name === a.name))
}

export const up = async (): Promise<void> => {
  ensureDirs(fleetPaths())
  const p = plan(await listAgents())
  for (const s of p.startShells) {
    const started = await startAgent({ name: s.name, cwd: s.cwd, argv: s.argv })
    console.log(`started ${s.name} (${started.address})`)
  }
  for (const lead of p.startLeads) await startLead(lead)
  const running = await verify()
  console.log(`fleet ready: ${running.map((a) => `${a.name}=${a.state}`).join(' ')}`)
  await notify('Fleet ready', running.map((a) => a.name).join(', '))
}
