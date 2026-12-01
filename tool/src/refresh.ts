import { setTimeout as sleep } from 'node:timers/promises'
import { listAgents, promptAgent } from './herdr.ts'
import { leads, briefPrompt } from './up.ts'
import { config, offsetMs, minutesOf, CHIEF } from './config.ts'
import { fleetPaths, ensureDirs } from './paths.ts'
import { supervise } from './supervise.ts'

// Leads keep nothing that matters in context: seen-state, the queue, briefs and preferences are
// all on disk. So a lead can be wiped and re-briefed whenever it is idle.
export const refresh = async (name: string): Promise<void> => {
  const lead = leads().find((l) => l.name === name)
  if (!lead) throw new Error(`refresh: "${name}" is not a lead (${leads().map((l) => l.name).join(', ')})`)
  const agent = (await listAgents()).find((a) => a.name === name)
  if (!agent) throw new Error(`refresh: ${name} is not running; run fleet up`)
  if (agent.state !== 'idle' && agent.state !== 'done') throw new Error(`refresh: ${name} is ${agent.state}, not touching it`)
  // The terminal keeps its name across /clear, so the brief can follow straight away.
  // typed: the chief and the loop run inside hc terminals, and a tagged /clear never ran.
  await promptAgent(name, '/clear', { wait: true, timeoutMs: 30_000, typed: true })
  await promptAgent(name, briefPrompt(lead), { wait: true, timeoutMs: 180_000 })
}

const DAY_MS = 24 * 3600_000
const openMin = (): number => minutesOf(config().hours.open)
const closeMin = (): number => minutesOf(config().hours.close)

// Work hours from the config (default Mon-Fri 09:00-18:00). Days off are the chief's check, from its brief.
export const inHours = (now = new Date()): boolean => {
  const local = new Date(now.getTime() + offsetMs())
  const day = local.getUTCDay()
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes()
  return config().hours.days.includes(day) && mins >= openMin() && mins < closeMin()
}

// Ticks sit on the clock, counted from opening time: every 120 from 09:00 gives 09:00, 11:00, 13:00, 15:00, 17:00.
// Returns the first one after `now`, skipping nights and days off.
export const nextSlot = (now: Date, everyMinutes: number): Date => {
  if (!config().hours.days.length || closeMin() <= openMin()) throw new Error('config: "hours" leaves no time for a tick')
  const local = new Date(now.getTime() + offsetMs())
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs()
  for (let day = 0; ; day++) {
    for (let mins = openMin(); mins < closeMin(); mins += everyMinutes) {
      const slot = new Date(midnight + day * DAY_MS + mins * 60_000)
      if (slot > now && inHours(slot)) return slot
    }
  }
}

// One chief tick: fresh chief, then the sweep. Returns what happened, for the loop's log.
export const tick = async (now = new Date()): Promise<string> => {
  if (!inHours(now)) return 'outside hours, skipped'
  await refresh(CHIEF)
  await promptAgent(CHIEF, 'fleet: sweep-all')
  return 'chief refreshed, sweep-all sent'
}

const stamp = (d = new Date()): string => new Date(d.getTime() + offsetMs()).toISOString().slice(0, 16).replace('T', ' ')

// Started by `fleet up` in its own terminal. Replaces the chief's own /loop, which /clear would wipe.
const SUPERVISE_MS = 5 * 60_000

// Between ticks, at any hour: find workers that died or went quiet. Only changes are logged.
const watch = async (): Promise<void> => {
  const lines = await supervise(ensureDirs(fleetPaths())).catch((err: unknown) => [`supervise failed: ${err instanceof Error ? err.message : String(err)}`])
  for (const line of lines) console.log(`${stamp()} ${line}`)
}

export const loop = async (everyMinutes: number): Promise<never> => {
  const h = config().hours
  console.log(`fleet loop: a tick every ${everyMinutes} min from ${h.open} to ${h.close} on days ${h.days.join(',')} (0 is Sunday); workers checked every 5 min`)
  for (;;) {
    const at = nextSlot(new Date(), everyMinutes)
    console.log(`${stamp()} next tick ${stamp(at)}`)
    while (at.getTime() - Date.now() > 0) {
      await sleep(Math.min(SUPERVISE_MS, at.getTime() - Date.now()))
      if (at.getTime() - Date.now() > 0) await watch()
    }
    const line = await tick().catch((err: unknown) => `tick failed: ${err instanceof Error ? err.message : String(err)}`)
    console.log(`${stamp()} ${line}`)
  }
}
