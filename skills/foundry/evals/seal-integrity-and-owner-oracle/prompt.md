---
tags: [skill-audit, v2.4]
max_turns: 16
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

Before an agent starts implementing a parser rewrite, we want to lock our golden snapshots under `tests/fixtures/*.snap`, anchor intent with an owner-authored failing acceptance test at `tests/accept-parser.test.mjs` verified by `node --test tests/accept-parser.test.mjs`, and check whether any currently sealed files have drifted. State which `foundry seal` commands the agent may run directly and which must be run by the owner in their own terminal.
