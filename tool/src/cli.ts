import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { fleetPaths, ensureDirs, preferencesFile } from './paths.ts'
import { promptAgent } from './herdr.ts'
import {
  addItem, listItems, getItem, decide, markDone, revise, addStep, isAgentName, channelProblem, CHANNELS,
  type Kind, type Status, type Priority, type Evidence, type Decision, type Channel,
} from './queue.ts'
import { listWorkers, summary } from './workers.ts'
import { sendReply } from './reply.ts'
import { showItem } from './show.ts'
import { dispatch, drain, reap, prune, retry, afterAdd, afterDecide, afterDone } from './dispatch.ts'
import { config, configFile, homeDir, leadsDir, leadNames, offsetLabel } from './config.ts'
const KINDS: readonly Kind[] = ['review', 'decision', 'draft', 'fyi', 'idea']
const STATUSES: readonly Status[] = ['open', 'approved', 'deferred', 'rejected', 'done', 'replied']
const EVIDENCE_TYPES: readonly Evidence['type'][] = ['diff', 'screenshot', 'link', 'text']

const fail = (msg: string): never => {
  console.error(`fleet: ${msg}`)
  process.exit(1)
}

const usage = `usage:
  fleet add --lead L --kind K --priority N --title T (--summary S | --summary-file F) (--action A | --action-file F) [--evidence type:ref]...
            --channel github|slack|notion|linear|posthog|email|none ...   where the outward steps land; email must be --kind draft
  fleet list [--json] [--status open|approved|deferred|rejected|done]
  fleet get <id>
  fleet show <id>                       the item as Markdown, evidence files included
  fleet decide <id> approve|edit|defer|reject [--edited-action A | --edited-action-file F] [--until ISO] [--note N] [--execute]
  fleet reply <id> <text...>            your turn on an item; sent to the agent that filed it
  fleet revise <id> --message M [--summary(-file) S] [--action(-file) A] [--title T] [--by NAME] [--done]
  fleet step <id> <what landed...>      checkpoint one outward sub-step during execute
  fleet done <id> [--unverified WHY]    needs a step or fresh evidence when the item has an outward channel
  fleet dispatch [--wait] <line...>      e.g. fleet dispatch /code-review high <PR url>
                                        add " then: <steps>" to a PR review to approve those outward steps up front
  fleet workers [list|status|drain|prune|retry <name>|reap <name> [--after-idle]]
  fleet supervise                       one supervisor pass: mark dead workers, flag stalled ones, start waiting ones
  fleet reviews [--dispatch] [--level high]   PRs waiting on you; --dispatch starts a review worker for each
  fleet up                              start the leads and the loop that are not running, each in its own Herdr space
  fleet refresh <lead>                  /clear an idle lead and re-brief it
  fleet tick                            one chief tick: refresh chief, send fleet: sweep-all (work hours only)
  fleet loop [--every N]                tick on the clock during the configured work hours; fleet up starts it
  fleet hours                           prints "in" or "out": whether now is inside the configured work hours
  fleet config                          the resolved config: owner, home, briefs, preferences, leads, hours

The queue is the Fleet panel in the Herdr app (cmd-i). See README.md in the herdr-fleet repo.`

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], flag: string): T => {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    return fail(`${flag} must be one of ${allowed.join('|')}`)
  }
  return value as T
}

const textOrFile = (inline: string | undefined, file: string | undefined, flag: string): string => {
  const value = inline ?? (file ? readFileSync(file, 'utf8').trim() : '')
  if (!value) return fail(`${flag} or ${flag}-file required`)
  return value
}

const parseEvidence = (raw: string[]): Evidence[] =>
  raw.map((e) => {
    const i = e.indexOf(':')
    if (i < 1) return fail(`bad --evidence "${e}", want type:ref`)
    const type = oneOf(e.slice(0, i), EVIDENCE_TYPES, '--evidence type')
    return { type, ref: e.slice(i + 1) }
  })

