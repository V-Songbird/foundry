---
name: foundry
description: Drives the Foundry 2.0 CLI (`foundry`) for single-ledger ROADMAP.jsonl task orchestration, scope widening, override inspection, and multi-host diagnostics. Use when picking, starting, widening or closing tasks, or auditing hooks/references/unused dependencies.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry`). Prints one JSON line.

## Task Ledger (`ROADMAP.jsonl`)

- `foundry task status [--id <id>]` — active task, `base_head`, `tree_digest`, `verify[]`.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready tasks.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>] [--worktree]` — disjoint batch (or worktrees).
- `foundry task show <id>` (`get <id>`) — read one entry.
- `foundry task add --title "<t>" --touches "a.mjs,b.test.mjs" --verify "node --test" [--wave 1] [--depends "001"] [--summary "<s>"] [--notes "<n>"] [--no-red "<why>"]`
- `foundry task annotate --id <id> --notes "<n>"` — append a note (`task correct` is human-only).
- `foundry task checkpoint --commit "<msg>"` — unverified mid-task commit; raw `git commit` is denied in an open task.
- `foundry task start <id>` — set `in_progress`, seal `base_head`. Needs `verify[]`, else `NO_ACCEPTANCE`.
- `foundry task widen --add <path> --why "<reason>" [--id <id>]` — widen `planned_touches`.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit "<msg>"]` — check scope, 6-lang rules, run `verify[]`: it must fail on `base_head` (`NOT_DISCRIMINATING`, unless added `--no-red`) and old tests must still pass (`BEHAVIOUR_CHANGED`, unless `--changed-behaviour "<why>"`); seal `proof`.

## Overrides & Diagnostics

- `foundry allow --list` — active overrides (`foundry allow <check> --why ...` is human-only).
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--repo <dir>] [--json]`
- `foundry verify [--id <id>] [--baseline] [--timeout-ms <ms>]` / `foundry impact <files>` / `foundry impact --map [files|globs]`
