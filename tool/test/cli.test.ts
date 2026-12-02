import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const cli = resolve('src/cli.ts')
let home = ''
let env: NodeJS.ProcessEnv = {}

const fleet = (...args: string[]): string =>
  execFileSync('node', [cli, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const addBasic = (lead: string, kind: string, priority: string): string =>
  fleet('add', '--lead', lead, '--kind', kind, '--priority', priority, '--title', 'T', '--summary', 'S', '--action', 'A')

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-cli-'))
  env = { ...process.env, FLEET_HOME: home, FLEET_PREFERENCES: join(home, 'preferences.md') }
})

test('add creates an item and prints its id', () => {
  const action = join(home, 'action.txt')
  writeFileSync(action, 'Post to #app-eng: stack merged.\n')
  const id = fleet(
    'add', '--lead', 'build', '--kind', 'draft', '--priority', '2',
    '--title', 'Merged announce', '--summary', 'Stack landed', '--action-file', action,
    '--evidence', 'link:https://example.com/pr/1', '--evidence', 'text:bots green',
  )
  assert.match(id, /-build-/)
  const item = JSON.parse(readFileSync(join(home, 'queue', `${id}.json`), 'utf8'))
  assert.equal(item.proposed_action, 'Post to #app-eng: stack merged.')
  assert.deepEqual(item.evidence, [
    { type: 'link', ref: 'https://example.com/pr/1' },
    { type: 'text', ref: 'bots green' },
  ])
})

test('add rejects a lead that is not an agent name', () => {
  assert.throws(() => addBasic('Not A Name', 'fyi', '3'), /--lead/)
  assert.match(addBasic('review-4600', 'review', '2'), /-review-4600-/)
})

test('list --json returns open items, get returns one', () => {
  const id = addBasic('notes', 'fyi', '4')
  const list = JSON.parse(fleet('list', '--json'))
  assert.equal(list.length, 1)
  assert.equal(JSON.parse(fleet('get', id)).title, 'T')
})

test('decide approve then done', () => {
  const id = addBasic('ops', 'review', '1')
  assert.equal(JSON.parse(fleet('decide', id, 'approve')).status, 'approved')
  assert.equal(JSON.parse(fleet('done', id)).status, 'done')
})

test('decide reject needs --note', () => {
  const id = addBasic('ops', 'review', '1')
  assert.throws(() => fleet('decide', id, 'reject'), /note/)
  fleet('decide', id, 'reject', '--note', 'no')
  assert.match(readFileSync(join(home, 'preferences.md'), 'utf8'), /ops\/review "T": no/)
})

const STUB = resolve('test/fixtures/hc-stub.sh')

const lsJson = (names: string[]): string =>
  JSON.stringify({ terminals: names.map((n, i) => ({ address: `t${i}`, name: n, state: 'live', status: 'idle' })) })

// Points hc and herdr-app at the stub. agents: the names `hc ls` reports as live.
const stubbed = (agents: string[], extra: NodeJS.ProcessEnv = {}): string => {
  const log = join(home, 'argv.log')
  writeFileSync(log, '')
  env = { ...env, HC_BIN: STUB, HERDR_APP_BIN: STUB, HC_STUB_LOG: log, HC_STUB_LS: lsJson(agents), FLEET_NOTIFY: '0', SHELL: '/bin/zsh', ...extra }
  return log
}

test('decide approve --execute prompts the lead; reject --execute does not', () => {
  const log = stubbed(['build'])
  const approved = addBasic('build', 'review', '2')
  fleet('decide', approved, 'approve', '--execute')
  assert.equal(readFileSync(log, 'utf8').trim(), `send build fleet: execute ${approved}`)
  const rejected = addBasic('build', 'review', '2')
  fleet('decide', rejected, 'reject', '--note', 'no', '--execute')
  assert.equal(readFileSync(log, 'utf8').trim(), `send build fleet: execute ${approved}`)
})

