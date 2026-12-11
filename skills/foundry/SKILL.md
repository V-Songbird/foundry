---
name: foundry
description: "Drives the Foundry CLI (`foundry`): ROADMAP.jsonl task ledger, scope widening, override inspection and diagnostics. Use when picking, starting, widening or closing tasks, or auditing hooks/references/unused dependencies. Not for hand edits to ROADMAP.jsonl."
---

Run `node "<foundry-root>/cli/foundry.mjs"` (`foundry` may be off PATH). One JSON line; errors carry `code`, `fix`; `<cmd> [<sub>] --help` lists flags.

```
[SKILL:FOUNDRY]
SENSE: task status, task pick; start <id> seals base_head.
WORK: stay in planned_touches; OUT_OF_SCOPE -> task widen; commit mid-task -> task checkpoint (not git commit).
CLOSE: task close runs verify[] and red proof itself; never pre-run. Old tests changed on purpose -> --changed-behaviour.
HOLD: --no-red is fixed at task add; close refuses it.
DROP: retrying HUMAN_ONLY; ask the owner.
```

- `foundry task status [<id>]`, `foundry task show <id>`, `foundry task check`
- `foundry task list [--status <s,s>] [--limit <n>] [--compact]`, `foundry task search <text> [--limit <n>] [--compact]`
- `foundry task pick [--limit <n>]`, `foundry task pick-batch [--max <n>] [--worktree]`
- `foundry task add --title "<t>" --touches <a,b> --verify "<cmd>" [--depends <ids>] [--no-red "<why>"]`
- `foundry task annotate --id <id> --notes "<n>"`, `foundry task update-deps --id <id> --depends <ids>`, `foundry task archive`
- `foundry task start <id>`, `foundry task widen --add <a,b> --why "<why>"`
- `foundry task checkpoint --commit "<msg>"`
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit ["<msg>"]] [--changed-behaviour "<why>"]`- Human-only: `task update-status`, `task correct`, `allow <check>`, `require-receipt on|off`.
- `foundry allow --list`, `foundry require-receipt`
- `foundry doctor [--hooks] [--refs] [--unused-deps] [--sessions] [--release]`
- `foundry verify [<id>] [--baseline]`, `foundry verify --commit <sha>`
- `foundry impact <files>`, `foundry impact --map`
- `foundry run [--timeout-ms <ms>] [--json] -- <cmd>`: keeps the exit code, 124 on timeout.
