# Choosing a role

Use the role that answers the next question. You can start with Builder if you already know the change and how to test it. These are working instructions, not automatic model selection.

| Question | Role | Return |
| --- | --- | --- |
| Where does this happen? | Scout · read-only | Up to 25 lines of findings, code locations and a suggested check |
| Can we make this change and verify it? | Builder · edits and runs checks | Changed files, command and actual result |
| Which design is safe, or why did both fixes fail? | Architect · read-only | Decision, risks and a testable plan for Builder |

## Example: an empty search shows old results

These examples use a fictional project. Substitute your own paths and commands.

```text
/scout Where does clearing the search box reset results? Find the nearest test.
/build In src/search.ts, clear stale results on empty input. Add a regression case in tests/search.test.ts. Run npm test -- search.
```

If the first fix fails, inspect the failing assertion before trying something different. Two distinct failed fixes on the same bug are a reason to ask for review. A missing test dependency is a setup problem, not evidence against a fix.

Pass only the following details to Architect, in at most 25 lines:

```text
Goal: Clearing the input should leave the results list empty.
Repro: npm test -- search (exit 1)
Failure: Expected 0 results after clear, received 3.
Attempt 1: Reset the list on clear. A pending response repopulated it.
Attempt 2: Cancel the debounce timer. Already-started requests still completed.
Code: src/search.ts:22-61, tests/search.test.ts:40-73
Question: How should we handle a response for a previous query?
```

Ask for a plan and a check that could disprove it. Then have Builder implement and verify the change. For a design review before implementation, provide the requirement, tradeoffs and affected files instead of inventing failed attempts.

## Check whether a change helped

- Compare similar completed tasks. Record the model, checks passed, input and output usage, and retries. Include subagent work when you have those transcripts.
- Look at the largest tool results. If one test dominates, target that test or wrap the runner with `node .token-saver/scripts/run-lean.mjs -- <command>`.
- Cached input is not the same as money saved. Eligibility, retention and pricing vary by [provider and model](https://openrouter.ai/docs/guides/best-practices/prompt-caching). Keep repeated instructions stable when useful, but remove stale context. Use billing records for actual cost.