test('show prints the item as Markdown with its evidence files', () => {
  const id = fleet(
    'add', '--lead', 'build', '--kind', 'review', '--priority', '2', '--title', 'Review 4600',
    '--summary', 'Two findings.', '--action', 'Post B1.', '--evidence', 'link:https://example.com/pr/1',
  )
  mkdirSync(join(home, 'evidence', id), { recursive: true })
  writeFileSync(join(home, 'evidence', id, 'findings.md'), 'B1: off by one\n')
  writeFileSync(join(home, 'evidence', id, 'b1.patch'), '-a\n+b\n```\n')
  const out = fleet('show', id)
  assert.match(out, /^# Review 4600\n\nbuild\/review · P2 · /)
  assert.match(out, /## Proposed action\n\nPost B1\./)
  assert.match(out, /- link: https:\/\/example\.com\/pr\/1/)
  assert.match(out, /## findings\.md\n\nB1: off by one/)
  assert.match(out, /## b1\.patch\n\n````diff\n-a\n\+b\n```\n````/)
})

test('no command prints usage and exits 0', () => {
  const out = execFileSync('node', [cli], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(out, /usage:/)
})

const worker = (name: string): { state: string; item_id?: string } =>
  JSON.parse(readFileSync(join(home, 'workers', `${name}.json`), 'utf8'))

test('dispatch --wait starts a worker in its own space with the line as its first message', () => {
  const log = stubbed(['notes', 'review-4600'])
  const out = fleet('dispatch', '--wait', '@notes', '/code-review', 'high', '4600')
  assert.match(out, /^review-4600 starting in home#4600$/m)
  const calls = readFileSync(log, 'utf8')
  assert.match(calls, /^run --bg --json --keep --no-parent --name review-4600 --cwd \S+home --label herdr\.space=fleet-review-4600 -- env DISABLE_AUTO_UPDATE=true \/bin\/zsh -lic exec "\$@" fleet env FLEET_WORKER=1 claude --permission-mode auto --settings \{"hooks":\{"UserPromptSubmit":\[\{"hooks":\[\{"type":"command","command":"touch '\S+workers\/review-4600\.beat'"\}\]\}\].*\} --append-system-prompt You are fleet worker "review-4600"/m)
  assert.match(calls, /then stop\. \/code-review high 4600$/m)
  assert.match(calls, /^do space\.rename --id fleet-review-4600 --name review-4600$/m)
  assert.equal(worker('review-4600').state, 'running')
})

test('dispatch queues past the cap and the worker files, then closes on reject', () => {
  const log = stubbed(['review-4600'], { FLEET_MAX_WORKERS: '1' })
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  assert.match(fleet('dispatch', '--wait', '@notes', '/code-review high 4601'), /^review-4601 queued \(1\/1 busy, 0 ahead\)/m)
  assert.equal(worker('review-4601').state, 'waiting')

  const id = addBasic('review-4600', 'review', '2')
  assert.deepEqual(worker('review-4600'), { ...worker('review-4600'), state: 'filed', item_id: id })

  fleet('decide', id, 'reject', '--note', 'not needed')
  assert.equal(worker('review-4600').state, 'closed')
  assert.match(readFileSync(log, 'utf8'), /^kill review-4600$/m)
})

test('workers lists live workers', () => {
  stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  assert.equal(fleet('workers'), 'review-4600 running')
})

test('a PR dispatch checks the PR head out into a detached worktree', () => {
  const dev = join(home, 'dev')
  const origin = join(home, 'origin.git')
  const git = (...a: string[]): string => execFileSync('git', a, { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
  git('init', '--quiet', '--bare', origin)
  git('clone', '--quiet', origin, join(dev, 'app'))
  const repo = join(dev, 'app')
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'main')
  git('-C', repo, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')
  git('-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'pr 7')
  const prHead = git('-C', repo, 'rev-parse', 'HEAD')
  git('-C', repo, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head')

  stubbed(['review-7'], { FLEET_DEV_DIR: dev })
  fleet('dispatch', '--wait', '/code-review', 'high', 'https://github.com/acme/app/pull/7')
  const wt = join(home, 'worktrees', 'app', 'review-7')
  assert.equal(git('-C', wt, 'rev-parse', 'HEAD'), prHead)
  assert.equal(JSON.parse(readFileSync(join(home, 'workers', 'review-7.json'), 'utf8')).worktree, wt)
})

test('reply sends the text to the filing agent; an unreachable agent puts the item back', () => {
  const log = stubbed(['build'])
  const id = addBasic('build', 'review', '2')
  assert.equal(fleet('reply', id, 'post', 'B1', 'and', 'N1'), 'sent to build')
  assert.match(readFileSync(log, 'utf8'), new RegExp(`^send build fleet: reply ${id}: post B1 and N1$`, 'm'))
  assert.equal(JSON.parse(fleet('get', id)).status, 'replied')

  fleet('revise', id, '--message', 'Posted B1 and N1.', '--action', 'Nothing left.')
  const back = JSON.parse(fleet('get', id))
  assert.equal(back.status, 'open')
  assert.equal(back.thread[1].from, 'build')

  env = { ...env, HC_STUB_FAIL_SEND: '1' }
  assert.throws(() => fleet('reply', id, 'post N2'), /not sent, build unreachable/)
  const after = JSON.parse(fleet('get', id))
  assert.equal(after.status, 'open')
  assert.equal(after.thread.length, 2)
})

test('rejecting one of two items keeps the worker open', () => {
  const log = stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  const stale = addBasic('review-4600', 'review', '2')
  const fresh = addBasic('review-4600', 'review', '2')
  fleet('decide', stale, 'reject', '--note', 'superseded')
  assert.equal(worker('review-4600').state, 'filed')
  assert.doesNotMatch(readFileSync(log, 'utf8'), /^kill /m)
  fleet('decide', fresh, 'reject', '--note', 'not needed')
  assert.equal(worker('review-4600').state, 'closed')
})

test('a worker that stops before filing shows as died and can be retried', () => {
  stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  env = { ...env, HC_STUB_LS: lsJson([]) }
  fleet('workers', 'drain')
  assert.equal(worker('review-4600').state, 'closed')
  assert.match(fleet('workers'), /^review-4600 died$/m)
  env = { ...env, HC_STUB_LS: lsJson(['review-4600']) }
  fleet('workers', 'retry', 'review-4600')
  assert.equal(worker('review-4600').state, 'running')
  assert.match(fleet('workers'), /^review-4600 running$/m)
})

test('a failed start cleans up after itself and can be retried', () => {
  const log = stubbed(['review-4600'], { HC_STUB_FAIL_RUN: '1' })
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  assert.equal(worker('review-4600').state, 'failed')
  assert.match(readFileSync(log, 'utf8'), /^kill review-4600$/m)
  env = { ...env, HC_STUB_FAIL_RUN: '' }
  fleet('workers', 'retry', 'review-4600')
  assert.equal(worker('review-4600').state, 'running')
})

// ── Channels, checkpoints and the evidence gate ────────────────────────

const addWith = (kind: string, ...channels: string[]): string =>
  fleet('add', '--lead', 'build', '--kind', kind, '--priority', '3', '--title', 'T', '--summary', 'S', '--action', 'A',
    ...channels.flatMap((c) => ['--channel', c]))

const item = (id: string): { status: string; channels?: string[]; steps?: { text: string }[] } =>
  JSON.parse(readFileSync(join(home, 'queue', `${id}.json`), 'utf8'))

test('add records channels; email must be a draft; none stands alone', () => {
  assert.deepEqual(item(addWith('review', 'github', 'slack', 'github')).channels, ['github', 'slack'])
  assert.throws(() => addWith('review', 'email'), /no agent can send email/)
  assert.deepEqual(item(addWith('draft', 'email')).channels, ['email'])
  assert.throws(() => addWith('fyi', 'none', 'slack'), /cannot be combined/)
  assert.throws(() => addWith('fyi', 'carrier-pigeon'), /--channel must be one of/)
  assert.equal(item(addBasic('build', 'fyi', '4')).channels, undefined)
})

test('done on an outward item needs a step or fresh evidence; --unverified records why', () => {
  const id = addWith('review', 'github')
  fleet('decide', id, 'approve')
  assert.throws(() => fleet('done', id), /no recorded step and no evidence since approval/)
  assert.match(fleet('step', id, 'posted', 'S1', 'inline'), /step 1 recorded/)
  fleet('done', id)
  assert.equal(item(id).status, 'done')
  assert.equal(item(id).steps?.[0]?.text, 'posted S1 inline')

  const viaEvidence = addWith('review', 'notion')
  fleet('decide', viaEvidence, 'approve')
  mkdirSync(join(home, 'evidence', viaEvidence), { recursive: true })
  writeFileSync(join(home, 'evidence', viaEvidence, 'refetch.txt'), 'page shows the edit\n')
  fleet('done', viaEvidence)

  const unchecked = addWith('draft', 'email')
  fleet('decide', unchecked, 'approve')
  fleet('done', unchecked, '--unverified', 'Sam sent it by hand')
  assert.match(item(unchecked).steps?.[0]?.text ?? '', /^unverified: Sam sent it by hand$/)
})

test('done stays ungated for items with no channel or channel none', () => {
  const plain = addBasic('build', 'fyi', '4')
  fleet('decide', plain, 'approve')
  fleet('done', plain)
  const none = addWith('fyi', 'none')
  fleet('decide', none, 'approve')
  fleet('done', none)
  assert.equal(item(none).status, 'done')
})

test('show lists channels and the steps done so far', () => {
  const id = addWith('review', 'github')
  fleet('decide', id, 'approve')
  fleet('step', id, 'comment 1 of 2 posted')
  const out = fleet('show', id)
  assert.match(out, /· acts on: github/)
  assert.match(out, /## Done so far\n\n- \d\d:\d\d comment 1 of 2 posted/)
})

// ── Supervisor: fake workers that die or go quiet ──────────────────────

const ageBeat = (name: string, minutes: number): void => {
  const at = new Date(Date.now() - minutes * 60_000)
  utimesSync(join(home, 'workers', `${name}.beat`), at, at)
}

test('supervise: a worker killed mid-task is marked died and shown; a second pass is quiet', () => {
  stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  assert.match(fleet('supervise'), /nothing changed/)
  env = { ...env, HC_STUB_LS: lsJson([]) }
  assert.match(fleet('supervise'), /^review-4600 died before filing$/m)
  assert.match(fleet('workers', 'status'), /^review-4600\s+died\s+-\s+\d+m ago\s+\/code-review high 4600$/m)
  assert.match(fleet('supervise'), /nothing changed/)
})

test('supervise: an idle worker that never filed is flagged stalled, then cleared when it moves', () => {
  stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  ageBeat('review-4600', 25)
  assert.match(fleet('supervise'), /^review-4600 stalled: idle for 25 min without filing$/m)
  assert.match(fleet('workers'), /^review-4600 stalled$/m)
  assert.match(fleet('workers', 'status'), /review-4600\s+stalled\s+idle\s+25m ago/)
  ageBeat('review-4600', 0)
  assert.match(fleet('supervise'), /^review-4600 active again$/m)
  assert.match(fleet('workers'), /^review-4600 running$/m)
})

test('supervise: FLEET_AUTO_RETRY restarts a dead worker once, never one with pre-approved steps', () => {
  stubbed(['review-4600'], { FLEET_AUTO_RETRY: '1' })
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600')
  env = { ...env, HC_STUB_LS: lsJson([]) }
  assert.match(fleet('supervise'), /review-4600 restarted after dying/)
  assert.equal(worker('review-4600').state, 'running')
  assert.doesNotMatch(fleet('supervise'), /restarted/)
  assert.equal(worker('review-4600').state, 'closed')

  env = { ...env, HC_STUB_LS: lsJson(['review-4700']) }
  fleet('dispatch', '--wait', '@notes', '/code-review high 4700 then: post S findings inline')
  env = { ...env, HC_STUB_LS: lsJson([]) }
  assert.doesNotMatch(fleet('supervise'), /restarted/)
})

test('dispatch with "then:" tells the worker which outward steps are approved', () => {
  const log = stubbed(['review-4600'])
  fleet('dispatch', '--wait', '@notes', '/code-review high 4600 then: post S findings inline, approve if clean')
  assert.match(readFileSync(log, 'utf8'), /approved by Sam at dispatch: "post S findings inline, approve if clean"\. File your item first/)
  assert.equal((worker('review-4600') as { preapproved?: string }).preapproved, 'post S findings inline, approve if clean')
})
