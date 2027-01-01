---
name: code-review
description: Structured code change review checklist for verifying diffs, edge cases, tests, and regressions before wrapping up a coding task.
---

# Pre-Finish Code Review Skill

When asked to review changes or before concluding a non-trivial implementation:

1. Inspect `git status` and `git diff` to verify every touched file is intentional.
2. Check for edge cases: null/empty inputs, error handling, timeouts, path traversal or shell injection, concurrency/race conditions, and backward compatibility.
3. Verify tests cover both the happy path and failure/boundary cases, and re-run the full relevant test/build/lint suite.
4. Report findings ordered by severity (blocker, bug, risk, nit) with exact file paths and line references.
