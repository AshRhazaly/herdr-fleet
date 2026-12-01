# herdr-fleet

A small fleet of Claude Code agents that watch your work and queue up what needs you. Each agent runs in its own space in the Herdr desktop app. None of them posts, pushes, merges or sends anything until you approve it.

You get one list to work through instead of a dozen terminals to babysit.

![How a fleet runs](docs/architecture.png)

The diagram source is `docs/architecture.excalidraw`. Open it at excalidraw.com to edit.

## How it works

There are four parts.

Leads are agents that stay running. Each one has a brief, a Markdown file that says what to watch and what to file. The starter kit ships two: `notes`, which watches your own to-dos and meeting notes, and `code`, which watches one repository for your PRs, review requests and a red build. You add more by writing another brief.

The chief of staff is a lead with no sources of its own. On every tick it clears each lead's context, re-briefs it, and tells it to sweep. Then it tidies up: it rejects duplicate items, re-sends approvals that an agent never acted on, checks on workers, and writes a four-line digest that shows at the top of the queue. It never does the work in an item itself.

Workers are short-lived. When you send a request (`f /code-review high <PR url>`, or the box at the top of the queue), it gets its own agent in its own space. A request with a PR link runs in a fresh git worktree, so it never touches the checkout you are working in. The worker files one item and closes once you have dealt with it.

The queue is where all of it lands. An item has a title, a short summary, an exact proposed action and the evidence behind it. You approve it, edit the action, reply to the agent, defer it or reject it. Approving sends the item back to the agent that filed it, which does that action and nothing else, checks it landed, and records what it did.

A timer drives the sweeps. `fleet loop` ticks every two hours during your work hours and looks in on the workers every five minutes.

## What an item looks like

This is real output from a queue with three made-up items.

```
$ fleet list
20261201-180825-code-b759        P2  code/review        CI red on #128
20261201-180825-review-131-9c0f  P2  review-131/review  Review #131: retry queue
20261201-180825-notes-7e0e       P3  notes/review       Add 1 action item from Tuesday sync

$ fleet show 20261201-180825-review-131-9c0f
# Review #131: retry queue

review-131/review · P2 · 2026-12-01 18:08 · acts on: github

Review of #131 is ready: 1 blocking, 1 should-fix, 2 nits. B1 matters most: the retry loop never backs off.

## Proposed action

B1 (src/queue/retry.ts:42): "This retries immediately on every failure. Add a backoff, or a failing dependency gets hammered."
S1 (src/queue/retry.ts:57): "The error is swallowed here. Log it with the job id."
N1, N2: naming, see report.
Recommended: request changes.

## Evidence

- link: https://github.com/your-org/app/pull/131
```

Findings are numbered so you can answer in a few words. Replying "post B1 and S1, drop the nits" approves those two comments and nothing else.

In Herdr the same queue is a panel: the list on the left, the selected item with its evidence on the right. This README has no screenshot of it yet, because the only fleet available to photograph was full of real work.

## What you need

- macOS. Nothing else has been tried.
- The Herdr desktop app, with its `herdr-app` and `hc` commands on your PATH. Tested with herdr-app 0.1.18 and hc 0.1.22.
- Claude Code (`claude`). Every lead and worker is a Claude Code session, so they use whatever skills, MCP servers and permissions you already have.
- Node 24 or newer. The CLI is TypeScript that Node runs directly, with no build step and no dependencies.
- `git`, and `gh` if you want PR links, `fleet reviews` and worktree clean-up to work.

## Install

```
git clone git@github.com:AshRhazaly/herdr-fleet.git ~/code/herdr-fleet
cd ~/code/herdr-fleet
./install.sh              # or: ./install.sh ~/path/to/your/notes
```

The script checks the list above and then does four things. It links `fleet` and `f` into `~/.local/bin`. It creates a home workspace (`~/fleet-home` unless you name another folder) with the briefs, a preferences file and a days-off file. It writes `~/.fleet/config.json`. It installs the queue panel into Herdr and binds `cmd-i` to it if that key is free.

It never overwrites a file you already have, so you can run it again after pulling changes.

Then:

1. Edit `~/.fleet/config.json`. Set your name, your repositories and your leads.
2. Edit the briefs in the home workspace's `leads/` folder so each lead knows what to watch.
3. Open Herdr and run `fleet up`.

`fleet up` starts whatever is not already running, so it is also how you recover after a reboot.

## Configure

Everything personal is in `~/.fleet/config.json`. `fleet config` prints what the fleet resolved it to.

