---
name: foundry
description: "Foundry CLI for verified commits, receipts, seals, stokes, doctor, and ROADMAP.jsonl tasks."
license: MIT
metadata:
  version: "2.4.0"
---

CLI: `node "<foundry-root>/cli/foundry.mjs"` (`--format text|md|json`; `--help`).

Zero-config:
- `foundry commit --message --verify --stokes --mutate --in-place --strict --dry-run`
- `foundry verify --commit --range --verify --attest-squash --stokes --stokes-ancestor --mutate --in-place --baseline`
- `foundry doctor --hooks --strict-parity --refs --unused-deps --sessions --release --online --link --dry-run`
- `foundry impact --map`, `foundry run --timeout-ms --json -- <cmd>`
- `foundry stokes seal --out --file --contract`, `stokes verify --manifest --ablate --base`

Rules: stay in `planned_touches` (`task widen`; WIP: `task checkpoint`); `task close` runs `verify[]` + red/frozen (never pre-run; test edits need `--changed-behaviour`); `--no-red` is fixed at `task add`; never retry `HUMAN_ONLY`.

- `task status`, `task show`, `task check`, `task archive`, `task start`
- `foundry task list --status --limit --compact`, `foundry task search [q] --limit --compact`
- `task pick --limit`, `task pick-batch --max --worktree`
- `task add --title --touches --verify --stokes --depends --no-red --start`
- `task annotate --id --notes`, `task update-deps --id --depends`, `task widen --add --stokes --why`, `task checkpoint --commit`
- `foundry task close [id] --timeout-ms --mutate --stokes --in-place --commit --changed-behaviour`
- `foundry allow --list`, `foundry require-receipt`, `foundry seal --list --check --accept --stokes` (writes, `task update-status`, `task correct`: human-only)
