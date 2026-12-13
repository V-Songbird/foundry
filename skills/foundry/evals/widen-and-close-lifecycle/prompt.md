---
tags: [skill-audit]
max_turns: 16
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

Active task 012 in ROADMAP.jsonl only lists `src/index.mjs` in `planned_touches`, but fixing the bug also required updating `src/helpers.mjs` and intentionally changing an old assertion in `tests/index.test.mjs`. Give the exact sequence of Foundry CLI commands to widen scope, avoid pre-running verify[], and close task 012 cleanly.
