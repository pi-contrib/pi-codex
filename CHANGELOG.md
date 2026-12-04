# Changelog

## [0.8.0](https://github.com/pi-contrib/pi-codex/compare/v0.7.0...v0.8.0) (2026-12-04)


### Features

* adopt persistent agent settings ([f10971a](https://github.com/pi-contrib/pi-codex/commit/f10971a12cd1f831f1f0213fa138568ebc77ead0))

## [0.7.0](https://github.com/pi-contrib/pi-codex/compare/v0.6.0...v0.7.0) (2026-12-03)


### Features

* save Codex /plan output into .agents/plans/ ([#9](https://github.com/pi-contrib/pi-codex/issues/9)) ([77b6b7c](https://github.com/pi-contrib/pi-codex/commit/77b6b7cf24c0affe5593c8dc042710e955d5b74e))

## [0.6.0](https://github.com/pi-contrib/pi-codex/compare/v0.5.0...v0.6.0) (2026-12-03)


### Features

* add /codex Commands... with /review, one-shot /plan, /compact, and  dispatch ([0d13a3d](https://github.com/pi-contrib/pi-codex/commit/0d13a3d1a0e6d288bb4ff4f42307522d116398a4))

## [0.5.0](https://github.com/pi-contrib/pi-codex/compare/v0.4.0...v0.5.0) (2026-12-03)


### Features

* migrate to @pi-contrib/pi-agent and pi-tui 0.2.1 ([#6](https://github.com/pi-contrib/pi-codex/issues/6)) ([e05458a](https://github.com/pi-contrib/pi-codex/commit/e05458a26d4862836bda3d803fe08d6a8644031e))

## [0.4.0](https://github.com/pi-contrib/pi-codex/compare/v0.3.0...v0.4.0) (2026-11-28)


### Features

* answer Codex request_user_input questions from the shared question panel ([#4](https://github.com/pi-contrib/pi-codex/issues/4)) ([143f94d](https://github.com/pi-contrib/pi-codex/commit/143f94d997f2ee4ca3dec431b9ed57b237cee9e5))

## [0.3.0](https://github.com/pi-contrib/pi-codex/compare/v0.2.0...v0.3.0) (2026-11-28)


### Features

* share Pi conversation context and add /codex settings screen ([44f523c](https://github.com/pi-contrib/pi-codex/commit/44f523c0a1da150d069800d872ae5a8549174a4e))

## [0.2.0](https://github.com/pi-contrib/pi-codex/compare/v0.1.0...v0.2.0) (2026-11-28)


### Features

* add Codex app-server delegation extension ([42474e7](https://github.com/pi-contrib/pi-codex/commit/42474e7cd30cdd16294857b1729c2043ab0519eb))
* add Codex app-server delegation extension ([7ab2a08](https://github.com/pi-contrib/pi-codex/commit/7ab2a0882923aa548ce46ec6abb0037f5d03cf57))


### Bug Fixes

* polish webSearch labels and use Nerd Font comment glyph ([3f2b7ab](https://github.com/pi-contrib/pi-codex/commit/3f2b7ab4dbdee852e62dc76e7581e3138926be4c))
* **test:** remove docs/spec.md reference from package files and tests ([c0afbc1](https://github.com/pi-contrib/pi-codex/commit/c0afbc1fcbdbcc87df56444fb1ef1bdc4410d947))

## [0.1.0]

- Add `/codex` slash command and sequential `codex` delegation tool backed by the built-in Codex app-server (`codex app-server --stdio`).
- Add native Codex code review (`review/start`) in both the `/codex` menu (uncommitted changes, base branch, recent commit, custom instructions) and the `codex` tool, running on an isolated ephemeral read-only thread within the warm app-server process.
- Add mid-turn live steering (`Enter` → `turn/steer`) inside the `/codex` live streaming panel without interrupting active turns.
- Surface live plan checklists (`turn/plan/updated`), aggregated unified diff stats and bounded `Ctrl+O` diff previews (`turn/diff/updated`), and per-turn token usage (`thread/tokenUsage/updated`).
- Maintain a lazy warm ephemeral Codex thread per Pi session with a `/codex` interactive menu for model switching, reasoning effort switching, read-only permissions toggle, and session reset, plus automatic reset on session/branch changes and shutdown.
- Inject `/codex` results into Pi's conversation context silently (`CustomMessage`, truncated safely at 50 KB) with a unified single-box Markdown card and `Ctrl+O` step expansion, separating intermediate commentary from final answers.
- Add a cancellable (`Esc`) live streaming panel for `/codex` with reasoning summary headlines, rich ephemeral approval prompts with paused turn deadlines, and live progress/timers for tool calls.
