---
type: llm
focus: trace
weight: 1
---

The response uses `foundry verify --range main..HEAD --verify "npm test" --attest-squash --format md` (supplying `--verify` explicitly so commit trailer text is never executed) to check continuous proof coverage and emit `Foundry-Squash-*` trailers.