| Key | What it sets |
|---|---|
| `owner` | Your name, as agents will use it in prompts. |
| `home` | The home workspace: `leads/*.md`, `preferences.md`, `days-off.md`. Requests without a PR run here. |
| `utcOffsetHours` | Your offset from UTC, for work hours and timestamps. It is fixed, so change it by hand when your clocks change. |
| `hours` | Work days (0 is Sunday) and opening and closing times. Leads do not sweep outside them. |
| `tickMinutes` | Minutes between sweeps, counted from opening time. |
| `maxWorkers` | How many workers run at once. The rest wait in line. |
| `repos` | Named checkouts. Give one a `github` name ("owner/repo") and PR links to it run in a worktree. |
| `leads` | Each lead's name and the repo it sits in, or `"home"`. The chief is added for you. |
| `shells` | Plain terminals `fleet up` keeps open for you, such as a dev server. |
| `prRepo` | The repo a bare number means, as in `/code-review 128`. |
| `prCommands` | Slash commands that take a PR. |
| `shortNames` | Worker name prefixes per command: `code-review` gives `review-128`. |
| `reviewCommand` | What `fleet reviews --dispatch` runs on each PR. |

`fleet.config.example.json` is a working example.

## Daily use

Open the queue with `cmd-i` in Herdr.

| Key | What it does |
|---|---|
| `j` / `k` | Move through the list. |
| `a` | Approve. The agent that filed the item carries out the action. |
| `e` | Edit the action first. `cmd-enter` approves your version. |
| `t` | Talk: reply to the agent. Any outward step you name is approved; the rest is a conversation. |
| `d` | Defer for an hour, until the end of the day, or until tomorrow morning. |
| `r` | Reject with a reason. The reason is saved to your preferences file. |
| `o` | Open the item's first link. |
| `g` | Go to the agent's terminal. |
| `n` | New request. |
| `v` | Switch between selectable text and rendered Markdown. |

From a shell the same things are `fleet list`, `fleet show <id>`, `fleet decide <id> approve --execute`, `fleet reply <id> <text>` and `f <request>`.

Sending a request:

```
f /code-review high https://github.com/your-org/app/pull/128
f @code why is the nightly job slow
f draft a reply to the thread about the migration
```

A PR link runs in a worktree of that repository. `@name` at the start forces where a request runs: a repo name, a lead name or `@home`. Anything else runs in your home workspace.

You can approve a review's outward steps up front by ending the request with `then:`. For example, `f /code-review high <PR url> then: post the blocking findings inline, no review body`. The worker still files its item first, then does those steps and no others.

`fleet reviews` lists the PRs waiting on you. `fleet reviews --dispatch` starts a review worker for each.

Rejections teach the fleet. Each reason you give lands in the log at the bottom of `preferences.md`, every agent reads that file before drafting, and once a week the chief folds the log into short rules.

## Make it yours

[docs/extending.md](docs/extending.md) covers adding a lead, adding a repository, changing the schedule, changing the panel and the environment variables. The usual first change is a new lead, which takes one Markdown file and one line of config.

## When something breaks

- A lead is missing: run `fleet up` again.
- An agent is waiting on a permission prompt: Herdr marks it "needs you". Go to it (`g` from its item) and answer. The fleet refuses to type into a blocked agent, so an approval fails loudly instead of answering the prompt by accident.
- A worker is stuck: `fleet workers status` shows each worker, its state and how long it has been quiet. `fleet workers retry <name>` restarts one that failed or died.
- An approved item was never carried out: the chief re-sends it on the next tick once the agent is idle.
- An action stopped halfway: approve it again. Every outward step that landed was recorded and is skipped the second time.
- The panel is empty or shows an error: `herdr-app status` lists what went wrong. Reinstall the panel with `tool/bin/fleet-install-mod`.
- A queue file is corrupt: `fleet list` names it and skips it. Fix or delete it under `~/.fleet/queue/`.

## What is in this repo

```
install.sh                   sets up the commands, home workspace, config and panel
fleet.config.example.json    a working config to copy from
template/                    what install.sh copies into your home workspace
  leads/_protocol.md         the rules every lead follows
  leads/_worker.md           the rules every worker follows
  leads/chief.md             the chief of staff
  leads/notes.md, code.md    two example leads to rewrite
  preferences.md, days-off.md
tool/                        the fleet CLI (src/), its tests, and the Herdr panel (herdr-mod/)
docs/                        the diagram and the extending guide
```

Runtime state (the queue, evidence, worker records, worktrees) lives in `~/.fleet/` and is not in any repository.

## Known limits

- The timezone is a fixed offset, so there is no daylight saving.
- The list of outward channels an item can name (`github`, `slack`, `notion`, `linear`, `posthog`, `email`, `none`) is set in code. See the extending guide to change it.
- No agent can send email. An email is always a draft you send yourself.
- It depends on Herdr's `hc` and `herdr-app` commands behaving as they did in the versions above.

## Tests

```
cd tool && npm test
```

The tests use a stub in place of `hc`, so they start no agents.
