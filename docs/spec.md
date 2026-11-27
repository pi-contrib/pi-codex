# pi-codex UX & Architecture Specification

## 1. Purpose & Non-Goals

`@pi-contrib/pi-codex` integrates OpenAI's official Codex CLI (`codex`) into Pi as an **on-demand co-agent** over the built-in JSON-RPC v2 stdio protocol (`codex app-server --stdio`).

### Guardrails & Non-Goals
- **Not a `/model` provider:** This package is an explicit co-agent delegation extension. Codex retains its own agent loop, sandbox, and tools over `codex app-server`.
- **Zero private CLI coupling:** Never installs `codex`, asks for API keys, reads private CLI credential files, persists a model catalog to disk, or writes persistent `execpolicy` / network policy rules into `~/.codex`.
- **Safe permissions & sandboxing:** Never exposes `danger-full-access`. Pins `approvalsReviewer: "user"` + `approvalPolicy: "on-request"` in Ask mode so Pi always prompts the user instead of silently delegating to an auto-reviewer. Unattended modes (`print`, `json`) and Read-only delegations enforce `{ type: "readOnly", networkAccess: false }` and auto-decline approval requests.
- **Sanitized diagnostics:** All upstream error excerpts, commands, and reasoning headlines redact bearer/OpenAI/OAuth token shapes (`sk-...`, `Bearer ...`, `oauth...token`) before reaching the TUI, LLM context, or stdout.
- **Quiet chrome:** Never adds persistent lines to Pi's startup header or status footer.

---

## 2. Conversation & Context Model

### Manual `/codex` Runs
- Completed `/codex` runs inject **one** `CustomMessage` (`customType: "codex-delegation"`) via `pi.sendMessage(..., { triggerTurn: false })`.
- **Why:** Follow-up prompts in Pi immediately see both the delegated task and Codex's answer in session context without burning an extra Pi LLM turn.
- **Commentary vs final answer:** GPT-5.x / Codex models emit intermediate `agentMessage` items with `phase: "commentary"` between tool calls, followed by `phase: "final_answer"` (or `phase: null` on legacy models). Intermediate `commentary` messages stream live in the preview and are recorded in the `Ctrl+O` step log, while the final card body and Pi LLM context use only `phase: "final_answer"` (falling back to the last `agentMessage` when `phase` is absent).
- **Context safety:** The LLM-facing `content` wraps task, metadata (`model`, `effort`, `status`, optional `readOnly="true"`), and response in `<codex_delegation>` tags and truncates using Pi's `truncateHead()` (`DEFAULT_MAX_BYTES` = 50 KB, `DEFAULT_MAX_LINES` = 2,000). The TUI renderer reads the full display response (bounded at `MAX_OUTPUT_CHARS` = 200,000) from `message.details`.
- **Cancelled runs:** Pressing `Esc` during `/codex` interrupts the turn and shows an info notification (`Codex delegation cancelled.`) without polluting Pi's LLM context. Failed runs notify without injecting broken context.

