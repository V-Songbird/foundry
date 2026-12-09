---
name: foundry
description: Drives the zero-dependency Foundry 2.0 CLI (`foundry`) for single-ledger ROADMAP.jsonl task orchestration, scope widening, override inspection, and multi-host diagnostics. Use when picking, starting, widening or closing tasks, or auditing hooks/references/unused dependencies.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry`). Prints one compact JSON line (`{"ok":true,...}`).

## Task & DAG Ledger (`ROADMAP.jsonl`)

- `foundry task status [--id <id>]` — active task (`worktree_tasks`), `base_head`, `tree_digest`, `verify[]`.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready DAG tasks by wave/priority/blockers.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>] [--worktree]` — disjoint wave batch (or `.claude/worktrees/task-<id>`).
- `foundry task show <id>` (`get <id>`) — read one entry.
- `foundry task add --title "<t>" --touches "a.mjs,b.test.mjs" --verify "node --test" [--wave 1] [--depends "001"] [--summary "<s>"] [--notes "<n>"]`
- `foundry task annotate --id <id> --notes "<n>"` — append a note (`task correct` is human-terminal-only).
- `foundry task start <id>` — set `in_progress`, seal `base_head`, emit bounded `symbol_map`. Needs `verify[]`, else `NO_ACCEPTANCE`.
- `foundry task widen --add <path> --why "<reason>" [--id <id>]` — widen `planned_touches`.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit "<msg>"]` — check scope, 6-lang rules, run `verify[]` itself; seal `proof`.

## Overrides & Diagnostics

- `foundry allow --list` — list active `$PLUGIN_DATA` overrides (granting/revoking overrides via `foundry allow <check> --why ...` is human-terminal-only).
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--repo <dir>] [--json]`
- `foundry verify [--id <id>] [--baseline] [--timeout-ms <ms>]` / `foundry impact <files>` / `foundry impact --map [files|globs]`
