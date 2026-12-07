---
name: foundry
description: Drives the zero-dependency Foundry 2.0 CLI (`foundry`) for single-ledger ROADMAP.jsonl task orchestration, scope widening, audited guardrail overrides, and multi-host diagnostics. Use when picking, starting, widening or closing tasks, auditing hooks/references/unused dependencies, or allowing a deliberate guardrail exception.
---

# Foundry CLI

Run `node "<foundry-root>/bin/foundry.mjs"` (or `foundry` on `PATH`). Every command prints one compact JSON line (`{"ok":true,...}`).

## Task & DAG Ledger (`ROADMAP.jsonl`)

- `foundry task status` — active task, `base_head`, `tree_digest`, and `verify[]` step states.
- `foundry task pick [--wave <n>] [--limit <n>]` — ready DAG tasks ranked by wave, priority, and blockers.
- `foundry task pick-batch [--wave <n>] [--max <n>] [--shared <paths>]` — parallel wave batch with disjoint `planned_touches`.
- `foundry task show <id>` (alias: `foundry task get <id>`) — read one entry.
- `foundry task add --title "<title>" --touches "src/a.mjs,tests/a.test.mjs" --verify "node --test" [--wave 1] [--depends "001"]`
- `foundry task start <id>` — set `in_progress` and seal `base_head` to `HEAD`.
- `foundry task widen --add <path> --why "<reason>" [--id <id>]` — widen active `planned_touches`.
- `foundry task close [<id>] [--commit "<msg>"]` — check scope since `base_head`, 6-language rules, and `verify[]`, then seal `proof.tree_digest`.

## Overrides & Diagnostics

- `foundry allow <check> --why "<reason>" [--file <rel>]` — record audited override in `$PLUGIN_DATA` (short ID or `<edition>.<id>`).
- `foundry doctor [--hooks] [--refs] [--unused-deps] [--sessions] [--json]` — 3-host hook health, Markdown links/anchors, unused deps, and session repeats.
- `foundry verify` / `foundry impact <file>` — live code checks and reverse-import callers/tests.
