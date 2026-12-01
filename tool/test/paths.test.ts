import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fleetPaths, ensureDirs } from '../src/paths.ts'

test('fleetPaths derives subdirs from FLEET_HOME', () => {
  const p = fleetPaths('/x/fleet')
  assert.equal(p.home, '/x/fleet')
  assert.equal(p.queue, '/x/fleet/queue')
  assert.equal(p.evidence, '/x/fleet/evidence')
  assert.equal(p.seen, '/x/fleet/seen')
  assert.equal(p.digest, '/x/fleet/digest.md')
  assert.equal(p.workers, '/x/fleet/workers')
})

test('ensureDirs creates queue, evidence and seen', () => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-'))
  const p = ensureDirs(fleetPaths(home))
  assert.ok(existsSync(p.queue))
  assert.ok(existsSync(p.evidence))
  assert.ok(existsSync(p.seen))
  assert.ok(existsSync(p.workers))
})
