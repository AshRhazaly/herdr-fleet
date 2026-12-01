import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { config, resetConfig, expand, leadNames, offsetLabel, isoLocal, repoDir } from '../src/config.ts'

const fixture = process.env.FLEET_CONFIG

const use = (body: unknown): void => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleet-config-')), 'config.json')
  writeFileSync(file, JSON.stringify(body))
  process.env.FLEET_CONFIG = file
  resetConfig()
}

afterEach(() => {
  process.env.FLEET_CONFIG = fixture
  resetConfig()
})

test('a missing config file gives a fleet of one chief', () => {
  process.env.FLEET_CONFIG = join(tmpdir(), 'no-such-fleet-config.json')
  resetConfig()
  assert.deepEqual(leadNames(), ['chief'])
  assert.equal(config().maxWorkers, 4)
})

test('the chief is always last, after the configured leads', () => {
  use({ leads: [{ name: 'notes', repo: 'home' }] })
  assert.deepEqual(leadNames(), ['notes', 'chief'])
})

test('paths expand ~ and ${VAR}', () => {
  process.env.FLEET_TEST_DIR = '/tmp/x'
  assert.equal(expand('~/a'), join(homedir(), 'a'))
  assert.equal(expand('${FLEET_TEST_DIR}/b'), '/tmp/x/b')
})

test('offsets format with a sign and minutes', () => {
  use({ utcOffsetHours: -5.5 })
  assert.equal(offsetLabel(), '-05:30')
  assert.equal(isoLocal(new Date('2030-01-01T12:00:00Z')), '2030-01-01T06:30:00.000-05:30')
})

test('a bad config says what is wrong', () => {
  use({ leads: [{ name: 'chief', repo: 'home' }] })
  assert.throws(() => config(), /chief is added automatically/)
  use({ leads: [{ name: 'code', repo: 'app' }] })
  assert.throws(() => config(), /names repo "app", which is not in "repos"/)
  use({ repos: { home: { path: '~/x' } } })
  assert.throws(() => config(), /reserved/)
  use({ repos: {} })
  assert.throws(() => repoDir('nope'), /unknown repo "nope"/)
})
