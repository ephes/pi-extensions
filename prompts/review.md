---
description: Review the current diff with the bundled reviewer agent workflow
---
Use the `agent_workflow` tool in single-agent mode.

If the additional instructions ask for a review of commits, get their diff with read-only Git commands first and include it in the task.

Agent: `reviewer`
Task:
Review the current uncommitted diff in the current repository. Focus on bugs, regressions, hidden coupling, incorrect abstractions, maintainability risks, and security issues. The reviewer receives the uncommitted changes automatically and cannot run commands.

Additional review instructions:
$@
