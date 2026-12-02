import { test } from 'node:test'
import assert from 'node:assert/strict'
import { plan, shells, leads, leadArgv } from '../src/up.ts'
import type { Agent } from '../src/herdr.ts'

const agent = (name: string): Agent => ({ name, state: 'idle', address: 't1' })

test('plan starts only the leads and shells that are not running', () => {
  const p = plan([agent('notes'), agent('wildcard'), agent('review-4600'), agent('')])
  assert.deepEqual(p.startLeads.map((l) => l.name), ['build', 'ops', 'chief'])
  assert.deepEqual(p.startShells.map((s) => s.name), ['dev-server', 'plan', 'fleet-loop'])
  assert.deepEqual(p.startShells.find((s) => s.name === 'plan')?.argv, ['claude'])
})

test('plan is a no-op when everything runs', () => {
  const p = plan([...leads(), ...shells()].map((x) => agent(x.name)))
  assert.equal(p.startLeads.length, 0)
  assert.equal(p.startShells.length, 0)
})

test('a lead runs the fleet-wide agent unless it names its own', () => {
  const [notes] = leads()
  assert.deepEqual(notes.agent, ['claude'])
  const codex = { ...notes, agent: ['codex', '--no-daemon'] }
  assert.deepEqual(leadArgv(codex).slice(0, 4), ['env', 'FLEET_WORKER=1', 'codex', '--no-daemon'])
  assert.match(leadArgv(codex).at(-1) ?? '', /Read your standing brief/)
})
