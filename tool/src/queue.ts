import { readdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { FleetPaths } from './paths.ts'
import { toLocal, isoLocal } from './config.ts'

// Any agent that files to the queue: a lead or a dispatched worker (e.g. review-4600).
// Approving an item prompts the agent with this name.
export type Lead = string

export const isAgentName = (v: string): boolean => /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)
export type Kind = 'review' | 'decision' | 'draft' | 'fyi' | 'idea'
// replied: you wrote in the item's thread and the agent has not answered yet. Hidden from the open queue.
export type Status = 'open' | 'approved' | 'deferred' | 'rejected' | 'done' | 'replied'
export type Priority = 1 | 2 | 3 | 4 | 5
export type Evidence = { type: 'diff' | 'screenshot' | 'link' | 'text'; ref: string }
export type Turn = { from: string; at: string; text: string }
// Where an item's outward steps land. `none`: nothing leaves the machine.
export type Channel = 'github' | 'slack' | 'notion' | 'linear' | 'posthog' | 'email' | 'none'
export const CHANNELS: readonly Channel[] = ['github', 'slack', 'notion', 'linear', 'posthog', 'email', 'none']
// One outward sub-step that landed during execute, so an interrupted run resumes instead of repeating.
export type Step = { at: string; text: string }

export type Item = {
  id: string
  lead: Lead
  created: string
  priority: Priority
  kind: Kind
  title: string
  summary: string
  evidence: Evidence[]
  proposed_action: string
  status: Status
  decision_note?: string
  decided_at?: string
  defer_until?: string
  edited_action?: string
  thread?: Turn[]
  channels?: Channel[]
  steps?: Step[]
}

export type NewItem = Omit<Item, 'id' | 'created' | 'status' | 'thread' | 'steps'>

// No agent holds a mail tool, so an email can only be a draft you send by hand.
export const channelProblem = (kind: Kind, channels: Channel[]): string | undefined => {
  if (channels.includes('none') && channels.length > 1) return '--channel none cannot be combined with another channel'
  if (channels.includes('email') && kind !== 'draft') {
    return 'no agent can send email: file it as --kind draft with the full body, recipient and attachment paths, for the owner to send by hand'
  }
  return undefined
}

const outward = (item: Item): Channel[] => (item.channels ?? []).filter((c) => c !== 'none')

export type Decision =
  | { action: 'approve' }
  | { action: 'edit'; edited_action: string }
  | { action: 'defer'; defer_until: string }
  | { action: 'reject'; note: string }

const pad = (n: number): string => String(n).padStart(2, '0')

const stamp = (d: Date): string => {
  const sg = toLocal(d)
  const date = `${sg.getUTCFullYear()}${pad(sg.getUTCMonth() + 1)}${pad(sg.getUTCDate())}`
  const time = `${pad(sg.getUTCHours())}${pad(sg.getUTCMinutes())}${pad(sg.getUTCSeconds())}`
  return `${date}-${time}`
}

const suffix = (): string => randomBytes(4).toString('hex').slice(0, 4)

export const newId = (lead: Lead, now = new Date()): string => `${stamp(now)}-${lead}-${suffix()}`

// Timestamps carry the configured offset, e.g. 2030-01-01T09:00:00.000+08:00.
export const isoStamp = isoLocal

const itemPath = (paths: FleetPaths, id: string): string => join(paths.queue, `${id}.json`)

export const writeItem = (paths: FleetPaths, item: Item): Item => {
  const target = itemPath(paths, item.id)
  const tmp = `${target}.tmp`
  writeFileSync(tmp, `${JSON.stringify(item, null, 2)}\n`)
  renameSync(tmp, target)
  return item
}

export const addItem = (paths: FleetPaths, draft: NewItem, now = new Date()): Item =>
  writeItem(paths, { ...draft, id: newId(draft.lead, now), created: isoStamp(now), status: 'open' })

export const getItem = (paths: FleetPaths, id: string): Item | undefined => {
  try {
    return JSON.parse(readFileSync(itemPath(paths, id), 'utf8')) as Item
  } catch {
    return undefined
  }
}

const readOne = (paths: FleetPaths, file: string): Item[] => {
  try {
    return [JSON.parse(readFileSync(join(paths.queue, file), 'utf8')) as Item]
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`fleet: skipping malformed ${file}: ${reason}`)
    return []
  }
}

const readAll = (paths: FleetPaths): Item[] =>
  readdirSync(paths.queue)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => readOne(paths, f))

const deferElapsed = (item: Item, now: Date): boolean =>
  !!item.defer_until && new Date(item.defer_until) <= now

const matches = (item: Item, wanted: Status | undefined, now: Date): boolean => {
  if (!wanted) return true
  if (wanted === 'open') return item.status === 'open' || (item.status === 'deferred' && deferElapsed(item, now))
  return item.status === wanted
}

export type ListFilter = { status?: Status; now?: Date }

export const listItems = (paths: FleetPaths, filter: ListFilter = {}): Item[] => {
  const now = filter.now ?? new Date()
  return readAll(paths)
    .filter((i) => matches(i, filter.status, now))
    .sort((a, b) => a.priority - b.priority || a.created.localeCompare(b.created))
}

const prefLine = (item: Item, body: string, now: Date): string =>
  `- [${isoStamp(now).slice(0, 10)}] ${item.lead}/${item.kind} "${item.title}": ${body}\n`

const requireOpen = (paths: FleetPaths, id: string): Item => {
  const item = getItem(paths, id)
  if (!item) throw new Error(`fleet: no item ${id}`)
  if (item.status !== 'open' && item.status !== 'deferred') {
    throw new Error(`fleet: item ${id} is not open (${item.status})`)
  }
  return item
}

