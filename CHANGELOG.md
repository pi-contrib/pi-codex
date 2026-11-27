# Changelog

## [0.1.0]

- Add `/codex` slash command and sequential `codex` delegation tool backed by the built-in Codex app-server (`codex app-server --stdio`).
- Add native Codex code review (`review/start`) in both the `/codex` menu (uncommitted changes, base branch, recent commit, custom instructions) and the `codex` tool, running on an isolated ephemeral read-only thread within the warm app-server process.
- Add mid-turn live steering (`Enter` → `turn/steer`) inside the `/codex` live streaming panel without interrupting active turns.
- Surface live plan checklists (`turn/plan/updated`), aggregated unified diff stats and bounded `Ctrl+O` diff previews (`turn/diff/updated`), and per-turn token usage (`thread/tokenUsage/updated`).
- Maintain a lazy warm ephemeral Codex thread per Pi session with a `/codex` interactive menu for model switching, reasoning effort switching, read-only permissions toggle, and session reset, plus automatic reset on session/branch changes and shutdown.
- Inject `/codex` results into Pi's conversation context silently (`CustomMessage`, truncated safely at 50 KB) with a unified single-box Markdown card and `Ctrl+O` step expansion, separating intermediate commentary from final answers.
- Add a cancellable (`Esc`) live streaming panel for `/codex` with reasoning summary headlines, rich ephemeral approval prompts with paused turn deadlines, and live progress/timers for tool calls.
