# herdr-fleet

A small fleet of AI agents that watch your work and queue up what needs you. They run Claude Code by default, and any space can run Codex, Cursor or another agent CLI instead. The work does not have to be code: meeting notes, to-dos, drafts and follow-ups go through the same queue. None of them posts, pushes, merges or sends anything until you approve it.

It runs in Herdr, a desktop app with a real window: a sidebar of spaces, tabs, buttons and panels you can click. It is not a terminal UI, so you do not need tmux or a set of memorised key chords to use it. You get one list to work through instead of a dozen terminals to babysit.

![The Fleet queue in Herdr: open items on the left, the selected item's summary, proposed action and evidence on the right](docs/queue.png)

The screenshots use a demo queue with made-up items.

## How it works

![How a fleet runs](docs/architecture.png)

The diagram source is `docs/architecture.excalidraw`. Open it at excalidraw.com to edit.

The plan space is where you work. It is an ordinary Claude Code session in its own space, with no brief and no sweeps. You think, plan and draft there, and when something should run in the background you say "send this off" and it becomes a worker. Most requests start here.

Leads are agents that stay running. Each has a brief, a Markdown file that says what to watch and what to file. The kit ships two: `notes` watches your to-dos and meeting notes, and `code` watches one repository for your PRs, review requests and a red build.

The chief of staff is a lead with no sources of its own. On every tick it re-briefs each lead and tells it to sweep. Then it rejects duplicates, re-sends approvals an agent never acted on, checks on workers, and writes a four-line digest for the top of the queue.

Workers are short-lived. Each request you send, from the plan space, the box at the top of the queue or `f <request>` in any shell, gets its own agent in its own space. A request with a PR link runs in a fresh git worktree, so it never touches your checkout.

The queue is where everything lands. An item has a title, a summary, an exact proposed action and the evidence behind it. You approve it, edit it, reply, defer or reject. Approving sends the item back to the agent that filed it, which does that action and nothing else.

`fleet loop` drives the sweeps: every two hours during your work hours, with a look at the workers every five minutes.

## Terms

| Term | Meaning |
|---|---|
| Space | Herdr's unit of work: one entry in the sidebar with its own tabs and terminals. Each agent gets one. |
| Agent | An AI session running in a space: Claude Code by default, or Codex, Cursor or another agent CLI. Herdr shows whether it is working, idle or waiting on you. |
| Lead | An agent that stays running and watches the sources in its brief. |
| Brief | The Markdown file that tells a lead what to watch and what to file. |
| Chief of staff | The lead that runs the others: it starts each sweep and tidies the queue. |
| Worker | An agent started for one request. It closes when you have dealt with its item. |
| Plan space | Your own general-purpose agent session, where you work and send requests off. |
| Queue | The list of items waiting for your decision. |
| Item | One thing an agent wants to do: a summary, an exact proposed action and evidence. |
| Fleet panel | The queue as a panel inside Herdr, opened with `cmd-i`. |
| Sweep, tick | A sweep is one pass by a lead over its sources. A tick is the timer telling every lead to sweep. |
| Worktree | A separate git checkout of a repository, so a worker never touches the one you are in. |

## Setup

You need:

- macOS
- the Herdr desktop app, with `herdr-app` and `hc` on your PATH (tested with herdr-app 0.1.18 and hc 0.1.22)
- Claude Code (`claude`). Other agents are optional, see "Other agents" below
- Node 24 or newer
- `git`, plus `gh` for PR links and `fleet reviews`

Install:

```
git clone https://github.com/AshRhazaly/herdr-fleet.git ~/code/herdr-fleet
cd ~/code/herdr-fleet
./install.sh              # or: ./install.sh ~/path/to/your/notes
```

The script links `fleet` and `f` into `~/.local/bin`, creates a home workspace (`~/fleet-home` by default) with the briefs, writes `~/.fleet/config.json`, adds the `send-off` skill to Claude Code, installs the queue panel into Herdr and binds `cmd-i` to it if that key is free. It never overwrites a file you already have, so you can run it again after pulling changes.

Then:

1. Edit `~/.fleet/config.json`: your name, your repositories, your leads.
2. Edit the briefs in the home workspace's `leads/` folder so each lead knows what to watch.
3. Open Herdr and run `fleet up`.

`fleet up` starts the leads, the chief and your plan space. It skips whatever is already running, so it is also how you recover after a reboot.

## Configure

Everything personal is in `~/.fleet/config.json`. `fleet config` prints what the fleet resolved it to, and `fleet.config.example.json` is a working example.

| Key | What it sets |
|---|---|
| `owner` | Your name, as agents use it in prompts. |
| `home` | The home workspace. Requests without a PR run here. |
| `utcOffsetHours` | Your offset from UTC. It is fixed, so change it by hand when your clocks change. |
| `hours` | Work days (0 is Sunday) and opening and closing times. Leads do not sweep outside them. |
| `tickMinutes` | Minutes between sweeps, counted from opening time. |
| `maxWorkers` | How many workers run at once. The rest wait in line. |
| `repos` | Named checkouts. Give one a `github` name ("owner/repo") and PR links to it run in a worktree. |
| `leads` | Each lead's name and the repo it sits in, or `"home"`. The chief is added for you. A lead can name its own `agent`. |
| `agent` | The command every lead runs. Default `["claude"]`. |
| `workerAgent` | The command workers run. Leave it out for Claude Code. |
| `shells` | Other spaces `fleet up` keeps open. With `argv` it runs a command: the example config starts `claude` in a space called `plan`. Without it you get a plain terminal, for a dev server. |
| `prRepo` | The repo a bare number means, as in `/code-review 128`. |
| `prCommands` | Slash commands that take a PR. |
| `shortNames` | Worker name prefixes per command: `code-review` gives `review-128`. |
| `reviewCommand` | What `fleet reviews --dispatch` runs on each PR. |

## Other agents

A space runs whatever command you give it, so the fleet is not tied to one provider.

```json
"agent": ["claude"],
"leads": [
  { "name": "notes", "repo": "home" },
  { "name": "code", "repo": "app", "agent": ["codex", "--no-daemon"] }
],
"shells": [
  { "name": "plan", "cwd": "~/fleet-home", "argv": ["cursor-agent"] }
],
"workerAgent": ["codex", "--no-daemon"]
```

The fleet passes the opening message as the last argument, so any CLI that accepts a first prompt that way will start. Codex needs `--no-daemon` under Herdr.

What has been tried: Claude Code, in daily use. Codex and Cursor leads and workers start with the right command in the tests, but nobody has run a full sweep with them yet. Two things differ from Claude Code:

- Workers on another agent have no heartbeat, so a long quiet one can be flagged as stalled when it is fine.
- Slash commands and skills such as `/code-review` and `send-off` belong to Claude Code. Another agent gets the request as plain words.

## Not only for code

Nothing in the queue is specific to engineering. A lead watches whatever its brief names, through whatever tools the agent already has: files on disk, a calendar, chat, a document or ticket connector. You can run a fleet with no repositories at all:

```json
"repos": {},
"leads": [
  { "name": "notes", "repo": "home" },
  { "name": "people", "repo": "home" }
]
```

Briefs that work well outside code:

- Meetings: after each meeting note lands, file the action items that are yours and a draft follow-up to the attendees.
- One-to-ones: the day before, file talking points built from the last notes and anything open since.
- To-dos: every morning, file what is overdue and what a calendar change has made urgent.
- Documents: when a shared document you own gets comments, file a draft reply for each.
- Vendors and hiring: when a thread has waited three days on you, file a draft reply.

Requests from the plan space work the same way:

```
f draft a reply to the thread about the renewal quote
f summarise yesterday's planning notes into decisions and owners
f prepare talking points for my 1-1 with Sam tomorrow
```

The rule is the same as for code. The agent drafts, you approve, and only then does anything get posted or sent. Email is always left as a draft for you to send.

You still install it from a terminal once, and you need Node and git for that.

## Daily use

Open the queue with `cmd-i` in Herdr.

| Key | What it does |
|---|---|
| `j` / `k` | Move through the list. |
| `a` | Approve. The agent that filed the item carries out the action. |
| `e` | Edit the action first. `cmd-enter` approves your version. |
| `t` | Reply to the agent. Any outward step you name is approved. |
| `d` | Defer for an hour, until the end of the day, or until tomorrow morning. |
| `r` | Reject with a reason. The reason is saved to your preferences file. |
| `o` | Open the item's first link. |
| `g` | Go to the agent's terminal. |
| `n` | New request. |

In the plan space, or any Claude Code session, say "send this off" followed by the request. Claude passes it to a new worker with the context it needs and tells you the worker's name.

From a shell the same things are `fleet list`, `fleet show <id>`, `fleet decide <id> approve --execute`, `fleet reply <id> <text>` and `f <request>`.

```
f /code-review high https://github.com/your-org/app/pull/128
f @code why is the nightly job slow
f draft a reply to the thread about the migration
```

A PR link runs in a worktree of that repository. `@name` at the start forces where a request runs: a repo name, a lead name or `@home`. Anything else runs in your home workspace.

End a review request with `then:` to approve its outward steps up front, for example `then: post the blocking findings inline, no review body`.

Each rejection reason lands in `preferences.md`, which every agent reads before drafting. Once a week the chief folds the log into short rules.

## What an item looks like

![A code review item: numbered findings as the proposed action, with Approve, Edit, Talk, Defer and Reject below](docs/review-item.png)

Findings are numbered so you can answer in a few words. Replying "post B1 and S1, drop the nits" approves those two comments and nothing else.

## Make it yours

[docs/extending.md](docs/extending.md) covers adding a lead, adding a repository, the schedule, the panel and the environment variables. The usual first change is a new lead, which takes one Markdown file and one line of config.

## When something breaks

- A lead is missing: run `fleet up` again.
- An agent is waiting on a permission prompt: Herdr marks it "needs you". Go to it (`g` from its item) and answer. The fleet refuses to type into a blocked agent.
- A worker is stuck: `fleet workers status` shows each one. `fleet workers retry <name>` restarts one that failed.
- An approved item was never carried out: the chief re-sends it on the next tick.
- An action stopped halfway: approve it again. Steps that already landed are skipped.
- The panel is empty or shows an error: run `herdr-app status`, then reinstall with `tool/bin/fleet-install-mod`.

## Known limits

- The timezone is a fixed offset, so there is no daylight saving.
- No agent can send email. An email is always a draft you send yourself.
- It depends on `hc` and `herdr-app` behaving as they did in the versions above.
- Runtime state (the queue, evidence, worktrees) lives in `~/.fleet/`, outside any repository.

## Tests

```
cd tool && npm test
```

The tests use a stub in place of `hc`, so they start no agents.
