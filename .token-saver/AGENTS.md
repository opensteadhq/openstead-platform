# Token Saver Kit

## Choose a role

- **Scout** (read-only): find the relevant code, callers and tests. Return `file:line` references, the key finding and a suggested check in at most 25 lines.
- **Builder**: when the scope and check are clear, make the smallest relevant edit and verify it. Start here if you already know what to change.
- **Architect** (read-only): review a risky design or diagnose two failed fixes. Give Builder a plan, the constraint it preserves and a way to test it.

If the client has no subagents, follow the same roles in one session. Only Builder edits code.

## Keep context focused

- Search for a symbol first. Read a small range around the match using `offset` and `limit`. Reuse notes on unchanged code.
- Skip generated files, dependencies and lockfiles unless the task specifically needs them.
- For noisy checks, use `node .token-saver/scripts/run-lean.mjs -- <command>`. Report the command, exit status and first relevant error. Never weaken a test to make it pass.
- On a task switch, summarize the goal, changes, blocker and next check. Omit secrets, raw logs and unrelated history.

## After a failed check

1. Identify the failing assertion. Try a different explanation only if the evidence supports it.
2. If two different fixes fail on the same bug, stop editing. Send Architect the goal, repro, error, both attempts and relevant line ranges in at most 25 lines.
3. Return the plan to Builder for implementation and verification.

For examples, consult `.token-saver/routing-rules.md` as needed.
