import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { FleetPaths } from './paths.ts'
import { listItems } from './queue.ts'
import { listWorkers, type Repo } from './workers.ts'
import { dispatch } from './dispatch.ts'
import { config, offsetMs, repoGithub } from './config.ts'

// `fleet reviews`: which open PRs are waiting on you, one review worker each.
// Nothing is posted: every worker files a queue item, as any dispatched review does.

const exec = promisify(execFile)
const DAY_MS = 24 * 3600_000

export type Pr = {
  repo: Repo
  number: number
  title: string
  author: string
  url: string
  head: string
  updatedAt: string
  isDraft: boolean
  // You are named as a reviewer personally, not through a team.
  requestedFromMe: boolean
  // Head commit of your latest review, if there is one.
  myLastReviewHead?: string
}

export type Pick = { pr: Pr; reason: string }

// 00:00 yesterday, in the configured offset.
const sinceYesterday = (now: Date): number => {
  const local = new Date(now.getTime() + offsetMs())
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs() - DAY_MS
}

// "Waiting on you" means asked of you personally, today or yesterday, and not yet reviewed.
// The second case is a PR you already reviewed whose head has moved since.
// inFlight: PR numbers that already have a live worker or an open queue item.
export const pickForReview = (prs: Pr[], inFlight: number[], now = new Date()): Pick[] =>
  prs.flatMap((pr): Pick[] => {
    if (pr.isDraft || inFlight.includes(pr.number)) return []
    if (pr.myLastReviewHead && pr.myLastReviewHead !== pr.head) {
      return [{ pr, reason: `head moved since your review (${pr.myLastReviewHead.slice(0, 7)} to ${pr.head.slice(0, 7)})` }]
    }
    if (pr.requestedFromMe && !pr.myLastReviewHead && Date.parse(pr.updatedAt) >= sinceYesterday(now)) {
      return [{ pr, reason: 'review requested from you, not reviewed yet' }]
    }
    return []
  })

type Raw = {
  number: number; title: string; url: string; headRefOid: string; updatedAt: string; isDraft: boolean
  author: { login: string }
  reviewRequests: { __typename: string; login?: string }[]
  reviews: { author: { login: string }; commit?: { oid?: string }; submittedAt?: string }[]
}

export const toPr = (repo: Repo, raw: Raw, me: string): Pr => {
  const mine = raw.reviews.filter((r) => r.author.login === me).sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''))
  const last = mine.at(-1)?.commit?.oid
  return {
    repo, number: raw.number, title: raw.title, author: raw.author.login, url: raw.url, head: raw.headRefOid,
    updatedAt: raw.updatedAt, isDraft: raw.isDraft,
    requestedFromMe: raw.reviewRequests.some((r) => r.__typename === 'User' && r.login === me),
    ...(last ? { myLastReviewHead: last } : {}),
  }
}

// Every configured repo that has a GitHub name.
const reviewRepos = (): Repo[] => Object.keys(config().repos).filter((r) => repoGithub(r))
const FIELDS = 'number,title,url,headRefOid,updatedAt,isDraft,author,reviewRequests,reviews'

const fetchPrs = async (): Promise<Pr[]> => {
  const me = (await exec('gh', ['api', 'user', '-q', '.login'])).stdout.trim()
  const all = await Promise.all(reviewRepos().map(async (repo) => {
    const { stdout } = await exec('gh', ['pr', 'list', '--repo', repoGithub(repo) ?? '', '--state', 'open', '--limit', '100', '--json', FIELDS], { maxBuffer: 32 * 1024 * 1024 })
    return (JSON.parse(stdout) as Raw[]).filter((r) => r.author.login !== me).map((r) => toPr(repo, r, me))
  }))
  return all.flat()
}

const prOf = (text: string): number[] => [...text.matchAll(/\/pull\/(\d+)/g)].map((m) => Number(m[1]))

const inFlight = (paths: FleetPaths): number[] => [
  ...listWorkers(paths).filter((w) => w.pr && w.state !== 'closed' && w.state !== 'failed').map((w) => w.pr ?? 0),
  ...listItems(paths, { status: 'open' }).flatMap((i) => prOf(`${i.title} ${i.evidence.map((e) => e.ref).join(' ')}`)),
]

// --level replaces the last word of the review command ("/code-review high" to "/code-review max").
const reviewLine = (level?: string): string => {
  const base = config().reviewCommand.trim()
  return level ? `${base.split(/\s+/)[0]} ${level}` : base
}

export type ReviewsOpts = { dispatch?: boolean; level?: string }

// Without --dispatch this only lists. With it, each PR gets the configured review command and its url;
// the worker cap applies, so extra reviews wait in line.
export const reviews = async (paths: FleetPaths, o: ReviewsOpts = {}): Promise<string[]> => {
  const picks = pickForReview(await fetchPrs(), inFlight(paths))
  if (!picks.length) return ['no PRs waiting on you']
  const out: string[] = []
  for (const { pr, reason } of picks) {
    const line = `${pr.repo}#${pr.number} (${pr.author}) ${pr.title}: ${reason}`
    if (!o.dispatch) {
      out.push(line)
      continue
    }
    out.push(`${line} -> ${await dispatch(paths, `${reviewLine(o.level)} ${pr.url}`)}`)
  }
  if (!o.dispatch) out.push(`${picks.length} to review. Run "fleet reviews --dispatch" to start a review worker for each.`)
  return out
}
