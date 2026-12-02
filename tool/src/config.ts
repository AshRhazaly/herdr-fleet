import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// Everything that differs from one person's fleet to the next lives in one JSON file:
// $FLEET_CONFIG, or ~/.fleet/config.json. See fleet.config.example.json at the repo root.

// A lead is an always-on agent in its own Herdr space. `repo` names an entry in `repos`, or "home".
// `agent` overrides the fleet-wide `agent` command for this lead, e.g. ["codex", "--no-daemon"].
export type LeadConfig = { name: string; repo: string; agent?: string[] }
// A space `fleet up` keeps around that is not a lead: a dev server, or with
// `argv: ["claude"]` a general-purpose session you work in and send requests from.
export type ShellConfig = { name: string; cwd: string; argv?: string[] }
// `github` is "owner/name". With it, PR links to that repo run in a worktree of this checkout.
export type RepoConfig = { path: string; github?: string }

export type Config = {
  // How agents refer to you in prompts.
  owner: string
  // Your home workspace: holds leads/*.md and preferences.md. Workers without a PR run here.
  home: string
  // Fixed offset from UTC for work hours, ids and timestamps. No daylight saving.
  utcOffsetHours: number
  hours: { days: number[]; open: string; close: string }
  tickMinutes: number
  maxWorkers: number
  repos: Record<string, RepoConfig>
  // The coding agent every lead runs, as a command. Its first message is appended as the last
  // argument, so any CLI that takes an opening prompt works: ["claude"], ["codex", "--no-daemon"].
  agent: string[]
  // The agent workers run. Unset: Claude Code, with its heartbeat hooks and a system prompt.
  // Set: this command, with the worker rules and the request as one opening message.
  workerAgent?: string[]
  // The chief is always added; do not list it here.
  leads: LeadConfig[]
  shells: ShellConfig[]
  // The repo a bare PR number refers to: "/code-review 123".
  prRepo?: string
  // Slash commands that take a PR. Only these accept a bare number or a "then:" suffix.
  prCommands: string[]
  // Short worker-name prefixes per slash command: { "code-review": "review" } gives review-123.
  shortNames: Record<string, string>
  // What `fleet reviews --dispatch` runs for each PR.
  reviewCommand: string
}

export const HOME_REPO = 'home'
export const CHIEF = 'chief'

const DEFAULTS: Config = {
  owner: 'the owner',
  home: '~/fleet-home',
  utcOffsetHours: 0,
  hours: { days: [1, 2, 3, 4, 5], open: '09:00', close: '18:00' },
  tickMinutes: 120,
  maxWorkers: 4,
  repos: {},
  agent: ['claude'],
  leads: [],
  shells: [],
  prCommands: ['code-review', 'security-review'],
  shortNames: { 'code-review': 'review', 'security-review': 'secreview' },
  reviewCommand: '/code-review high',
}

// "~" and "${VAR}" are expanded; a relative path is taken from the current directory.
export const expand = (p: string): string => {
  const filled = p.replace(/\$\{(\w+)\}/g, (_m, name: string) => process.env[name] ?? '')
  return resolve(filled.startsWith('~') ? join(homedir(), filled.slice(1)) : filled)
}

export const configFile = (): string => process.env.FLEET_CONFIG ?? join(process.env.FLEET_HOME ?? join(homedir(), '.fleet'), 'config.json')

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

const check = (c: Config, file: string): Config => {
  const bad = (why: string): never => {
    throw new Error(`${file}: ${why}`)
  }
  if (!Number.isFinite(c.utcOffsetHours) || Math.abs(c.utcOffsetHours) > 14) bad('utcOffsetHours must be a number between -14 and 14')
  for (const t of [c.hours.open, c.hours.close]) if (!/^\d{2}:\d{2}$/.test(t)) bad(`hours must be "HH:MM", got "${t}"`)
  for (const name of Object.keys(c.repos)) {
    if (!NAME.test(name)) bad(`repo name "${name}" must be lowercase letters, digits, dashes`)
    if (name === HOME_REPO) bad(`"${HOME_REPO}" is reserved for the home workspace; set "home" instead`)
  }
  for (const lead of c.leads) {
    if (!NAME.test(lead.name)) bad(`lead name "${lead.name}" must be lowercase letters, digits, dashes`)
    if (lead.name === CHIEF) bad('the chief is added automatically; remove it from "leads"')
    if (lead.repo !== HOME_REPO && !c.repos[lead.repo]) bad(`lead "${lead.name}" names repo "${lead.repo}", which is not in "repos"`)
  }
  if (c.prRepo && !c.repos[c.prRepo]) bad(`prRepo "${c.prRepo}" is not in "repos"`)
  return c
}

let cached: { file: string; config: Config } | undefined

// Missing file: the defaults, which give a fleet of one chief in ~/fleet-home.
export const config = (): Config => {
  const file = configFile()
  if (cached?.file === file) return cached.config
  const raw = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Partial<Config>) : {}
  const merged: Config = { ...DEFAULTS, ...raw, hours: { ...DEFAULTS.hours, ...raw.hours } }
  cached = { file, config: check(merged, file) }
  return cached.config
}

// Tests swap FLEET_CONFIG between cases.
export const resetConfig = (): void => {
  cached = undefined
}

export const homeDir = (): string => expand(config().home)
export const leadsDir = (): string => join(homeDir(), 'leads')

export const repoDir = (repo: string): string => {
  if (repo === HOME_REPO) return homeDir()
  const r = config().repos[repo]
  if (!r) throw new Error(`unknown repo "${repo}"; add it to "repos" in ${configFile()}`)
  return expand(r.path)
}

export const repoGithub = (repo: string): string | undefined => config().repos[repo]?.github

export const leadNames = (): string[] => [...config().leads.map((l) => l.name), CHIEF]

// ── Clock ───────────────────────────────────────────────────────────────

export const offsetMs = (): number => config().utcOffsetHours * 3600_000

// A Date whose UTC fields read as local wall-clock time in the configured offset.
export const toLocal = (d: Date): Date => new Date(d.getTime() + offsetMs())

const pad = (n: number): string => String(Math.trunc(Math.abs(n))).padStart(2, '0')

// "+08:00", "-05:30"
export const offsetLabel = (): string => {
  const h = config().utcOffsetHours
  return `${h < 0 ? '-' : '+'}${pad(h)}:${pad((Math.abs(h) % 1) * 60)}`
}

export const isoLocal = (d: Date): string => toLocal(d).toISOString().replace('Z', offsetLabel())

export const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
