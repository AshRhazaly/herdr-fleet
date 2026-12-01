import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { FleetPaths } from './paths.ts'
import type { Item } from './queue.ts'

// One queue item as Markdown, evidence files included. The Herdr queue panel renders this.

const MAX_FILE = 200_000

const read = (file: string): string => {
  const text = readFileSync(file, 'utf8')
  return text.length > MAX_FILE ? `${text.slice(0, MAX_FILE)}\n… cut at ${MAX_FILE} characters, full file: ${file}` : text
}

const evidenceFiles = (paths: FleetPaths, item: Item): string[] => {
  const dir = join(paths.evidence, item.id)
  const filed = existsSync(dir) ? readdirSync(dir).sort().map((f) => join(dir, f)) : []
  const notes = filed.filter((f) => f.endsWith('.md'))
  const patches = filed.filter((f) => f.endsWith('.patch') || f.endsWith('.diff'))
  if (patches.length) return [...notes, ...patches]
  // Fall back to diff evidence that still exists on disk (agents sometimes point at their scratchpad).
  const refs = item.evidence.filter((e) => e.type === 'diff' && existsSync(e.ref)).map((e) => e.ref)
  return [...notes, ...refs]
}

// A fence longer than any run of backticks inside, so a patch that contains ``` cannot close it.
const fenced = (lang: string, text: string): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${lang}\n${text.trimEnd()}\n${fence}`
}

const fileSection = (file: string): string => {
  const body = file.endsWith('.md') ? read(file) : fenced('diff', read(file))
  return `## ${basename(file)}\n\n${body}`
}

const when = (iso: string): string => iso.slice(0, 16).replace('T', ' ')

export const showItem = (paths: FleetPaths, item: Item): string => {
  const thread = (item.thread ?? []).map((t) => `**${t.from}** ${t.at.slice(11, 16)}\n\n${t.text}`)
  const evidence = item.evidence.map((e) => `- ${e.type}: ${e.ref}`)
  const steps = (item.steps ?? []).map((s) => `- ${s.at.slice(11, 16)} ${s.text}`)
  const channels = item.channels?.length ? ` · acts on: ${item.channels.join(', ')}` : ''
  const sections = [
    `# ${item.title}`,
    `${item.lead}/${item.kind} · P${item.priority} · ${when(item.created)}${channels}${item.edited_action ? ' · action edited by you' : ''}`,
    item.summary,
    `## Proposed action\n\n${item.edited_action ?? item.proposed_action}`,
    steps.length ? `## Done so far\n\n${steps.join('\n')}` : '',
    evidence.length ? `## Evidence\n\n${evidence.join('\n')}` : '',
    thread.length ? `## Thread\n\n${thread.join('\n\n')}` : '',
    ...evidenceFiles(paths, item).map(fileSection),
  ]
  return `${sections.filter(Boolean).join('\n\n')}\n`
}
