---
name: stokes
description: "Authors, seals, and verifies Stokes physical differential contracts (Sigma DSL, CoW sandboxes, sensors, holonomy, ablation) via foundry CLI. Use to prove real executable behavior. Not for ROADMAP.jsonl tasks (use foundry)."
license: MIT
metadata:
  version: "2.4.0"
---

Run `node "<foundry-root>/cli/foundry.mjs"` (`--format text|md|json`).

Stokes verifies real executables in isolated CoW sandboxes against sealed differential laws, sensors, concolic probes, and holonomy loops, stamping `Foundry-Stokes-*` trailers.

## Commands

- Agent seal (`agent-write-once`): `foundry stokes seal [<file>] --out <m> [--file <p>] [--contract "<dsl>"] [--no-hmac]`
- Owner seal (`owner-sealed`, human-only; never retry `HUMAN_ONLY`): `foundry seal --stokes [<file>] --out <m> [--contract "<dsl>"]`
- Verify: `foundry stokes verify [<m>] [--manifest <p>] [--ablate] [--base <ref>] [--samples <n>] [--timeout-ms <ms>] [--require-hmac]`
- Receipts: `foundry commit --stokes <m>`, `foundry task add|widen|close --stokes <m>`
- Re-verify (zero-RCE): `foundry verify --commit <sha> --stokes <m> | --stokes-ancestor [<ref>]` (or `STOKES_SIGMA_HMAC_KEY`); same on `foundry verify --range <a..b>`

## Compact Sigma DSL

```text
sigma v1 <id>
target node src/app.mjs
sources src/app.mjs
domain x: int(1..100)
sensor out: stdout
law mono [monotonic]: run(x + 1) >= run(x)
holonomy loop: add -> undo == id
```

Sensors: `stdout`, `stderr`, `exit_code`, `file`, `json`, `regex`, `sqlite`, `png`, `wav`, `cdp`, `http`, `fs`.

## Rules

- Write-once: never overwrite/re-seal a path, `sigma.id`, or target (`STOKES_WRITE_ONCE_VIOLATION`); ask owner for `foundry seal --stokes`.
- Anti-vacuity: >=1 repo source, no inline eval (`node -e`, `python -c`, `sh -c`), relational laws only, fail closed on inconclusive runs.
- Zero-RCE: `verify --commit`/`--range` never runs `Foundry-Stokes` without `--stokes`, `--stokes-ancestor`, or `STOKES_SIGMA_HMAC_KEY`.
