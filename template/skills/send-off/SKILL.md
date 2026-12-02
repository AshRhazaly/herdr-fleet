---
name: send-off
description: Use when the user says "send this off", "send it off", "fire this off", "background this", "dispatch this" or "/send-off" followed by a request. Hands the request to a new fleet worker with `fleet dispatch` instead of doing it here; the result comes back to the fleet queue (the Fleet panel in Herdr, cmd-i). Also routes follow-ups on a worker's open queue item with `fleet reply`.
---

# Send off

The user wants this request done in the background by a fleet worker, not in this conversation. Do not do the work yourself, not even part of it. Hand it over and say where it went.

## Steps

1. **Is it a follow-up to a worker's open item?** If the request refers to something a worker already filed ("update that message", "post B1 too"), check `fleet list --json` for an open item from that worker. If there is one, send it there and stop:
   ```
   fleet reply <id> "<the user's words>"
   ```
   A done, rejected or missing item means a new worker (step 2), with the earlier result pasted in as context.

2. **Build the request.** Keep the user's words, including slash commands, exactly as typed. A worker starts with no memory of this conversation, so add what it needs and only that:
   - text, links or decisions from earlier in this conversation that the request points at ("the message above", "that PR")
   - the earlier draft, when this revises one

   Do not add instructions about filing to the queue or not posting. The worker's own brief covers that.

3. **Dispatch.** Send multi-line text through a quoted heredoc so nothing is expanded:
   ```bash
   fleet dispatch "$(cat <<'EOF'
   <request>
   EOF
   )"
   ```
   Routing is automatic: a PR link to a configured repository runs in a worktree of that PR, everything else in the home workspace. Start the request with `@<repo>` or `@<lead>` only if the user named one and there is no link. `fleet config` lists the names.

4. **Report in one or two lines:** the worker name, whether it is starting or queued, and that the result will show in the Fleet panel in Herdr (`cmd-i`). If you added context in step 2, say what in a few words.

## When it fails

- `fleet: command not found`: the fleet is not set up on this machine. Say so. Do not do the work instead unless the user asks.
- `fleet dispatch` errors: show the error line. `fleet workers` shows what is running, and `~/.fleet/workers/fleet-bg.log` has start failures.
- Inside a fleet worker (your system prompt says you are one): do not dispatch. Tell the user to send it from the Fleet panel or their own session.