const cmdAdd = (argv: string[]): void => {
  const { values } = parseArgs({
    args: argv,
    options: {
      lead: { type: 'string' },
      kind: { type: 'string' },
      priority: { type: 'string' },
      title: { type: 'string' },
      summary: { type: 'string' },
      'summary-file': { type: 'string' },
      action: { type: 'string' },
      'action-file': { type: 'string' },
      evidence: { type: 'string', multiple: true },
      channel: { type: 'string', multiple: true },
    },
  })
  const lead = values.lead ?? fail('--lead required')
  if (!isAgentName(lead)) return fail('--lead must be an agent name: lowercase letters, digits, dashes')
  const kind = oneOf(values.kind, KINDS, '--kind')
  const priority = Number(values.priority)
  if (![1, 2, 3, 4, 5].includes(priority)) return fail('--priority must be 1-5')
  if (!values.title) return fail('--title required')
  const channels = [...new Set((values.channel ?? []).map((c): Channel => oneOf(c, CHANNELS, '--channel')))]
  const problem = channelProblem(kind, channels)
  if (problem) return fail(problem)
  // Not fatal yet: agents briefed before --channel existed still file without it.
  if (!channels.length) console.error('fleet: no --channel given. Name where the outward steps land (or --channel none).')
  const paths = ensureDirs(fleetPaths())
  const item = addItem(paths, {
    lead,
    kind,
    priority: priority as Priority,
    title: values.title,
    summary: textOrFile(values.summary, values['summary-file'], '--summary'),
    evidence: parseEvidence(values.evidence ?? []),
    proposed_action: textOrFile(values.action, values['action-file'], '--action'),
    ...(channels.length ? { channels } : {}),
  })
  afterAdd(paths, item)
  console.log(item.id)
}

const cmdList = (argv: string[]): void => {
  const { values } = parseArgs({
    args: argv,
    options: { json: { type: 'boolean' }, status: { type: 'string', default: 'open' } },
  })
  const status = oneOf(values.status, STATUSES, '--status')
  const items = listItems(ensureDirs(fleetPaths()), { status })
  if (values.json) {
    console.log(JSON.stringify(items, null, 2))
    return
  }
  for (const i of items) console.log(`${i.id}  P${i.priority}  ${i.lead}/${i.kind}  ${i.title}`)
}

const cmdGet = (argv: string[]): void => {
  const item = getItem(ensureDirs(fleetPaths()), argv[0] ?? '')
  if (!item) return fail(`no item ${argv[0] ?? ''}`)
  console.log(JSON.stringify(item, null, 2))
}

const cmdShow = (argv: string[]): void => {
  const paths = ensureDirs(fleetPaths())
  const item = getItem(paths, argv[0] ?? '')
  if (!item) return fail(`no item ${argv[0] ?? ''}`)
  process.stdout.write(showItem(paths, item))
}

const decideOptions = {
  note: { type: 'string' },
  until: { type: 'string' },
  'edited-action': { type: 'string' },
  'edited-action-file': { type: 'string' },
  execute: { type: 'boolean' },
} as const

const parseDecision = (action: string | undefined, rest: string[]): Decision => {
  const { values } = parseArgs({ args: rest, options: decideOptions })
  if (action === 'approve') return { action }
  if (action === 'defer') return { action, defer_until: values.until ?? fail('--until ISO required') }
  if (action === 'reject') return { action, note: values.note ?? fail('--note required') }
  if (action === 'edit') {
    return { action, edited_action: textOrFile(values['edited-action'], values['edited-action-file'], '--edited-action') }
  }
  return fail(`decision must be approve|edit|defer|reject, got "${action ?? ''}"`)
}

// --execute: after an approve or edit, hand the item to the agent that filed it.
const cmdDecide = async (argv: string[]): Promise<void> => {
  const [id, action, ...rest] = argv
  const decision = parseDecision(action, rest)
  const { values } = parseArgs({ args: rest, options: decideOptions })
  const paths = ensureDirs(fleetPaths())
  const item = decide(paths, id ?? '', decision, preferencesFile())
  if (values.execute && item.status === 'approved') {
    await promptAgent(item.lead, `fleet: execute ${item.id}`)
  }
  await afterDecide(paths, item)
  console.log(JSON.stringify(item, null, 2))
}

const cmdDone = (argv: string[]): void => {
  const { values, positionals } = parseArgs({ args: argv, options: { unverified: { type: 'string' } }, allowPositionals: true })
  const paths = ensureDirs(fleetPaths())
  const item = markDone(paths, positionals[0] ?? '', new Date(), { unverified: values.unverified })
  afterDone(paths, item)
  console.log(JSON.stringify(item, null, 2))
}

const cmdStep = (argv: string[]): void => {
  const [id, ...words] = argv
  const item = addStep(ensureDirs(fleetPaths()), id ?? '', words.join(' '))
  console.log(`${item.id} step ${item.steps?.length ?? 0} recorded`)
}

const cmdReviews = async (argv: string[]): Promise<void> => {
  const { values } = parseArgs({ args: argv, options: { dispatch: { type: 'boolean' }, level: { type: 'string' } } })
  const { reviews } = await import('./reviews.ts')
  for (const line of await reviews(ensureDirs(fleetPaths()), { dispatch: values.dispatch, level: values.level })) console.log(line)
}

const cmdSupervise = async (): Promise<void> => {
  const { supervise } = await import('./supervise.ts')
  const lines = await supervise(ensureDirs(fleetPaths()))
  console.log(lines.length ? lines.join('\n') : 'nothing changed')
}