export const decide = (
  paths: FleetPaths,
  id: string,
  d: Decision,
  preferencesFile: string,
  now = new Date(),
): Item => {
  const item = requireOpen(paths, id)
  const decided_at = isoStamp(now)
  if (d.action === 'approve') return writeItem(paths, { ...item, status: 'approved', decided_at })
  if (d.action === 'defer') {
    return writeItem(paths, { ...item, status: 'deferred', defer_until: d.defer_until, decided_at })
  }
  if (d.action === 'edit') {
    if (!d.edited_action.trim()) throw new Error('fleet: edited_action is empty')
    const body = `edited\n  before: ${item.proposed_action}\n  after: ${d.edited_action}`
    appendFileSync(preferencesFile, prefLine(item, body, now))
    return writeItem(paths, { ...item, status: 'approved', decided_at, edited_action: d.edited_action })
  }
  if (!d.note.trim()) throw new Error('fleet: reject needs a note')
  appendFileSync(preferencesFile, prefLine(item, d.note, now))
  return writeItem(paths, { ...item, status: 'rejected', decision_note: d.note, decided_at })
}

// Checkpoint: record one outward sub-step as landed. Execute reads these first and skips them.
export const addStep = (paths: FleetPaths, id: string, text: string, now = new Date()): Item => {
  const item = getItem(paths, id)
  if (!item) throw new Error(`fleet: no item ${id}`)
  if (!['approved', 'replied', 'open'].includes(item.status)) throw new Error(`fleet: item ${id} is ${item.status}, no steps to record`)
  if (!text.trim()) throw new Error('fleet: step needs text')
  return writeItem(paths, { ...item, steps: [...(item.steps ?? []), { at: isoStamp(now), text: text.trim() }] })
}

// Evidence saved since approval: a file under evidence/<id>/ written at or after decided_at.
const evidenceSince = (paths: FleetPaths, item: Item): boolean => {
  const since = item.decided_at ? Date.parse(item.decided_at) : 0
  try {
    const dir = join(paths.evidence, item.id)
    return readdirSync(dir).some((f) => statSync(join(dir, f)).mtimeMs >= since - 1000)
  } catch {
    return false
  }
}

export type DoneOpts = { unverified?: string }

// An item with a declared outward channel cannot close without proof: a recorded step or
// fresh evidence. `unverified` closes it anyway and writes the reason into the item.
export const markDone = (paths: FleetPaths, id: string, now = new Date(), o: DoneOpts = {}): Item => {
  const item = getItem(paths, id)
  if (!item) throw new Error(`fleet: no item ${id}`)
  if (item.status !== 'approved') throw new Error(`fleet: item ${id} is not approved (${item.status})`)
  const reason = o.unverified?.trim()
  if (outward(item).length && !item.steps?.length && !evidenceSince(paths, item) && !reason) {
    throw new Error(
      `fleet: item ${id} acts on ${outward(item).join(', ')} but has no recorded step and no evidence since approval. ` +
      `Fetch each result again, save it under evidence/${id}/ or run "fleet step ${id} <what landed>", then retry. ` +
      'If it truly cannot be checked: fleet done <id> --unverified "<why>"',
    )
  }
  const steps = reason ? [...(item.steps ?? []), { at: isoStamp(now), text: `unverified: ${reason}` }] : item.steps
  return writeItem(paths, { ...item, ...(steps ? { steps } : {}), status: 'done', decided_at: isoStamp(now) })
}

// Your turn: the text goes to the agent that filed the item. Whatever outward step it names
// counts as approval for exactly that step; anything else is a question or a change request.
export const reply = (paths: FleetPaths, id: string, text: string, now = new Date()): Item => {
  if (!text.trim()) throw new Error('fleet: reply is empty')
  const item = requireOpen(paths, id)
  const turn: Turn = { from: 'you', at: isoStamp(now), text: text.trim() }
  return writeItem(paths, { ...item, status: 'replied', thread: [...(item.thread ?? []), turn] })
}

export type Revision = {
  by: string
  message: string
  summary?: string
  proposed_action?: string
  title?: string
  done?: boolean
}

// The agent's turn: say what it did, update what is left, and hand the item back (or close it).
export const revise = (paths: FleetPaths, id: string, r: Revision, now = new Date()): Item => {
  const item = getItem(paths, id)
  if (!item) throw new Error(`fleet: no item ${id}`)
  if (!['replied', 'open', 'deferred'].includes(item.status)) {
    throw new Error(`fleet: item ${id} is ${item.status}, nothing to revise`)
  }
  if (!r.message.trim()) throw new Error('fleet: revise needs a message')
  const turn: Turn = { from: r.by, at: isoStamp(now), text: r.message.trim() }
  const changed: Item = {
    ...item,
    summary: r.summary ?? item.summary,
    title: r.title ?? item.title,
    proposed_action: r.proposed_action ?? item.proposed_action,
    thread: [...(item.thread ?? []), turn],
    status: r.done ? 'done' : 'open',
  }
  // A new proposed action supersedes your earlier edit of the old one.
  if (r.proposed_action !== undefined) delete changed.edited_action
  if (r.done) changed.decided_at = isoStamp(now)
  return writeItem(paths, changed)
}

// Items an agent still owes you something on. A worker stays open while it has any.
export const unsettled = (paths: FleetPaths, lead: string): Item[] =>
  readAll(paths).filter((i) => i.lead === lead && ['open', 'deferred', 'replied', 'approved'].includes(i.status))
