---
name: foundry
description: Drives the zero-dependency Foundry 2.0 CLI (`foundry`) for single-ledger ROADMAP.jsonl task orchestration, scope widening, audited guardrail overrides, and multi-host diagnostics. Use when picking, starting, widening or closing tasks, auditing hooks/references/unused dependencies, or allowing a deliberate guardrail exception.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry`). Prints one compact JSON line (`{"ok":true,...}`).

## Task & DAG Ledger (`ROADMAP.jsonl`)

- `foundry task status [--id <id>]` — active task (`worktree_tasks`), `base_head`, `tree_digest`, `verify[]`.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready DAG tasks by wave/priority/blockers.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>] [--worktree]` — disjoint wave batch (or `.claude/worktrees/task-<id>`).
- `foundry task show <id>` (`get <id>`) — read one entry.
- `foundry task add --title "<t>" --touches "a.mjs,b.test.mjs" --verify "node --test" [--wave 1] [--depends "001"]`
- `foundry task start <id>` — set `in_progress`, seal `base_head`, emit bounded `symbol_map`.
- `foundry task widen --add <path> --why "<reason>" [--id <id>]` — widen `planned_touches`.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit "<msg>"]` — check scope, 6-lang rules, `verify[]`; seal `proof`.

## Overrides & Diagnostics

- `foundry allow <check> --why "<reason>" [--file <rel|glob>] [--once] [--permanent]` / `--revoke <check> [--file <rel>]` / `--list` — `$PLUGIN_DATA` overrides (24h TTL unless task-scoped/`--once`/`--permanent`).
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--repo <dir>] [--json]`
- `foundry verify [--id <id>] [--baseline] [--timeout-ms <ms>]` / `foundry impact <files>` / `foundry impact --map [files|globs]`
