<div align="center">
  <img src="assets/banner-light.png#gh-light-mode-only" alt="Foundry" width="900" />
  <img src="assets/banner-dark.png#gh-dark-mode-only" alt="Foundry" width="900" />
  <h1>Foundry</h1>
  <p><strong>Prompts ask. Foundry enforces.</strong> Six small add-ons that keep your AI coding assistant clear, focused and on track.</p>
</div>

<p align="center"><strong>Available on</strong></p>
<table align="center">
  <tr>
    <td align="center"><a href="#claude-code"><img src="assets/edition-claude.svg" alt="" width="80" height="80" /><br />Claude Code</a></td>
    <td align="center"><a href="#codex"><img src="assets/edition-codex.svg" alt="" width="80" height="80" /><br />Codex</a></td>
    <td align="center"><a href="#antigravity"><img src="assets/edition-antigravity.svg" alt="" width="80" height="80" /><br />Antigravity</a></td>
  </tr>
</table>

<p align="center"><a href="#install"><strong>Install</strong></a> · <a href="#where-to-start">Where to start</a> · <a href="#the-plugins">The plugins</a> · <a href="#does-it-work">Does it work?</a> · <a href="#good-to-know">Good to know</a> · <a href="#support">Support</a></p>

Needs Claude Code 2.1.323+, [Node.js](https://nodejs.org) 22+ and Git. Inside Claude Code, try your first add-on in two lines:

```text
/plugin marketplace add V-Songbird/foundry
/plugin install razor@foundry
```

Start a new chat, then run `claude plugin list` to see `razor`. Using [Codex](#codex) or [Antigravity](#antigravity)?

## Why Foundry?

Asking an AI assistant to stay focused does not always stick. Over a long chat, it writes walls of text, overcomplicates simple requests or forgets your plan. It can also get lost in your folders or edit parts of your project you never asked it to touch.

Writing longer instructions only asks nicely. Foundry gives your AI six small, local add-ons. Each one solves one everyday frustration automatically and stays out of your way otherwise.

<p align="center"><img src="assets/pipeline.svg" alt="Six everyday problems, six focused add-ons. Foreman keeps your plan, Anneal maps files, Razor keeps changes small, Collet guards tasks, Hush clarifies replies, and Mod Kit styles Claude." width="700" /></p>

*Illustrative workflow. Install one add-on on its own, or combine the ones you need.*

Claude Code is the main app. Four add-ons (`Foreman`, `Razor`, `Anneal`, `Collet`) also work in Codex and Antigravity. Everything runs on your own computer: no cloud account or tracking.

## Where to start

- **Start here (zero setup):** Install [Hush](https://github.com/V-Songbird/hush) on Claude Code for clear, readable answers that save tokens in long chats. Install [Razor](https://github.com/V-Songbird/razor) to stop the AI from overcomplicating simple requests (`Claude Code`, `Codex`, `Antigravity`). Want to try both ideas without installing anything? Copy the two text files in [Flint](https://github.com/V-Songbird/flint).
- **As your project grows:** Add [Foreman](https://github.com/V-Songbird/foreman) so every new chat remembers your plan. Add [Collet](https://github.com/V-Songbird/collet) to keep each chat inside one task until it works. Add [Anneal](https://github.com/V-Songbird/anneal) when the AI gets lost in your folders or trusts outdated notes. All three work on `Claude Code`, `Codex` and `Antigravity`.
- **Customizing Claude itself:** Add [Mod Kit](https://github.com/V-Songbird/mod-kit) on Claude Code if you build custom panels, bars or themes that match Claude's real look.

## The plugins

| Plugin | When to use it | What you get | Hosts |
| --- | --- | --- | --- |
| [Hush](https://github.com/V-Songbird/hush) | AI replies feel like walls of text that are hard to follow | Clear, scannable answers showing what changed and what to do next, tuned to your preferred length, plus quieter long chats that save tokens | Claude Code |
| [Razor](https://github.com/V-Songbird/razor) | Simple requests turn into bloated, overcomplicated code | Keeps changes small by reusing what your project already has, blocks unnecessary extras before they pile up, and lowers session cost | Claude Code, Codex and Antigravity |
| [Foreman](https://github.com/V-Songbird/foreman) | Every new chat forgets your plan and what comes next | Keeps a live project plan beside your files, picks the next task with checked context, and shows a live task panel in Claude Code | Claude Code, Codex and Antigravity |
| [Anneal](https://github.com/V-Songbird/anneal) | The AI gets lost in your folders or trusts outdated notes | Maps confusing areas so the AI finds the right files faster, flags outdated guides, and learns from past chats where it went in circles | Claude Code, Codex and Antigravity |
| [Collet](https://github.com/V-Songbird/collet) | The AI edits unrelated parts of your app or says "done" too early | Locks each chat to one task with no setup files to copy, blocks shortcuts that hide failures, and waits until your check passes | Claude Code, Codex and Antigravity |
| [Mod Kit](https://github.com/V-Songbird/mod-kit) | Custom Claude panels or themes look misaligned or clash in dark mode | Guides the AI with Claude's real colors and spacing, lets you preview your design locally, and catches common visual bugs before you use it | Claude Code |

## Does it work?

Every behavior change is tested in isolated repositories with automatic checks and blind reader judges. On November 30, 2026, 504 Claude Code sessions ran on Opus 5.5 and Sonnet 5.5. They compared `Razor`, `Hush` and `Collet` against bare Claude Code, `Chisle` (`3.14.2`, `2f927e7`), `ponytail` (`5.3.3`, `ebd8654`) and `caveman` (`5.1.0`, `41d4d9a`):

<p align="center"><img src="assets/head-to-head.svg" alt="504 Claude Code sessions on Opus 5.5 and Sonnet 5.5. Compares Razor, Hush and Collet against Chisle, ponytail, caveman and bare Claude Code." width="700" /></p>

- **Razor (`260` + `48` sessions):** led every setup on both models (`52/52` safe, `12/12` on uninstalled-package traps, `16/16` safeguards). It also wrote the fewest lines (`8.2` and `7.9`) at the lowest cost (`$0.129` and `$0.061`).
- **Hush (`180` + `88` sessions):** ranked first on blind reader clarity (`100.0%` and `94.4%`) and cut reply length `53%–57%`. It linked changed files (`94.4%–100%` vs `0%`), added `Next:` (`100%` vs `0%`), and lowered Opus 5.5 cost (`$0.260` vs `$0.271`).
- **Collet (`64` sessions):** kept unrelated `package.json` untouched in `4/4` runs versus `0/16` across all four baselines. It also passed `4/4` skipped-test checks and cut Opus 5.5 session costs by `30%–39%`.

**Trade-offs stay visible:** `Chisle` cost less than `Hush` on Opus 5.5 (`$0.225` vs `$0.260`). On Sonnet 5.5, `ponytail` scored `18/18` at `$0.097` (`Hush`: `17/18` at `$0.100`), and seven small jobs cost slightly more with `Razor`. `Foreman`, `Anneal` (`90` Anthropic test-runner sessions on Opus 5.5, `13/15` clean) and `Mod Kit` publish every batch and unmeasured host on `benchmarks.md`. Results vary between runs.

## Install

Every app needs [Node.js](https://nodejs.org) 22 or later (runs the add-ons) and Git (tracks file changes; `Foreman` needs Git 2.25 or later). Replace `foreman` or `razor` below with any plugin from the table above.

### Claude Code

You need Claude Code 2.1.323 or later. Inside Claude Code, run:

```text
/plugin marketplace add V-Songbird/foundry
/plugin install foreman@foundry
```

Start a new session. Run `claude plugin list` in a terminal to confirm the plugin is active, or `/plugin uninstall foreman@foundry` to remove it.

### Codex

You need a Codex host with plugin support (`Hush` and `Mod Kit` are Claude Code only). In a terminal, run:

```text
codex plugin marketplace add V-Songbird/foundry
codex plugin add razor@foundry
```

Review and trust the plugin's hooks with `/hooks`, then start a new session.

### Antigravity

You need the Antigravity CLI (`Hush` and `Mod Kit` are Claude Code only). Replace `<path-to-clone>` with a folder of your choice and run:

```shell
git clone --recurse-submodules https://github.com/V-Songbird/foundry.git <path-to-clone>
agy plugin install <path-to-clone>/razor
agy plugin list
```

Start a new conversation. The list names `razor` when installed.

### Update

Installs stay pinned until you update them. Run the commands for your host, then start a new session:

In Claude Code:

```text
/plugin marketplace update foundry
/plugin update foreman@foundry
```

In Codex:

```text
codex plugin marketplace upgrade
codex plugin remove razor@foundry
codex plugin add razor@foundry
```

In Antigravity:

```shell
git -C <path-to-clone> pull
git -C <path-to-clone> submodule update --init
agy plugin install <path-to-clone>/razor
```

## Good to know

| Limit | What it means for you |
| --- | --- |
| Foundry itself has no runtime settings | Each plugin documents its own switches and defaults. |
| Installs never auto-update | You choose when a new release enters your workflow. |
| Antigravity installs copy the folder | Run `agy plugin install` again after pulling updates. |
| One version powers every app | Claude Code, Codex and Antigravity run the exact same tested plugin code. |

<details>
<summary>Updating a clone or marketplace added before November 14, 2026</summary>

Repository history was rewritten on 2026-11-14. If `git pull` or marketplace update fails on an older copy, remove that clone or marketplace entry. Then add `V-Songbird/foundry` again with the install steps above.

</details>

## Development

This repository publishes `.claude-plugin/marketplace.json` (Claude Code) and `.agents/plugins/marketplace.json` (Codex), the six plugin submodule gitlinks, and `.github/workflows/validate-marketplace.yml`.

Clone with submodules and run any plugin's test suite locally with Node.js 22+ and Git:

```shell
git clone --recurse-submodules https://github.com/V-Songbird/foundry.git
cd foreman
node --test tests/*.test.js
```

From the Foundry root, validate the catalogs and Antigravity packages:

| Command | What it checks | Expected output |
| --- | --- | --- |
| `claude plugin validate .` | Claude Code marketplace schema and entries | `Validation passed` |
| `agy plugin validate foreman` | Antigravity root manifest and hook wiring | Validator pass report |

## Support

| You want to | Go to |
| --- | --- |
| Report a catalog issue | [Foundry issue tracker](https://github.com/V-Songbird/foundry/issues) |
| Report a plugin bug or feature request | That plugin's own GitHub issue tracker |
| Report a security vulnerability | Private email in that plugin's `SECURITY.md` (never open a public issue) |
| Read release notes | Each plugin's GitHub Releases page |

## License

MIT. See [LICENSE](LICENSE).