### LLM-Callable `codex` Tool
- Registered with `executionMode: "sequential"` so concurrent tool calls cannot race on the shared app-server process.
- **Parameters:**
  - `task?: string` — Task instructions to send to Codex (required unless `review` is provided).
  - `review?: { target: "uncommittedChanges" | "baseBranch" | "commit" | "custom", branch?: string, sha?: string, title?: string, instructions?: string }` — Invoke Codex's native `review/start` code-review harness on an isolated ephemeral read-only thread.
  - `model?: string` — Optional single-turn model ID override (does not mutate the user's sticky `/codex` model).
  - `effort?: string` — Optional single-turn reasoning effort override (e.g. `low`, `medium`, `high`, `xhigh`; does not mutate the user's sticky `/codex` effort).
  - `readOnly?: boolean` — Enforce read-only offline sandbox (`{ type: "readOnly", networkAccess: false }`) and auto-decline approval prompts for this call.
  - `newSession?: boolean` — Reset the warm Codex thread before running this task.
- **System prompt guidance (`promptSnippet` & `promptGuidelines`):**
  - `promptSnippet`: `"Delegate a task or native code review to the Codex CLI agent (codex) when explicitly requested by the user"`
  - `promptGuidelines`: Instruct Pi's active model to call `codex` **only** when the user explicitly asks to consult, ask, review with, or delegate to Codex—never proactively on normal coding turns, and to pass `review` when requesting a code review.

---

## 3. App-Server Session Lifecycle (Warm Ephemeral Thread per Pi Session)

Instead of cold-starting and killing `codex app-server` on every invocation, the extension maintains **at most one lazy, session-scoped `CodexAppServerSession`** in memory:

1. **Lazy initialization:** Nothing spawns when the extension loads. On the first delegation (or when opening the model/effort picker), spawn `codex app-server --stdio` in `ctx.cwd`, perform:
   - `initialize` (`{ clientInfo: { name: "pi-codex", version: "0.1.0" }, capabilities: { experimentalApi: false, requestAttestation: false } }`)
   - `initialized` notification
   - `model/list` (paginated via `nextCursor`, `includeHidden: false`) to cache live models, `defaultReasoningEffort`, and `supportedReasoningEfforts`
   - `thread/start` with `{ cwd, ephemeral: true, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" }` (saving the resolved baseline `workspaceWrite` `SandboxPolicy` returned in `ThreadStartResponse.sandbox` so user `config.toml` `writableRoots`/`networkAccess` are preserved in Ask mode).
2. **Ephemeral threads:** `ephemeral: true` keeps Pi as the single source of truth for conversation history and avoids cluttering `codex resume`.
3. **Sticky preferences vs per-turn overrides:** User-selected `model`, `effort`, and `readOnlyMode` live on the extension closure—persisting across **Reset session** and `/tree` (`session_tree`) rewinds within the same Pi session, and clearing only on non-startup `session_start` or `session_shutdown`. When switching models, if the new model does not support the current effort, fall back to its `defaultReasoningEffort`. Per-call `codex` tool `model`/`effort`/`readOnly` arguments override only that single `turn/start` call.
4. **Async turn lifecycle & graceful cancellation:** `turn/start` returns `{ turn }` immediately; the client tracks `turn.id` until `turn/completed` (`completed` | `interrupted` | `failed`) while running a pausable 5-minute turn deadline. Aborting a turn sends `turn/interrupt` (`{ threadId, turnId }`). If `turn/completed` (`interrupted`) arrives within a 2s grace window, the warm process and thread stay reusable; otherwise tear down and reap the child process tree (`SIGTERM` → 1s → `SIGKILL`).
5. **Automatic reset & cleanup boundaries:**
   - `session_start` (`reason` in `"new" | "resume" | "fork" | "reload"`): clear sticky preferences and close any existing app-server session.
   - `session_tree` (when `newLeafId !== oldLeafId`): close any existing app-server thread/process while preserving sticky preferences.
   - `session_shutdown`: clear sticky preferences and close/reap the child process tree.

---

## 4. `/codex` Command Ergonomics

Single slash command: `/codex` (matches the `codex` CLI binary name; no CLI `--flags` competing with natural-language prose).

### Direct Invocation
```text
/codex <task>
```
- Sends `<task>` verbatim to Codex using the active sticky model, reasoning effort, and permission mode (`Ask` vs `Read-only`).

### Bare `/codex` Menu (TUI Mode)
Running `/codex` with no arguments opens `ctx.ui.select` titled with live session state (e.g., `Codex · gpt-5.4 (high) · active session · read-only` or `Codex · idle`):
1. **Delegate task...** — Opens `ctx.ui.editor` and runs if non-empty.
2. **Run code review...** — Picks a native `review/start` target (`Uncommitted changes`, `Against a base branch...`, `Recent commit...`, or `Custom review instructions...`) and runs on an isolated ephemeral `read-only` thread inside the warm `app-server` process (preserving any active coding thread).
3. **Switch model...** — Connects lazily if needed, displays live non-hidden models from `model/list` (`current` marked), and updates sticky model (adjusting effort to the model's default if incompatible).
4. **Switch reasoning effort...** — Connects lazily if needed, displays `supportedReasoningEfforts` for the active model (`current` marked), and updates sticky effort.
5. **Permissions: Ask / Read-only** — Toggles session permission mode between interactive prompts (`Ask`) and offline read-only sandbox + auto-decline (`Read-only`).
6. **Reset session** — Closes the active app-server process/thread (shown when a session is active) while preserving sticky preferences.

*(In non-TUI modes, bare `/codex` notifies `Usage: /codex <task>`. `service_tier` is inherited from `~/.codex/config.toml`.)*

---

## 5. Live Execution, Steering & Telemetry UX

### Manual `/codex` in TUI Mode (`ctx.ui.custom`)
While `/codex` runs, replace the editor slot temporarily using `ctx.ui.custom()` (`CodexLivePanel`):
- **Locks the prompt editor** and handles cancellation via `Esc` (`keybindings.matches(data, "tui.select.cancel")`).
- **Mid-turn live steering (`turn/steer`):** During steerable regular turns (hidden on non-steerable `review/start` turns), pressing `Enter` opens a single-line `ctx.ui.input("Steer Codex:")` dialog wired to an `AbortSignal` that auto-closes if the turn finishes while open. Submitting sends `turn/steer` with `expectedTurnId`, logs `↳ Steered: …` in steps, and includes steering notes in `<codex_delegation>`.
- **Dialog-stack friendly:** When Codex requests approval or the user opens steering input, Pi's dialog stack pushes `ctx.ui.select()` / `ctx.ui.input()` over the live panel and pops back once answered.
- **Visual layout (width-clamped via `truncateToWidth`):**
  - Top & bottom `DynamicBorder`
  - **Status line:** `<spinner> Codex · <model (effort)> · <phase> · <elapsed>` (model badge uses `theme.fg("text", ...)`)
  - **Live plan checklist (`turn/plan/updated`):** Renders active plan steps (`✓` completed, `▸` in progress, `○` pending) above recent activity when present.
  - **Reasoning summaries:** Live `item/reasoning/summaryTextDelta` surfaces a sanitized 1-line headline (`Thinking: <headline>`) while active and `○ Thought for Xs — <headline>` when completed (falling back to `○ Thought for Xs` when empty).
  - **Recent activity (up to 4 lines):** Completed thoughts, commentary notes, steering notes, command executions, file changes, MCP calls, and web searches.
  - **Live response tail (up to 6 lines):** Streaming tail of the active `agentMessage` (`commentary` or `final_answer`).
  - **Footer hint:** `enter to steer · esc to cancel` (or `esc to cancel` during non-steerable reviews).

### `codex` Tool Streaming (`isPartial: true`)
- Honors the `signal` parameter passed to `execute(toolCallId, params, signal, onUpdate, ctx)`.
- Live elapsed timer ticks every second via `getToolTimerText` and settles to `Took Xs` on completion.
- Displays current phase + model/effort badge, last 4 completed activities, and a compact streaming tail inside Pi's standard pending tool box.

---

## 6. Permission Approvals & Non-Approval Server Requests

When Codex sends a server-initiated JSON-RPC request:

1. **Supported approval methods:**
   - `item/commandExecution/requestApproval`
   - `item/fileChange/requestApproval` (enriched from in-flight `fileChange` items cached by `itemId` on `item/started` / `item/fileChange/patchUpdated` to show shortened file paths and `+/-` diff line counts)
   - `item/permissions/requestApproval` (network / filesystem extra permission requests)
2. **Auto-decline gates:** Immediately decline without prompting if `readOnly === true`, `!ctx.hasUI` (`print` or `json` mode), or `signal?.aborted`.
3. **Paused turn deadline:** Pause the 5-minute `TURN_TIMEOUT_MS` deadline while any approval prompt is open, and resume once answered.
4. **Ephemeral approval choices (`blockedKind: "permission"`):**
   - `Allow once` (`"accept"` / `scope: "turn"`)
   - `Allow for session` (`"acceptForSession"` / `scope: "session"`)
   - `Decline` (`"decline"` / empty granted permissions)
   - `Cancel turn` (`"cancel"` / triggers turn abort)
   - Never offers `acceptWithExecpolicyAmendment` or `applyNetworkPolicyAmendment` so `~/.codex` rules on disk are never mutated.
   - Pressing `Esc` on the approval dialog maps to `Decline` (allowing Codex to adapt without aborting the turn), unless the turn signal itself is aborted.
5. **Non-approval server requests:**
   - `mcpServer/elicitation/request` → `{ action: "decline", content: null, _meta: null }`
   - `item/tool/requestUserInput` → `{ answers: {} }`
   - Unknown server requests → JSON-RPC error `-32601` (`Method not found`) so Codex never deadlocks waiting on an unanswered request.

---

## 7. Final Transcript Card Design

Both entry points use **one outer box**—never nested `Box`-in-`Box` containers:

### `/codex` Message Card (`registerMessageRenderer`)
Rendered inside a single `Box(outputPad, 1, customMessageBg)`:
- **Header:** `<icon> Codex · <model (effort)> · <+added -removed?> · <Xk tok?> · <duration>` (+ `[read-only]` if set, + human status when not `completed`)
- **Task line:** `▸ <task>` (1-line truncated when collapsed; full prompt when expanded)
- **Activity, plan & diff details:** Collapsed `● <N> steps (<keyHint("app.tools.expand", "to view steps")>)`; expanded (`Ctrl+O`) lists the final plan checklist (if any), all chronological steps, and a bounded 80-line unified diff preview from `turn/diff/updated`.
- **Response body:** Full themed `Markdown` (`getMarkdownTheme()`) in both collapsed and expanded states.

### `codex` Tool Card (`renderCall` + `renderResult`, default shell)
Rendered inside Pi's standard `ToolExecutionComponent` box (`padding 0, 0` on child components):
- **`renderCall`:** `codex` (`toolTitle` bold) + optional model/effort badge (`text`) + `[review: <target>]` / `[read-only]` / `[new session]` tags (`muted`) + compact task preview (`dim`; full multiline when `expanded`).
- **`renderResult` (final):** Status summary line (including `+added -removed` diff stats and `Xk tok` token usage when available) + collapsed 15-visual-line `MarkdownPreviewComponent` (`… (N more lines, ctrl+o to expand)`); expanded (`Ctrl+O`) shows plan checklist, all chronological steps, bounded 80-line unified diff preview, and complete themed `Markdown`.

---

## 8. Modes, Diagnostics & Test Plan

### Mode Behavior Matrix
| Mode | `hasUI` | Live Progress | Permissions | Final Output |
| --- | --- | --- | --- | --- |
| `tui` | `true` | `ctx.ui.custom()` streaming panel (command) / partial tool card (tool) | Interactive `select` (`blockedKind: "permission"`) unless `readOnly` | `CustomMessage` card / Tool card |
| `rpc` | `true` | Tool `onUpdate` events (skips TUI-only `custom()`) | RPC `select` unless `readOnly` | `CustomMessage` / Tool result |
| `print` | `false` | None | Auto-declined + `readOnly` offline sandbox | Clean formatted header + response to stdout (command) / Tool result |
| `json` | `false` | Tool `onUpdate` events | Auto-declined + `readOnly` offline sandbox | `CustomMessage` event / Tool result |

### Actionable Error Copy
- **Missing binary (`ENOENT`):** `Codex CLI (codex) was not found on PATH. Install it via 'npm install -g @openai/codex' and run 'codex login'.`
- **Auth required (`unauthorized` / unauthenticated):** `Codex sign-in required. Run 'codex login' in your terminal (or set OPENAI_API_KEY), then retry.`

### Verification Plan
Credential-free unit & integration tests using a mock Node stdio `codex app-server` script covering:
- `initialize` / `initialized` / paginated `model/list` / `ephemeral: true` `thread/start`
- Warm thread reuse, sticky model/effort across `Reset session` & `session_tree`, and single-turn tool overrides
- `commentary` vs `final_answer` separation and live reasoning summary headlines
- `turn/interrupt` graceful cancellation keeping warm sessions alive
- `commandExecution`, `fileChange` (with cached diff/path enrichment), and `permissions` approvals + paused turn deadline + `Esc` decline semantics
- Non-approval server requests (`mcpServer/elicitation/request`, `item/tool/requestUserInput`) failing closed without deadlock
- Context truncation, TUI live panel, message card, tool card, and `npm pack --dry-run` manifest verification.
