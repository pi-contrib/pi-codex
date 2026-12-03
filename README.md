# Pi Codex

> Delegate tasks and run native code reviews from [Pi](https://pi.dev) to OpenAI's [Codex CLI](https://github.com/openai/codex) (`codex`) over `app-server` — live streaming, interactive approvals, mid-turn steering, and shared conversation context.

[![CI](https://github.com/pi-contrib/pi-codex/actions/workflows/ci.yml/badge.svg)](https://github.com/pi-contrib/pi-codex/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/pi-contrib/pi-codex)](https://github.com/pi-contrib/pi-codex/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## How it works

Pi Codex connects Pi to your signed-in `codex` CLI over the built-in JSON-RPC v2 stdio protocol (`codex app-server --stdio`):

- **`/codex <task>`** — Runs Codex directly from Pi inside a cancellable (`Esc`) and steerable (`Enter` → `turn/steer`) live streaming panel showing phase, model & reasoning effort, elapsed time, live plan checklist, reasoning summaries, recent tool steps, and a live response tail. Completed results are saved silently as a Pi `CustomMessage` (`triggerTurn: false`) with diff stats (`+added -removed`), token usage, and `Ctrl+O` expansion for full steps and unified diffs.
- **`/codex` menu & `Commands...`** — Running `/codex` with no arguments opens a compact action menu (`Delegate task...`, `Commands...`, `Settings...`, and `Reset session`) whose title shows the current configuration. **`Commands...`** opens a searchable picker covering native `/review` (`review/start` in an isolated read-only thread), one-shot `/plan` (`collaborationMode`, automatically saved to `.agents/plans/` and auto-excluded in `.git/info/exclude` so other agents can read it), `/compact` (`thread/compact/start`), and discovered `$<skill>` skills (`skills/list`), all of which also autocomplete and dispatch inline (`/codex /review`, `/codex /plan ...`, `/codex /compact`, `/codex $<skill> ...`). **Settings** opens a `@pi-contrib/pi-tui` form where you can choose the live **Model** (`model/list`), **Reasoning effort** (`default`, `low` … `xhigh`), **Permissions** (`Ask` / `Read-only`), and **Share Pi conversation** (`On` / `Off`) together (`Tab`/`Shift+Tab` to move, `Ctrl+Enter`/`Ctrl+S` to save, `Esc` to discard) and return to the action menu to delegate in one go.
- **`codex` tool** — Lets Pi's active model delegate tasks or native code reviews to Codex sequentially when you explicitly ask it to (e.g., *"Ask Codex to review my branch against `main`"*), with optional single-turn `model`, `effort`, `readOnly`, `review`, `context`, and `newSession` parameters and `Ctrl+O` expanding the plan, steps, bounded diff preview, and full Markdown output.
- **Warm ephemeral thread** — Reuses a lazy, session-scoped `codex app-server` thread (`ephemeral: true`, keeping `codex resume` uncluttered) across follow-up turns in the same Pi session, and resets automatically on `/new`, `/fork`, `/resume`, `/reload`, `/tree` branch switches, or exit.

> **Scope note:** Pi Codex is an explicit co-agent delegation extension, not a native `/model` provider. Codex retains its own agent loop, sandbox, and tools over `codex app-server`.

## Requirements

- Pi 1.6.1 or newer; Node.js 22+
- The official [Codex CLI (`codex`)](https://github.com/openai/codex) on `PATH`, signed in outside Pi:

```sh
codex --version
codex login
```

The extension never installs `codex`, asks for an API key, reads private CLI credential files, or writes persistent policy rules into `~/.codex`.

## Installation

Install the latest code from GitHub without a registry login:

```sh
pi install git:github.com/pi-contrib/pi-codex
```

Or, after configuring npm authentication for `npm.pkg.github.com` and the `@pi-contrib` scope, install the latest release from GitHub Packages:

```sh
pi install npm:@pi-contrib/pi-codex
```

For a reproducible install, append a release tag (for GitHub) or a version (for npm). Restart Pi or run `/reload`.

## Usage

```text
/codex Review the current project and report the three most important issues.
/codex
```

- When Codex requests approval to run a command, apply a file patch, or escalate permissions, Pi pauses the 5-minute turn deadline and shows the action details (command / shortened file paths / diff summary) with ephemeral choices (`Allow once`, `Allow for session`, `Decline`, `Cancel turn`). Pressing `Esc` declines that action so Codex can adapt without aborting the turn.
- When Codex asks structured questions (the experimental `request_user_input` tool), Pi asks them one at a time in the shared [pi-contrib question panel](https://github.com/pi-contrib/pi-tui), docked at the bottom: `↑↓` or `1`–`9` + `Enter` to pick, `←` to revisit the previous question with your pick restored, *Type something.* for your own answer (offered when Codex allows free-form answers), *Skip* to let Codex decide, and *Finish questions* to stop and let Codex use its recommendations for the rest. Recommended options are marked and preselected. The turn waits (the 5-minute deadline is paused) and Codex continues with your answers. UIs without custom components (e.g. RPC) get plain dialogs with the same choices. Questions also appear in Read-only mode, since they are not permissions. The extension starts `codex app-server` with `-c features.default_mode_request_user_input=true` (Codex otherwise only offers the question tool in Plan mode) and tells Codex to prefer the tool over writing questions as text. Without a UI, Codex is told nobody is available to answer; `Esc` tells it you dismissed the question.
- Set **Permissions** to `Read-only` in `/codex` → `Settings...` (or pass `readOnly: true` in the `codex` tool) to enforce an offline read-only sandbox and auto-decline approval prompts during unattended reviews.
- **Sharing Pi context** — By default Codex receives only your task (plus whatever it reads from the repo itself). Turn on **Share Pi conversation** in `/codex` → `Settings...`, or pass `context: true` to the `codex` tool, to prepend a `<pi_conversation>` transcript of the current Pi branch: user and assistant messages, tool calls, trimmed tool and `!` shell output, and compaction summaries. Newest messages win within a ~24k-character budget, secrets are redacted, thinking and earlier Codex delegations are left out, and a warm thread only receives messages it hasn't seen yet. Reviews never include it. Without the setting, just reference files by path — Codex reads them itself.
- In non-interactive modes (`print`, `json`), approval requests are always declined under an offline read-only sandbox and Codex is told nobody is available to answer its questions. The extension never exposes `danger-full-access`.

## Development

Use Node.js 22 locally or enter the Nix dev shell with `nix develop`:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
npm pack --dry-run
nix flake check
pi -e ./src/index.ts
```

Run `npm run format` to apply Biome formatting, import sorting, and safe lint fixes. Automated tests use a mock stdio `codex app-server` and never require a signed-in `codex`.

Optional real smoke test in a disposable workspace with a signed-in `codex`:

```text
/codex Reply with exactly: Codex app-server smoke test passed.
```

Release Please opens release PRs from conventional commits on `main`. Merging one updates the manifest and changelog, tags `vX.Y.Z`, creates a GitHub Release, and publishes `@pi-contrib/pi-codex` to GitHub Packages after CI passes. Configure Actions to create pull requests and allow `GITHUB_TOKEN` package publication in the organization.

## License

MIT.