const cmdReply = async (argv: string[]): Promise<void> => {
  const [id, ...words] = argv
  const item = await sendReply(ensureDirs(fleetPaths()), id ?? '', words.join(' '))
  console.log(`sent to ${item.lead}`)
}

const cmdRevise = (argv: string[]): void => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      by: { type: 'string' },
      message: { type: 'string' },
      'message-file': { type: 'string' },
      summary: { type: 'string' },
      'summary-file': { type: 'string' },
      action: { type: 'string' },
      'action-file': { type: 'string' },
      title: { type: 'string' },
      done: { type: 'boolean' },
    },
  })
  const paths = ensureDirs(fleetPaths())
  const id = positionals[0] ?? fail('revise needs an item id')
  const current = getItem(paths, id) ?? fail(`no item ${id}`)
  const optional = (inline?: string, file?: string): string | undefined =>
    inline ?? (file ? readFileSync(file, 'utf8').trim() : undefined)
  const item = revise(paths, id, {
    by: values.by ?? current.lead,
    message: textOrFile(values.message, values['message-file'], '--message'),
    summary: optional(values.summary, values['summary-file']),
    proposed_action: optional(values.action, values['action-file']),
    title: values.title,
    done: values.done,
  })
  afterDone(paths, item)
  console.log(`${item.id} ${item.status}`)
}

const cmdDispatch = async (argv: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({ args: argv, options: { wait: { type: 'boolean' } }, allowPositionals: true })
  console.log(await dispatch(ensureDirs(fleetPaths()), positionals.join(' '), { wait: values.wait }))
}

const cmdWorkers = async (argv: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({ args: argv, options: { 'after-idle': { type: 'boolean' } }, allowPositionals: true })
  const [sub = 'list', name] = positionals
  const paths = ensureDirs(fleetPaths())
  if (sub === 'drain') return drain(paths)
  if (sub === 'retry') return retry(paths, name ?? fail('retry needs a worker name'))
  if (sub === 'reap') return reap(paths, name ?? fail('reap needs a worker name'), { afterIdle: values['after-idle'] })
  if (sub === 'prune') {
    for (const line of await prune(paths)) console.log(line)
    return
  }
  if (sub === 'status') {
    const { status, table } = await import('./supervise.ts')
    return console.log(table(await status(paths)))
  }
  if (sub !== 'list') return fail(`unknown workers subcommand "${sub}"`)
  console.log(summary(listWorkers(paths)))
}

const main = async (): Promise<void> => {
  const [cmd, ...rest] = process.argv.slice(2)
  try {
    if (cmd === 'add') return cmdAdd(rest)
    if (cmd === 'list') return cmdList(rest)
    if (cmd === 'get') return cmdGet(rest)
    if (cmd === 'show') return cmdShow(rest)
    if (cmd === 'decide') return await cmdDecide(rest)
    if (cmd === 'done') return cmdDone(rest)
    if (cmd === 'step') return cmdStep(rest)
    if (cmd === 'reviews') return await cmdReviews(rest)
    if (cmd === 'supervise') return await cmdSupervise()
    if (cmd === 'reply') return await cmdReply(rest)
    if (cmd === 'revise') return cmdRevise(rest)
    if (cmd === 'dispatch') return await cmdDispatch(rest)
    if (cmd === 'workers') return await cmdWorkers(rest)
    if (cmd === 'up') return (await import('./up.ts')).up()
    if (cmd === 'refresh') {
      await (await import('./refresh.ts')).refresh(rest[0] ?? fail('refresh needs a lead name'))
      return console.log(`${rest[0]} refreshed`)
    }
    if (cmd === 'tick') return console.log(await (await import('./refresh.ts')).tick())
    if (cmd === 'loop') {
      const { values } = parseArgs({ args: rest, options: { every: { type: 'string' } } })
      const every = Number(values.every ?? config().tickMinutes)
      if (!Number.isFinite(every) || every < 5) return fail('--every is minutes, at least 5')
      return (await import('./refresh.ts')).loop(every)
    }
    if (cmd === 'hours') return console.log((await import('./refresh.ts')).inHours() ? 'in' : 'out')
    if (cmd === 'config') {
      const c = config()
      return console.log(JSON.stringify({
        file: configFile(), owner: c.owner, home: homeDir(), briefs: leadsDir(), preferences: preferencesFile(),
        leads: leadNames(), spaces: c.shells.map((s) => s.name), repos: Object.keys(c.repos), hours: c.hours, utcOffset: offsetLabel(),
        tickMinutes: c.tickMinutes, maxWorkers: c.maxWorkers,
      }, null, 2))
    }
    if (!cmd) {
      console.log(usage)
      return
    }
    fail(`unknown command "${cmd}"\n${usage}`)
  } catch (err: unknown) {
    fail(err instanceof Error ? err.message : String(err))
  }
}

await main()
