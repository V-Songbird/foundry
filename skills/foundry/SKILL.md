---
name: foundry
description: "Drives the Foundry CLI (`foundry`): ROADMAP.jsonl task ledger, scope widening, override inspection and diagnostics. Use when picking, starting, widening or closing tasks, or auditing hooks/references/unused dependencies."
---

# Foundry CLI

Run `node "<foundry-root>/cli/foundry.mjs"`. Prints one JSON line; errors carry a `code` (`USAGE_ERROR` exits 2). `<command> [<sub>] --help` lists flags.

## Task Ledger (`ROADMAP.jsonl`)

- `foundry task status [<id>]`, `foundry task show <id>`, `foundry task list [--status <s,s>] [--compact]`, `foundry task search <text>`, `foundry task check`
- `foundry task pick [--limit <n>]` — ready tasks.
- `foundry task pick-batch [--max <n>] [--worktree]` — disjoint batch (or worktrees).
- `foundry task add --title "<t>" --touches <a,b> --verify "<cmd>" [--depends <ids>] [--no-red "<why>"]` — list flags may repeat.
- `foundry task annotate --id <id> --notes "<n>"`, `foundry task update-deps --id <id> --depends <ids>`, `foundry task archive`
- `foundry task start <id>` — seal `base_head`; needs `verify[]`.
- `foundry task widen --add <a,b> --why "<reason>"`
- `foundry task checkpoint --commit "<msg>"` — unverified commit; raw `git commit` is denied in an open task.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit ["<msg>"]]` — scope, code rules, `verify[]` with red proof on `base_head` (old tests must pass unless `--changed-behaviour "<why>"`). Refusals: `OUT_OF_SCOPE`/`CODE_CHECKS_FAILED` with `outside`, `findings`, `fix`.
- Human-only: `task update-status`, `task correct`, `allow <check>`, `require-receipt on|off`.

## Overrides & Diagnostics

- `foundry allow --list`, `foundry require-receipt`
- `foundry doctor [--hooks] [--refs] [--unused-deps] [--sessions] [--release]`
- `foundry verify [<id>] [--baseline]` / `foundry verify --commit <sha>`
- `foundry impact <files>` / `foundry impact --map`
- `foundry run [--timeout-ms <ms>] [--json] -- <cmd>` — compressed output, keeps the exit code (124 on timeout).
