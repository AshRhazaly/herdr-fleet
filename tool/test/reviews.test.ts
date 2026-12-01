import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickForReview, toPr, type Pr } from '../src/reviews.ts'

const now = new Date('2026-11-20T10:00:00Z') // Fri 18:00 local

const pr = (number: number, extra: Partial<Pr> = {}): Pr => ({
  repo: 'app', number, title: `PR ${number}`, author: 'robin', url: `https://github.com/acme/app/pull/${number}`,
  head: 'aaaaaaa1', updatedAt: '2026-11-20T02:00:00Z', isDraft: false, requestedFromMe: false, ...extra,
})

test('picks a personal request from today or yesterday that has no review yet', () => {
  const picks = pickForReview([
    pr(1, { requestedFromMe: true }),
    pr(2, { requestedFromMe: true, updatedAt: '2026-11-17T02:00:00Z' }),
    pr(3),
    pr(4, { requestedFromMe: true, isDraft: true }),
  ], [], now)
  assert.deepEqual(picks.map((p) => p.pr.number), [1])
  assert.match(picks[0]?.reason ?? '', /requested from you/)
})

test('picks a PR whose head moved since the last review, however old; skips ones in flight', () => {
  const moved = pr(5, { myLastReviewHead: 'bbbbbbb2', updatedAt: '2026-10-01T00:00:00Z' })
  const same = pr(6, { myLastReviewHead: 'aaaaaaa1' })
  assert.deepEqual(pickForReview([moved, same], [], now).map((p) => p.pr.number), [5])
  assert.deepEqual(pickForReview([moved, same], [5], now), [])
})

test('toPr reads a personal request and the head of the latest own review', () => {
  const got = toPr('app', {
    number: 9, title: 'T', url: 'u', headRefOid: 'ccc', updatedAt: 'x', isDraft: false, author: { login: 'joshtyf' },
    reviewRequests: [{ __typename: 'Team' }, { __typename: 'User', login: 'octocat' }],
    reviews: [
      { author: { login: 'octocat' }, commit: { oid: 'old' }, submittedAt: '2026-11-17T00:00:00Z' },
      { author: { login: 'greptile-apps' }, commit: { oid: 'bot' }, submittedAt: '2026-11-19T00:00:00Z' },
      { author: { login: 'octocat' }, commit: { oid: 'new' }, submittedAt: '2026-11-18T00:00:00Z' },
    ],
  }, 'octocat')
  assert.equal(got.requestedFromMe, true)
  assert.equal(got.myLastReviewHead, 'new')
})
