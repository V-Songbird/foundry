---
name: foundry
description: "Drives the Foundry CLI (foundry) for ROADMAP.jsonl tasks, scope widening, overrides, impact, and diagnostics. Use when picking, starting, widening, or closing tasks, or running doctor. Not for hand-editing ROADMAP.jsonl."
license: MIT
metadata:
  version: "2.2.1"
---

Run `node "<foundry-root>/cli/foundry.mjs"` (JSON; `--help` lists flags).

```
[SKILL:FOUNDRY]
SENSE: task status, task pick; start <id> seals base_head.
WORK: stay in planned_touches; OUT_OF_SCOPE -> task widen; mid-task commit -> task checkpoint (not git commit).
CLOSE: task close runs verify[] + red proof; never pre-run. Intentional test edit -> --changed-behaviour.
HOLD: --no-red is fixed at task add; close refuses it.
DROP: retrying HUMAN_ONLY; ask owner.
```

- `foundry task status [<id>]`, `task show <id>`, `task check`
- `foundry task list [--status <s>] [--limit <n>] [--compact]`, `foundry task search <q> [--limit <n>] [--compact]`
- `foundry task pick [--limit <n>]`, `foundry task pick-batch [--max <n>] [--worktree]`
- `foundry task add --title <t> --touches <p> --verify <cmd> [--depends <d>] [--no-red <w>]`
- `foundry task annotate --id <id> --notes <n>`, `foundry task update-deps --id <id> --depends <d>`, `task archive`
- `foundry task start <id>`, `foundry task widen --add <p> --why <w>`, `foundry task checkpoint --commit <m>`
- `foundry task close [<id>] [--timeout-ms <n>] [--mutate] [--in-place] [--commit [<m>]] [--changed-behaviour <w>]`
- Human-only: `task update-status`, `task correct`, `allow <check>`, `require-receipt on|off`, `seal [<globs>]`
- `foundry allow --list`, `foundry require-receipt`, `foundry seal [--list] [--check]`
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]]`
- `foundry verify [<id>] [--mutate] [--in-place] [--baseline]`, `foundry verify --commit <sha>`, `foundry verify --range <r> [--attest-squash]`
- `foundry impact <files>`, `foundry impact --map`
- `foundry run [--timeout-ms <ms>] [--json] -- <cmd>`
