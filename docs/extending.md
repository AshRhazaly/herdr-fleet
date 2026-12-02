# Extending your fleet

The briefs and the config are yours to change. The code under `tool/` rarely needs touching.

## Add a lead

A lead is one Markdown file and one line of config.

1. Write `leads/<name>.md` in your home workspace. Copy `notes.md` or `code.md` and keep the shape: which folder it runs in, a numbered list of sources, and its execute rules. For each source say what to look at, what counts as changed, and what item to file, including the kind and priority.
2. Add it to `leads` in `~/.fleet/config.json`:

   ```json
   { "name": "inbox", "repo": "home" }
   ```

   `repo` is where the agent runs: `"home"`, or a name from `repos`.
3. Run `fleet up`. It starts the new lead and leaves the others alone. The chief picks it up on the next tick because it reads the lead list from `fleet config`.

Names are lowercase letters, digits and dashes. `chief` is taken.

A good source is narrow. "Open PRs of mine where CI failed since I last looked" files useful items. "Anything interesting in the repo" files noise, and you will end up rejecting most of it.

After you edit a brief, tell the lead to pick it up: `fleet refresh <name>`.

## Add a repository

```json
"repos": {
  "app": { "path": "~/code/app", "github": "your-org/app" },
  "docs": { "path": "~/code/docs" }
}
```

With a `github` name, a PR link to that repository runs in a detached worktree under `~/.fleet/worktrees/<repo>/<worker>`, `fleet reviews` includes its PRs, and `fleet workers prune` removes a worktree once its PR is merged or closed. Without one, the repo is still a valid place to run (`f @docs fix the broken links`) and each request gets a worktree of the default branch.

Set `prRepo` to the repository a bare number should mean.

## Run a different agent

`agent` is the command every lead and the chief run. A lead can override it with its own `agent`, and `workerAgent` sets it for workers:

```json
"agent": ["claude"],
"leads": [{ "name": "code", "repo": "app", "agent": ["codex", "--no-daemon"] }],
"workerAgent": ["cursor-agent"]
```

The opening message is appended as the last argument. For a lead that is one line telling it to read its brief. For a worker on Claude Code it is your request, with the worker rules in the system prompt. For a worker on any other agent the rules and the request arrive together as one message, and there are no heartbeat hooks, so `fleet workers status` can show it as stalled while it is working.

The briefs in `leads/` use `fleet add` from a shell, which any agent that can run commands can do. The parts that assume Claude Code are slash commands, skills and the permission prompt wording in `_worker.md`.

## Add a space that is not a lead

`shells` lists spaces that `fleet up` keeps open without a brief:

```json
"shells": [
  { "name": "plan", "cwd": "~/fleet-home", "argv": ["claude"] },
  { "name": "dev-server", "cwd": "~/code/app" }
]
```

With `argv` the space runs that command. `plan` above is a general-purpose Claude Code session to work in and send requests from. Without `argv` you get a plain terminal.

The `send-off` skill is installed at `~/.claude/skills/send-off/SKILL.md`. Edit it to change the phrases that trigger it.

## Change the schedule

`hours.days` uses 0 for Sunday through 6 for Saturday. `hours.open` and `hours.close` are `"HH:MM"`. `tickMinutes` counts from opening time, so 120 with a 09:00 start ticks at 09:00, 11:00, 13:00, 15:00 and 17:00.

The loop reads the config when it starts. After a change, stop it and let `fleet up` start it again:

```
hc kill fleet-loop
fleet up
```

`fleet tick` runs one sweep now. `fleet hours` prints `in` or `out`.

Days off go in `days-off.md` in your home workspace, one date per line. Leads check it before each sweep.

## Change how workers are named and routed

`prCommands` lists the slash commands that take a PR. Only these accept a bare PR number and a `then:` suffix. If you use a review skill of your own, add its name here.

`shortNames` maps a command to a worker name prefix. Without an entry the command's own name is used, and a plain request becomes `task-<time>`.

`reviewCommand` is what `fleet reviews --dispatch` runs. `--level max` swaps the last word.

## Change what agents are allowed to do

Two files hold the rules, and both are plain prose that the agents read.

- `leads/_protocol.md` is the contract for every lead: the commands it answers, how to write an item, and how to post a review.
- `leads/_worker.md` is the contract for workers.

The rule that matters most is in both: nothing outward happens before approval. If you loosen it, do it for one named action at a time.

Your own standing preferences belong in `preferences.md`, under `## Rules`. That is the file to edit when the fleet keeps doing something you dislike.

## Change the panel

The queue panel is one file, `tool/herdr-mod/fleet/main.js`. Herdr runs a copy of it, so after an edit run:

```
tool/bin/fleet-install-mod
```

That copies the file into Herdr's mods folder and checks that it loads. A symlink does not work, because Herdr does not reload a mod through one.

The key that opens the panel is in `~/.config/herdr-app/keys.json`, under `global`, as `"mod.open:fleet"`.

## Change the outward channels

An item names where its action will write (`--channel github`), and the fleet will not close such an item without a recorded step or fresh evidence. The allowed names are the `Channel` type and the `CHANNELS` list at the top of `tool/src/queue.ts`. Add yours there, and to the `fleet add` examples in `_protocol.md` and `_worker.md` so the agents know it exists.

## Environment variables

| Variable | Effect |
|---|---|
| `FLEET_HOME` | Where runtime state lives. Default `~/.fleet`. |
| `FLEET_CONFIG` | The config file. Default `$FLEET_HOME/config.json`. |
| `FLEET_PREFERENCES` | The preferences file. Default `preferences.md` in the home workspace. |
| `FLEET_WORKTREES` | Where worktrees go. Default `$FLEET_HOME/worktrees`. |
| `FLEET_MAX_WORKERS` | Overrides `maxWorkers` for one command. |
| `FLEET_AUTO_RETRY` | Set to `1` for the loop to restart a worker once if it died in the last 30 minutes. Off by default, because a worker you closed by hand looks the same as a crash. |
| `HC_BIN`, `HERDR_APP_BIN` | Other paths to `hc` and `herdr-app`. The tests use these to swap in a stub. |
| `HERDR_APP_HOME` | Herdr's config folder. Default `~/.config/herdr-app`. |

Every lead and worker is started with `FLEET_WORKER=1` in its environment. Use it in your own Claude Code hooks to skip fleet sessions.

## Where state lives

```
~/.fleet/
  config.json     your config
  queue/          one JSON file per item
  evidence/<id>/  reports, patches and screenshots for an item
  seen/           what each lead saw on its last sweep
  digest.md       the chief's four lines
  workers/        one record and one heartbeat file per worker, and the background log
  worktrees/      PR checkouts for workers
```

Deleting `seen/<lead>.json` makes that lead treat everything as new on its next sweep.

## Run the tests

```
cd tool && npm test
```

They run against a stub of `hc` and a fixture config in `tool/test/fixtures/`, so they start no agents and read none of your files.
