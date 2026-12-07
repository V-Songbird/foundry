---
name: foundry
description: Drives the zero-dependency Foundry 2.0 CLI (`foundry`) for single-ledger ROADMAP.jsonl task orchestration, scope widening, audited guardrail overrides, and multi-host diagnostics. Use when picking, starting, widening or closing tasks, auditing hooks/references/unused dependencies, or allowing a deliberate guardrail exception.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry` on `PATH`). Every command prints one compact JSON line (`{"ok":true,...}`).

## Task & DAG Ledger (`ROADMAP.jsonl`)

- `foundry task status [--id <id>]` — active task (or `worktree_tasks`), `base_head`, `tree_digest`, and `verify[]` states.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready DAG tasks ranked by wave, priority, and blockers.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>] [--worktree]` — disjoint-touch parallel wave batch (or isolated `.claude/worktrees/task-<id>` checkouts).
- `foundry task show <id>` (alias: `get <id>`) — read one entry.
- `foundry task add --title "<title>" --touches "src/a.mjs,tests/a.test.mjs" --verify "node --test" [--wave 1] [--depends "001"]`
- `foundry task start <id>` — set `in_progress` and seal `base_head` to `HEAD`.
- `foundry task widen --add <path> --why "<reason>" [--id <id>]` — widen `planned_touches`.
- `foundry task close [<id>] [--timeout-ms <ms>] [--commit "<msg>"]` — verify scope, 6-language checks, and `verify[]`, then seal `proof.tree_digest`.

## Overrides & Diagnostics

- `foundry allow <check> --why "<reason>" [--file <rel>]` — audited `$PLUGIN_DATA` override (`<id>` or `<edition>.<id>`).
- `foundry doctor [--hooks] [--strict-parity] [--refs] [--unused-deps] [--sessions] [--release [--online]] [--repo <dir>] [--json]` — 3-host parity, refs, unused deps, session repeats, and release gate.
- `foundry verify [--id <id>] [--baseline] [--timeout-ms <ms>]` / `foundry impact <files>` — live/cached baseline checks and callers/tests.
