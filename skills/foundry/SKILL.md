---
name: foundry
description: Drives the Foundry CLI (`foundry`): ROADMAP.jsonl task ledger, scope widening, override inspection and diagnostics. Use when picking, starting, widening or closing tasks, or auditing hooks/references/unused dependencies.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry`). Prints one JSON line.

## Task Ledger (`ROADMAP.jsonl`)

- `foundry task status [--id <id>]` — active task and its `verify[]`.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready tasks.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>] [--worktree]` — disjoint batch (or worktrees).
- `foundry task show <id>` — read one entry.
- `foundry task add --title "<t>" --touches "a.mjs,b.test.mjs" --verify "node --test" [--wave 1] [--depends "001"] [--summary "<s>"] [--notes "<n>"] [--no-red "<why>"]`
- `foundry task annotate --id <id> --notes "<n>"` — append a note (`task correct` is human-only).
- `foundry task checkpoint --commit "<msg>"` — unverified mid-task commit; raw `git commit` is denied in an open task.
- `foundry task start <id>` — set `in_progress`, seal `base_head`. Needs `verify[]`, else `NO_ACCEPTANCE`.
- `foundry task widen --add <a,b> --why "<reason>" [--id <id>]` — widen `planned_touches`.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit "<msg>"]` — scope, 6-lang rules, run `verify[]` (red proof on `base_head`, none if added `--no-red`; old tests must pass unless `--changed-behaviour "<why>"`); seal `proof`.

## Overrides & Diagnostics

- `foundry allow --list` — active overrides (`allow <check> --why ...` is human-only).
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--repo <dir>] [--json]`
- `foundry verify [--id <id>] [--baseline]` / `foundry verify --commit <sha> [--verify "<cmd>"]`
- `foundry impact <files>` / `foundry impact --map [files|globs]`
- `foundry run -- <cmd>` — compressed test/build runner (1-line PASS or failure frames; preserves exit code).
