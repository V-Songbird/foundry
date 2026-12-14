---
name: stokes
description: "Authors, seals, and verifies Stokes physical differential contracts (Sigma DSL, CoW sandboxes, sensors, holonomy). Not for ROADMAP.jsonl tasks."
license: MIT
metadata:
  version: "2.4.0"
---

CLI: `node "<foundry-root>/cli/foundry.mjs"` (`--format text|md|json`). Verifies executables in CoW sandboxes via differential laws, sensors, concolic probes, and holonomy (`Foundry-Stokes-*`).

## Commands

- Seal (`agent-write-once`): `foundry stokes seal [<file>] --out <m> [--file <p>] [--contract "<dsl>"] [--no-hmac]`
- Owner seal (`owner-sealed`, human-only): `foundry seal --stokes [<file>] --out <m> [--contract "<dsl>"]`
- Verify: `foundry stokes verify [<m>] [--manifest <p>] [--ablate] [--base <ref>] [--samples <n>] [--timeout-ms <ms>] [--require-hmac]`
- Receipts: `foundry commit --stokes <m>`, `foundry task add|widen|close --stokes <m>`
- Re-verify: `foundry verify --commit <sha> --stokes <m> | --stokes-ancestor [<ref>]` (or `STOKES_SIGMA_HMAC_KEY`), `foundry verify --range <a..b>`

## Sigma DSL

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

- Write-once: never overwrite path, `sigma.id`, or target (`STOKES_WRITE_ONCE_VIOLATION`); ask owner for `foundry seal --stokes`.
- Anti-vacuity: >=1 repo source, no inline eval (`node -e`, `python -c`, `sh -c`), relational laws only; fail closed.
- Zero-RCE: `verify --commit`/`--range` needs `--stokes`, `--stokes-ancestor`, or `STOKES_SIGMA_HMAC_KEY`.
- Spec: [stokes-spec.md](../../docs/stokes-spec.md)
