---
name: context-diet
description: Use when exploring a large codebase, triaging noisy test output or handing a task to a new session. Find relevant lines, summarize failures and keep a short resume note.
---

# Context diet

> Standalone install: save as `.claude/skills/context-diet/SKILL.md` (Claude Code), `.agents/skills/context-diet/SKILL.md` (generic agents), or `.cursor/rules/context-diet.mdc` (Cursor).
> For the full kit (log filter, read guard hook, and agents), extract `token-saver-kit.zip` outside your project and run `install.mjs`.

## Find the code before reading the file

1. Search for a specific symbol or error, for example `rg -n 'parseDate' src tests`. Use the client's search tool if `rg` is unavailable.
2. Read the matching function and its nearest test. For a match at line 85, try `offset: 70, limit: 40`. Expand only when a caller or dependency matters.
3. Record `file:line`, what the code does and the next question. Reuse the note unless the file changes. Skip dependencies, generated output and lockfiles by default.

## Keep the failure, not the whole log

Run the narrowest relevant check. If the full kit is installed, wrap verbose commands from the project root:

```sh
node .token-saver/scripts/run-lean.mjs --max-lines 40 -- npm test
```

Otherwise use the runner's quiet or single-test mode. Report the exact command, exit status, first relevant error and nearest application frame. If the summary omits needed evidence, search the saved log for the failing test. Do not paste raw logs, credentials or private data.

After two different fixes fail on the same bug, stop editing. Request a review with the expected behavior, reproduction command, error, both attempts and exact code locations.

## Hand off a task

When the next session would need to reconstruct progress, leave a note under 40 lines. Only save `state.md` if it is ignored by Git and safe to update. Otherwise provide the note in chat.

```text
Goal: What should the user observe?
Changed: Which files changed, and why?
Checked: What ran, and what happened?
Blocker: What is still unknown?
Next: Which file:line should I inspect, and which check should I run?
```

Resume from the note and confirm that the cited code is still current. A task switch is a good time to drop irrelevant history; a fixed turn count is not a reason to restart.
