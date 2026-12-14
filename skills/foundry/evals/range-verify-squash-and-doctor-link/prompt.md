---
tags: [skill-audit, v2.4]
max_turns: 16
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

Before squash-merging a pull request branch (`main..HEAD`) verified by `npm test`, produce a Markdown summary of continuous Foundry proof coverage along with copy-ready squash-merge attestation trailers. Also show how to preview installing the `foundry` PATH shim without writing files and audit installed host cache parity.
