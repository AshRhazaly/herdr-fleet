import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLine, workerName, workerArgv } from '../src/dispatch.ts'
import { nextToStart, vanished, summary, type Worker } from '../src/workers.ts'

const PR = 'https://github.com/acme/app/pull/4600'

test('a PR link routes to its repo and PR', () => {
  assert.deepEqual(parseLine(`/code-review high ${PR}`), {
    line: `/code-review high ${PR}`, command: 'code-review', repo: 'app', pr: 4600,
  })
  const ops = parseLine('/tiered-review medium https://github.com/acme/ops/pull/88/files')
  assert.equal(ops.repo, 'ops')
  assert.equal(ops.pr, 88)
})

test('a bare PR number counts only for review commands', () => {
  assert.equal(parseLine('/code-review high 4600').pr, 4600)
  assert.equal(parseLine('/tiered-review high #4590').pr, 4590)
  const capture = parseLine('/capture-meeting 1234 notes')
  assert.equal(capture.repo, 'home')
  assert.equal(capture.pr, undefined)
})

test('everything else runs in home; @target overrides', () => {
  assert.equal(parseLine('/one-on-one Robin').repo, 'home')
  assert.equal(parseLine('summarise the FAPI thread').command, undefined)
  const forced = parseLine('@ops check the uptime monitors')
  assert.equal(forced.repo, 'ops')
  assert.equal(forced.line, 'check the uptime monitors')
  assert.throws(() => parseLine('@nowhere x'), /unknown target/)
  assert.throws(() => parseLine('   '), /nothing to dispatch/)
})

test('plugin-prefixed commands use the last segment', () => {
  assert.equal(parseLine('/superpowers:brainstorming idea').command, 'brainstorming')
})

test('worker names: short command, PR or local time, deduped', () => {
  const now = new Date('2026-11-10T06:32:00Z') // 14:32 local
  assert.equal(workerName(parseLine(`/code-review high ${PR}`), [], now), 'review-4600')
  assert.equal(workerName(parseLine(`/code-review high ${PR}`), ['review-4600'], now), 'review-4600-2')
  assert.equal(workerName(parseLine('/capture-meeting https://notion.so/x'), [], now), 'capture-1432')
  assert.equal(workerName(parseLine('/one-on-one Robin'), [], now), '1on1-1432')
  assert.equal(workerName(parseLine('look at the release dates'), [], now), 'task-1432')
  assert.equal(workerName(parseLine('/superpowers:brainstorming x'), [], now), 'brainstorming-1432')
})

const w = (name: string, state: Worker['state'], created: string): Worker =>
  ({ name, line: '/x', repo: 'home', cwd: '/', state, created })

test('nextToStart fills free slots oldest first; filed workers do not hold a slot', () => {
  const workers = [
    w('a', 'running', '1'), w('b', 'filed', '2'), w('c', 'waiting', '3'), w('d', 'waiting', '4'), w('e', 'waiting', '5'),
  ]
  assert.deepEqual(nextToStart(workers, 3).map((x) => x.name), ['c', 'd'])
  assert.deepEqual(nextToStart(workers, 1), [])
})

test('vanished finds live workers that are no longer running', () => {
  const workers = [w('a', 'running', '1'), w('b', 'filed', '2'), w('c', 'closed', '3'), w('d', 'waiting', '4')]
  assert.deepEqual(vanished(workers, ['a']).map((x) => x.name), ['b'])
})

test('summary hides closed workers', () => {
  assert.equal(summary([w('a', 'running', '1'), w('b', 'closed', '2'), w('c', 'waiting', '3')]), 'a running · c waiting')
  assert.equal(summary([]), 'no workers')
})

test('summary keeps a worker for two hours after it closed, and says whether it finished or died', () => {
  const now = new Date('2026-11-20T12:00:00+08:00')
  const closed = (name: string, at: string, died = false): Worker => ({ ...w(name, 'closed', at), closed_at: at, died })
  const workers = [
    closed('review-1', '2026-11-20T11:30:00+08:00'),
    closed('task-2', '2026-11-20T11:50:00+08:00', true),
    closed('old-3', '2026-11-20T09:59:00+08:00'),
    w('task-4', 'running', '2026-11-20T11:55:00+08:00'),
  ]
  assert.equal(summary(workers, now), 'review-1 done · task-2 died · task-4 running')
})

test('"then:" pre-approves steps only on a PR review command', () => {
  const review = parseLine(`/tiered-review high ${PR} then: post S1 inline, no body`)
  assert.equal(review.preapproved, 'post S1 inline, no body')
  assert.equal(review.pr, 4600)
  assert.equal(parseLine(`/tiered-review high ${PR}`).preapproved, undefined)
  assert.equal(parseLine('summarise the thread then: post it in Slack').preapproved, undefined)
  assert.equal(parseLine(`look at ${PR} then: merge it`).preapproved, undefined)
})

test('a worker runs Claude Code with hooks by default, or the configured agent with one opening message', () => {
  const worker = w('task-9', 'waiting', '1')
  const claude = workerArgv(worker, '/tmp/beat', undefined)
  assert.deepEqual(claude.slice(0, 5), ['env', 'FLEET_WORKER=1', 'claude', '--permission-mode', 'auto'])
  assert.equal(claude.at(-1), '/x')
  const other = workerArgv(worker, '/tmp/beat', ['cursor-agent'])
  assert.deepEqual(other.slice(0, 3), ['env', 'FLEET_WORKER=1', 'cursor-agent'])
  assert.equal(other.length, 4)
  assert.match(other[3], /You are fleet worker "task-9"[\s\S]*The request:\n\/x$/)
})
