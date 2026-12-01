import { test } from 'node:test'
import assert from 'node:assert/strict'
import { health, table } from '../src/supervise.ts'
import type { Worker } from '../src/workers.ts'
import type { Agent } from '../src/herdr.ts'

const now = new Date('2026-11-20T10:00:00Z')
const ago = (min: number): Date => new Date(now.getTime() - min * 60_000)

const w = (name: string, state: Worker['state'], extra: Partial<Worker> = {}): Worker =>
  ({ name, line: `/x ${name}`, repo: 'home', cwd: '/', state, created: ago(120).toISOString(), ...extra })
const a = (name: string, state: Agent['state']): Agent => ({ name, state, address: 't1' })

test('health: working and recent is fine; working but silent for 30 min is stalled', () => {
  const rows = health([w('a', 'running'), w('b', 'running')], [a('a', 'working'), a('b', 'working')], { a: ago(3), b: ago(31) }, now)
  assert.equal(rows[0]?.stalled, undefined)
  assert.equal(rows[0]?.quietMin, 3)
  assert.equal(rows[1]?.stalled, 'working but silent for 31 min')
})

test('health: idle without filing stalls after 10 min; blocked and filed workers never stall', () => {
  const workers = [w('a', 'running'), w('b', 'running'), w('c', 'filed'), w('d', 'running')]
  const agents = [a('a', 'idle'), a('b', 'blocked'), a('c', 'idle'), a('d', 'idle')]
  const rows = health(workers, agents, { a: ago(12), b: ago(50), c: ago(50), d: ago(4) }, now)
  assert.deepEqual(rows.map((r) => r.stalled), ['idle for 12 min without filing', undefined, undefined, undefined])
})

test('health: no heartbeat falls back to the worker age; closed workers show for two hours', () => {
  const closed = w('gone', 'closed', { died: true, closed_at: ago(30).toISOString() })
  const old = w('old', 'closed', { closed_at: ago(180).toISOString() })
  const rows = health([w('a', 'running'), closed, old], [a('a', 'done')], {}, now)
  assert.deepEqual(rows.map((r) => r.name), ['a', 'gone'])
  assert.equal(rows[0]?.stalled, 'done for 120 min without filing')
  assert.equal(rows[0]?.quietMin, undefined)
  assert.equal(rows[1]?.state, 'died')
})

test('table lines up and says no workers when empty', () => {
  assert.equal(table([]), 'no workers')
  const out = table(health([w('review-1', 'running')], [a('review-1', 'working')], { 'review-1': ago(2) }, now))
  assert.match(out, /^worker\s+state\s+agent\s+last activity\s+task$/m)
  assert.match(out, /^review-1\s+running\s+working\s+2m ago\s+\/x review-1$/m)
})
