import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type AgentToolUpdateCallback,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  formatSize,
  getMarkdownTheme,
  type KeybindingsManager,
  type Theme,
  truncateHead,
  truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Markdown,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  type SettingItem,
  SettingsList,
  type SettingsListTheme,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import {
  askQuestions,
  type Question,
  splitRecommended,
} from "@pi-contrib/pi-tui";
import { type Static, Type } from "typebox";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  CodexAppServerError,
  CodexAppServerSession,
  type CodexAppServerSessionOptions,
  type CodexQuestion,
  type DelegationActivity,
  type DelegationResult,
  formatApprovalDetails,
  formatReviewTargetLabel,
  formatTurnStatus,
  type PlanStep,
  type ReviewTarget,
  redactSecrets,
  type TokenUsageSummary,
  type TurnDiffSummary,
} from "./app-server-client.ts";

const execFileAsync = promisify(execFile);

export const CUSTOM_MESSAGE_TYPE = "codex-delegation";
const TOOL_PREVIEW_LINES = 15;
const LIVE_PREVIEW_LINES = 6;
const LIVE_ACTIVITY_LINES = 4;
const LIVE_PLAN_LINES = 5;
const EXPANDED_DIFF_MAX_LINES = 80;

const reviewTargetSchema = Type.Object({
  target: Type.Union([
    Type.Literal("uncommittedChanges"),
    Type.Literal("baseBranch"),
    Type.Literal("commit"),
    Type.Literal("custom"),
  ]),
  branch: Type.Optional(
    Type.String({
      description: "Base branch name when target is 'baseBranch'.",
    }),
  ),
  sha: Type.Optional(
    Type.String({
      description: "Commit SHA when target is 'commit'.",
    }),
  ),
  title: Type.Optional(
    Type.String({
      description: "Optional commit subject/label when target is 'commit'.",
    }),
  ),
  instructions: Type.Optional(
    Type.String({
      description: "Custom review instructions when target is 'custom'.",
    }),
  ),
});

const codexParameters = Type.Object({
  task: Type.Optional(
    Type.String({
      description:
        "The task to delegate to the Codex CLI agent (codex). Required unless 'review' is specified.",
    }),
  ),
  review: Type.Optional(reviewTargetSchema),
  model: Type.Optional(
    Type.String({
      description:
        "Optional single-turn Codex model ID override (does not change the session's sticky model).",
    }),
  ),
  effort: Type.Optional(
    Type.String({
      description:
        "Optional single-turn reasoning effort override (e.g. low, medium, high, xhigh).",
    }),
  ),
  readOnly: Type.Optional(
    Type.Boolean({
      description:
        "Enforce an offline read-only sandbox and auto-decline approval prompts for this call. Recommended for read-only reviews.",
    }),
  ),
  newSession: Type.Optional(
    Type.Boolean({
      description: "Reset the warm Codex thread before running this task.",
    }),
  ),
  context: Type.Optional(
    Type.Boolean({
      description:
        "Share the recent Pi conversation with Codex as background (bounded and redacted). Defaults to the sticky /codex context setting.",
    }),
  ),
});

type DelegationContext = Pick<
  ExtensionToolContext | ExtensionCommandContext,
  "cwd" | "ui" | "hasUI" | "signal" | "mode"
>;

export type CodexToolPartialDetails = {
  partial: true;
  phase: DelegationActivity["phase"];
  statusText: string;
  model?: string;
  effort?: string;
  activities: string[];
  plan?: PlanStep[];
  preview?: string;
  readOnly?: boolean;
};

export type CodexDelegationDetails = {
  partial?: false;
  delegated: true;
  task: string;
  model?: string;
  effort?: string;
  status?: string;
  activities: string[];
  plan?: PlanStep[];
  diff?: TurnDiffSummary;
  tokenUsage?: TokenUsageSummary;
  steeredNotes?: string[];
  contextMessages?: number;
  contextOmitted?: number;
  responseText: string;
  durationMs?: number;
  readOnly?: boolean;
};

type CodexToolDetails = CodexToolPartialDetails | CodexDelegationDetails;

type ToolTimerState = {
  startedAt?: number;
  endedAt?: number;
  interval?: NodeJS.Timeout;
};

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

export function formatModelBadge(
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (!model) return effort ? `(${effort})` : undefined;
  return effort ? `${model} (${effort})` : model;
}

export function formatTokenCount(
  tokenUsage: TokenUsageSummary | undefined,
): string | undefined {
  const total = tokenUsage?.totalTokens;
  if (typeof total !== "number" || total <= 0) return undefined;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`;
  return `${total} tok`;
}

export function formatDiffBadge(
  diff: TurnDiffSummary | undefined,
): string | undefined {
  if (!diff || (diff.added === 0 && diff.removed === 0)) return undefined;
  return `+${diff.added} -${diff.removed}`;
}

export function formatPlanStepLine(step: PlanStep): string {
  const glyph =
    step.status === "completed"
      ? "✓"
      : step.status === "inProgress"
        ? "▸"
        : "○";
  return `${glyph} ${step.step}`;
}

export function formatBoundedDiffMarkdown(
  diffText: string,
  maxLines = EXPANDED_DIFF_MAX_LINES,
): string {
  const lines = diffText.replace(/\r/g, "").split("\n");
  if (lines.length <= maxLines) {
    return `\`\`\`diff\n${lines.join("\n")}\n\`\`\``;
  }
  const hidden = lines.length - maxLines;
  return `\`\`\`diff\n${lines.slice(0, maxLines).join("\n")}\n\`\`\`\n_… ${hidden} more diff lines_`;
}

function formatCompactLine(text: string, maxLength = 100): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

/** Build a safe, size-bounded string for Pi's LLM context. */
export function buildContextContent(
  task: string,
  result: Pick<
    DelegationResult,
    "text" | "model" | "effort" | "status" | "diff" | "steeredNotes"
  >,
  readOnly: boolean,
): string {
  const attrs = [
    result.model ? `model="${result.model.replaceAll('"', "'")}"` : undefined,
    result.effort
      ? `effort="${result.effort.replaceAll('"', "'")}"`
      : undefined,
    `status="${result.status}"`,
    readOnly ? 'readOnly="true"' : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  const metaLines: string[] = [];
  if (result.steeredNotes && result.steeredNotes.length > 0) {
    metaLines.push(`Steering notes: ${result.steeredNotes.join(" | ")}`);
  }
  if (result.diff && result.diff.files.length > 0) {
    const stats = formatDiffBadge(result.diff);
    const fileList = result.diff.files.slice(0, 12).join(", ");
    const extra =
      result.diff.files.length > 12
        ? ` (+${result.diff.files.length - 12} more)`
        : "";
    metaLines.push(
      `Changed files${stats ? ` (${stats})` : ""}: ${fileList}${extra}`,
    );
  }

  const metaSection =
    metaLines.length > 0 ? `\n${metaLines.join("\n")}\n` : "\n";
  const body = result.text || `(Codex: ${formatTurnStatus(result.status)}.)`;
  const raw = `<codex_delegation ${attrs}>\nTask: ${task}${metaSection}\nResponse:\n${body}\n</codex_delegation>`;
  return truncateForLlm(raw);
}

export function truncateForLlm(text: string): string {
  const truncated = truncateHead(text, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  if (!truncated.truncated) return truncated.content;
  return `${truncated.content}\n\n[Output truncated: ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)})]`;
}

export const PI_CONTEXT_MAX_CHARS = 24_000;
const PI_CONTEXT_MESSAGE_CHARS = 4_000;
const PI_CONTEXT_TOOL_RESULT_CHARS = 1_500;
const PI_CONTEXT_TOOL_ARGS_CHARS = 200;

/** Minimal structural view of Pi's model-visible messages. */
type PiContextMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  toolName?: string;
  customType?: string;
  command?: string;
  output?: string;
  exitCode?: number;
  summary?: string;
};

export type PiContextPreamble = {
  text: string;
  messageCount: number;
  omittedCount: number;
  latestTimestamp?: number;
};

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max
    ? `${trimmed.slice(0, max)}\n[… ${trimmed.length - max} more chars]`
    : trimmed;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const block = part as { type?: string; text?: string };
      if (block.type === "text") return block.text ?? "";
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Render one Pi message as transcript text; undefined to skip it. */
function renderPiMessage(message: PiContextMessage): string | undefined {
  switch (message.role) {
    case "user": {
      const text = contentText(message.content);
      return text.trim()
        ? `User:\n${clip(text, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    }
    case "assistant": {
      const parts: string[] = [];
      for (const part of Array.isArray(message.content)
        ? message.content
        : []) {
        const block = part as {
          type?: string;
          text?: string;
          name?: string;
          arguments?: unknown;
        };
        if (block.type === "text" && block.text?.trim()) {
          parts.push(clip(block.text, PI_CONTEXT_MESSAGE_CHARS));
        } else if (block.type === "toolCall" && block.name !== "codex") {
          const args = clip(
            JSON.stringify(block.arguments ?? {}),
            PI_CONTEXT_TOOL_ARGS_CHARS,
          ).replace(/\n\[… \d+ more chars\]$/, "…");
          parts.push(`→ ${block.name ?? "tool"} ${args}`);
        }
      }
      return parts.length > 0 ? `Pi:\n${parts.join("\n")}` : undefined;
    }
    case "toolResult": {
      if (message.toolName === "codex") return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `← ${message.toolName ?? "tool"} result:\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "bashExecution": {
      const exit =
        typeof message.exitCode === "number"
          ? ` (exit ${message.exitCode})`
          : "";
      return `User ran $ ${message.command ?? ""}${exit}:\n${clip(message.output ?? "", PI_CONTEXT_TOOL_RESULT_CHARS)}`;
    }
    case "custom": {
      if (message.customType === CUSTOM_MESSAGE_TYPE) return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `Note (${message.customType ?? "extension"}):\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "compactionSummary":
    case "branchSummary":
      return message.summary?.trim()
        ? `Summary of earlier conversation:\n${clip(message.summary, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Build a bounded, redacted transcript of the Pi conversation (newest messages
 * win) to hand Codex as background. Messages at or before `sinceTimestamp`
 * were already shared with the warm session and are skipped. Earlier Codex
 * delegations are omitted because Codex already has them.
 */
export function buildPiContextPreamble(
  messages: readonly unknown[],
  options: { maxChars?: number; sinceTimestamp?: number } = {},
): PiContextPreamble | undefined {
  const maxChars = options.maxChars ?? PI_CONTEXT_MAX_CHARS;
  const fresh = (messages as PiContextMessage[]).filter(
    (message) =>
      options.sinceTimestamp === undefined ||
      typeof message.timestamp !== "number" ||
      message.timestamp > options.sinceTimestamp,
  );
  const rendered: string[] = [];
  let used = 0;
  let omitted = 0;
  let latestTimestamp: number | undefined;
  for (let i = fresh.length - 1; i >= 0; i -= 1) {
    const message = fresh[i];
    const text = renderPiMessage(message);
    if (typeof message.timestamp === "number") {
      latestTimestamp = Math.max(latestTimestamp ?? 0, message.timestamp);
    }
    if (!text) continue;
    if (used + text.length > maxChars) {
      omitted = fresh
        .slice(0, i + 1)
        .filter((m) => renderPiMessage(m) !== undefined).length;
      break;
    }
    rendered.unshift(redactSecrets(text));
    used += text.length + 2;
  }
  if (rendered.length === 0) return undefined;
  const header = [
    "Background from the user's Pi coding session (another coding agent working in this same repository). Use it for context only; the task that follows is what to do.",
    options.sinceTimestamp !== undefined
      ? "This continues the Pi context shared with you earlier in this session."
      : undefined,
    omitted > 0 ? `[${omitted} earlier messages omitted]` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text: `<pi_conversation>\n${header}\n\n${rendered.join("\n\n")}\n</pi_conversation>`,
    messageCount: rendered.length,
    omittedCount: omitted,
    latestTimestamp,
  };
}

/** Prefix the task with shared Pi context, if any. */
export function withPiContext(
  task: string,
  preamble: PiContextPreamble | undefined,
): string {
  return preamble ? `${preamble.text}\n\nTask:\n${task}` : task;
}

const APPROVAL_CHOICES: ReadonlyArray<{
  label: string;
  decision: ApprovalDecision;
}> = [
  { label: "Allow once", decision: "accept" },
  { label: "Allow for session", decision: "acceptForSession" },
  { label: "Decline", decision: "decline" },
  { label: "Cancel turn", decision: "cancel" },
];

function delegationHeader(
  status: string | undefined,
  failed: boolean,
): { icon: string; label: string; color: "success" | "warning" | "error" } {
  if (failed || status === "failed")
    return { icon: "✗", label: "Failed", color: "error" };
  if (status === "interrupted")
    return { icon: "✗", label: "Cancelled", color: "error" };
  if (status === "completed")
    return { icon: "✓", label: "Completed", color: "success" };
  return { icon: "◆", label: "Finished", color: "warning" };
}

class MarkdownPreviewComponent implements Component {
  private readonly markdown: Markdown;
  private readonly maxVisualLines: number;
  private readonly formatHint: (hidden: number) => string;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    text: string,
    theme: Theme,
    maxVisualLines: number,
    formatHint: (hidden: number) => string,
  ) {
    this.markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    });
    this.maxVisualLines = maxVisualLines;
    this.formatHint = formatHint;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.markdown.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedWidth === width && this.cachedLines) {
      return this.cachedLines;
    }
    const rendered = this.markdown.render(width);
    if (rendered.length <= this.maxVisualLines) {
      this.cachedWidth = width;
      this.cachedLines = [...rendered];
      return this.cachedLines;
    }
    const hidden = rendered.length - this.maxVisualLines;
    this.cachedWidth = width;
    this.cachedLines = [
      ...rendered.slice(0, this.maxVisualLines),
      truncateToWidth(this.formatHint(hidden), width),
    ];
    return this.cachedLines;
  }
}

class CodexLivePanel implements Component {
  private static readonly SPINNER = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly task: string;
  private readonly readOnly: boolean;
  private readonly onCancel: () => void;
  private readonly onSteer?: () => void;
  private readonly startedAt = Date.now();
  private readonly timer: NodeJS.Timeout;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private frame = 0;
  private expanded = false;
  private activity: DelegationActivity;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    task: string,
    readOnly: boolean,
    initialModel: string | undefined,
    initialEffort: string | undefined,
    onCancel: () => void,
    onSteer?: () => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.task = task;
    this.readOnly = readOnly;
    this.onCancel = onCancel;
    this.onSteer = onSteer;
    this.activity = {
      phase: "starting",
      text: "Starting Codex app-server",
      model: initialModel,
      effort: initialEffort,
      activities: [],
      plan: [],
      steerable: false,
    };
    const borderColor = (s: string) => theme.fg("accent", s);
    this.topBorder = new DynamicBorder(borderColor);
    this.bottomBorder = new DynamicBorder(borderColor);
    this.timer = setInterval(() => {
      this.frame += 1;
      this.tui.requestRender();
    }, 120);
    this.timer.unref();
  }

  update(activity: DelegationActivity): void {
    this.activity = activity;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.onCancel();
      return;
    }
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.expanded = !this.expanded;
      this.tui.requestRender();
      return;
    }
    if (
      (data === "\r" || data === "\n") &&
      this.activity.steerable &&
      this.onSteer
    ) {
      this.onSteer();
    }
  }

  invalidate(): void {
    this.topBorder.invalidate();
    this.bottomBorder.invalidate();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  render(width: number): string[] {
    const innerWidth = Math.max(10, width - 2);
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const isPermission = this.activity.phase === "permission";
    const isQuestion = this.activity.phase === "question";
    const isCancelling = this.activity.phase === "cancelling";
    const glyph =
      isPermission || isQuestion
        ? this.theme.fg("warning", "⚠")
        : this.theme.fg(
            isCancelling ? "dim" : "accent",
            CodexLivePanel.SPINNER[this.frame % CodexLivePanel.SPINNER.length],
          );

    const headerParts = [
      `${glyph} ${this.theme.bold(this.theme.fg("accent", "Codex"))}`,
    ];
    const badge = formatModelBadge(this.activity.model, this.activity.effort);
    if (badge) {
      headerParts.push(this.theme.fg("text", badge));
    }
    if (this.readOnly) {
      headerParts.push(this.theme.fg("muted", "[read-only]"));
    }
    const phaseLabel = isPermission
      ? this.theme.fg("warning", `Waiting for approval: ${this.activity.text}`)
      : isQuestion
        ? this.theme.fg("warning", this.activity.text)
        : isCancelling
          ? this.theme.fg("dim", "Cancelling...")
          : this.theme.fg("muted", this.activity.text);
    headerParts.push(phaseLabel);
    headerParts.push(this.theme.fg("dim", elapsed));

    const lines: string[] = [
      ...this.topBorder.render(width),
      ` ${truncateToWidth(headerParts.join(this.theme.fg("dim", " · ")), innerWidth)}`,
      ` ${truncateToWidth(this.theme.fg("dim", `▸ ${formatCompactLine(this.task, innerWidth)}`), innerWidth)}`,
    ];

    if (this.activity.plan.length > 0) {
      lines.push("");
      const planSteps = this.expanded
        ? this.activity.plan
        : this.activity.plan.slice(0, LIVE_PLAN_LINES);
      for (const planStep of planSteps) {
        const color =
          planStep.status === "completed"
            ? "success"
            : planStep.status === "inProgress"
              ? "accent"
              : "dim";
        lines.push(
          ` ${truncateToWidth(this.theme.fg(color, formatPlanStepLine(planStep)), innerWidth)}`,
        );
      }
    }

    const recentSteps = this.expanded
      ? this.activity.activities
      : this.activity.activities.slice(-LIVE_ACTIVITY_LINES);
    if (recentSteps.length > 0) {
      lines.push("");
      for (const step of recentSteps) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("muted", step), innerWidth)}`,
        );
      }
    }

    const preview = this.activity.preview?.trim();
    if (preview) {
      lines.push("");
      const { visualLines } = truncateToVisualLines(
        preview,
        LIVE_PREVIEW_LINES,
        innerWidth,
        0,
        "end",
      );
      for (const line of visualLines) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("toolOutput", line), innerWidth)}`,
        );
      }
    }

    const stepsHint = this.expanded
      ? "ctrl+o to collapse steps"
      : "ctrl+o to expand steps";
    const footerHint =
      this.activity.steerable && this.onSteer
        ? `enter to steer · ${stepsHint} · esc to cancel`
        : `${stepsHint} · esc to cancel`;
    lines.push("");
    lines.push(
      ` ${truncateToWidth(this.theme.fg("dim", footerHint), innerWidth)}`,
    );
    lines.push(...this.bottomBorder.render(width));
    return lines;
  }
}

const MENU_ACTIONS = [
  "Delegate task...",
  "Run code review...",
  "Settings...",
] as const;
const RESET_ACTION = "Reset session";

const DEFAULT_VALUE = "default";
const PERMISSION_LABELS = { ask: "Ask", readOnly: "Read-only" } as const;
const PERMISSION_DESCRIPTIONS = {
  ask: "Ask: Codex runs in its workspace sandbox and Pi shows its approval requests.",
  readOnly:
    "Read-only: offline read-only sandbox; approval requests are declined automatically.",
} as const;

type SettingsSnapshot = {
  modelId?: string;
  effort?: string;
  readOnly: boolean;
  shareContext: boolean;
};

export type SettingsBindings = {
  current: () => SettingsSnapshot;
  setModel: (modelId: string) => void;
  setEffort: (effort: string | undefined) => void;
  setReadOnly: (readOnly: boolean) => void;
  setShareContext: (enabled: boolean) => void;
};

function settingsListTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text, selected) =>
      selected ? theme.fg("accent", text) : theme.fg("muted", text),
    description: (text) => theme.fg("dim", text),
    cursor: theme.fg("accent", "→ "),
    hint: (text) => theme.fg("dim", text),
  };
}

function selectListTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("muted", text),
    noMatch: (text) => theme.fg("muted", text),
  };
}

/** Titled picker shown as a SettingsList submenu (Esc returns to the list). */
class PickerSubmenu extends Container {
  private readonly list: SelectList;

  constructor(
    theme: Theme,
    title: string,
    description: string,
    items: SelectItem[],
    currentValue: string,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ) {
    super();
    this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("muted", description), 0, 0));
    this.addChild(new Spacer(1));
    this.list = new SelectList(
      items,
      Math.min(Math.max(items.length, 1), 10),
      selectListTheme(theme),
      { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
    );
    const index = items.findIndex((item) => item.value === currentValue);
    if (index >= 0) this.list.setSelectedIndex(index);
    this.list.onSelect = (item) => onSelect(item.value);
    this.list.onCancel = onCancel;
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0),
    );
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

function modelValueLabel(
  session: CodexAppServerSession,
  modelId: string | undefined,
): string {
  const id = modelId ?? session.getDefaultModelId();
  const name = session.getModelDisplayName(id) ?? DEFAULT_VALUE;
  return id === session.getDefaultModelId() ? `Default (${name})` : name;
}

function effortOptions(
  session: CodexAppServerSession,
  modelId: string | undefined,
): { values: string[]; describe: (value: string) => string } {
  const info = session.findModel(modelId ?? session.getDefaultModelId());
  const supported = info?.supportedReasoningEfforts ?? [];
  const fallback = info?.defaultReasoningEffort ?? session.getDefaultEffort();
  return {
    values: [DEFAULT_VALUE, ...supported.map((option) => option.effort)],
    describe: (value) => {
      if (value === DEFAULT_VALUE) {
        return `How hard Codex reasons per turn. Default follows the model${fallback ? ` (${fallback})` : ""}.`;
      }
      const option = supported.find((entry) => entry.effort === value);
      return option?.description
        ? `${value}: ${option.description}`
        : `How hard Codex reasons per turn (${value}).`;
    },
  };
}

/**
 * Persistent `/codex` settings screen built on Pi's SettingsList idiom:
 * Enter/Space cycles simple values in place, Model opens a picker, and
 * nothing closes until Esc.
 */
export function createSettingsPanel(
  tui: TUI,
  theme: Theme,
  session: CodexAppServerSession,
  bindings: SettingsBindings,
  onClose: () => void,
): Component & { capturesViewportInput?: boolean } {
  const state = bindings.current();
  let efforts = effortOptions(session, state.modelId);
  const initialEffort = state.effort ?? DEFAULT_VALUE;

  const effortItem: SettingItem = {
    id: "effort",
    label: "Reasoning effort",
    description: efforts.describe(initialEffort),
    currentValue: initialEffort,
    values: efforts.values,
  };
  const permissionItem: SettingItem = {
    id: "permissions",
    label: "Permissions",
    description: state.readOnly
      ? PERMISSION_DESCRIPTIONS.readOnly
      : PERMISSION_DESCRIPTIONS.ask,
    currentValue: state.readOnly
      ? PERMISSION_LABELS.readOnly
      : PERMISSION_LABELS.ask,
    values: [PERMISSION_LABELS.ask, PERMISSION_LABELS.readOnly],
  };

  const items: SettingItem[] = [
    {
      id: "model",
      label: "Model",
      description:
        "Model for Codex turns. Default follows your Codex configuration.",
      currentValue: modelValueLabel(session, state.modelId),
      submenu: (_value, done) => {
        const current =
          bindings.current().modelId ?? session.getDefaultModelId();
        const options: SelectItem[] = session
          .getAvailableModels()
          .map((model) => ({
            value: model.model,
            label:
              model.model === session.getDefaultModelId()
                ? `Default (${model.displayName})`
                : model.displayName,
            description: model.model,
          }));
        return new PickerSubmenu(
          theme,
          "Model",
          "Models reported live by Codex app-server.",
          options,
          current ?? "",
          (value) => {
            bindings.setModel(value);
            const next = bindings.current();
            efforts = effortOptions(session, next.modelId);
            const nextEffort = next.effort ?? DEFAULT_VALUE;
            effortItem.values = efforts.values;
            effortItem.description = efforts.describe(nextEffort);
            list.updateValue("effort", nextEffort);
            done(modelValueLabel(session, next.modelId));
          },
          () => done(),
        );
      },
    },
    effortItem,
    permissionItem,
    {
      id: "context",
      label: "Share Pi conversation",
      description:
        "Prepend the recent Pi conversation (bounded, redacted) to /codex tasks. The codex tool can override this per call.",
      currentValue: state.shareContext ? "on" : "off",
      values: ["off", "on"],
    },
  ];

  const list = new SettingsList(
    items,
    items.length + 2,
    settingsListTheme(theme),
    (id, value) => {
      if (id === "effort") {
        bindings.setEffort(value === DEFAULT_VALUE ? undefined : value);
        effortItem.description = efforts.describe(value);
      } else if (id === "permissions") {
        const readOnly = value === PERMISSION_LABELS.readOnly;
        bindings.setReadOnly(readOnly);
        permissionItem.description = readOnly
          ? PERMISSION_DESCRIPTIONS.readOnly
          : PERMISSION_DESCRIPTIONS.ask;
      } else if (id === "context") {
        bindings.setShareContext(value === "on");
      }
    },
    onClose,
  );

  const container = new Container();
  container.addChild(
    new Text(theme.bold(theme.fg("accent", "Codex settings")), 0, 0),
  );
  container.addChild(
    new Text(
      theme.fg(
        "dim",
        "Sticky for this Pi session · defaults for the codex tool",
      ),
      0,
      0,
    ),
  );
  container.addChild(new Spacer(1));
  container.addChild(list);

  return {
    capturesViewportInput: list.capturesViewportInput,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data) => {
      list.handleInput(data);
      tui.requestRender();
    },
  };
}

export class CodexSessionManager {
  private readonly options: CodexAppServerSessionOptions;
  private session: CodexAppServerSession | undefined;
  private sessionCwd: string | undefined;

  constructor(options: CodexAppServerSessionOptions = {}) {
    this.options = options;
  }

  getActiveSession(): CodexAppServerSession | undefined {
    return this.session?.isActive() ? this.session : undefined;
  }

  async getOrCreate(cwd: string): Promise<CodexAppServerSession> {
    if (this.session && this.sessionCwd === cwd) {
      return this.session;
    }
    await this.reset();
    this.session = new CodexAppServerSession(cwd, this.options);
    this.sessionCwd = cwd;
    return this.session;
  }

  async reset(): Promise<void> {
    const existing = this.session;
    this.session = undefined;
    this.sessionCwd = undefined;
    if (existing) {
      await existing.close();
    }
  }
}

async function listGitBranches(cwd: string): Promise<string[]> {
  try {
    const [branchesRes, headRes] = await Promise.all([
      execFileAsync("git", ["branch", "--format=%(refname:short)"], {
        cwd,
        timeout: 3_000,
      }),
      execFileAsync(
        "git",
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        { cwd, timeout: 3_000 },
      ).catch(() => ({ stdout: "" })),
    ]);
    const defaultBranch = headRes.stdout.trim().replace(/^origin\//, "");
    const branches = branchesRes.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const unique = [...new Set(branches)];
    const priority = [defaultBranch, "main", "master"].filter(Boolean);
    unique.sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      }
      return a.localeCompare(b);
    });
    return unique;
  } catch {
    return [];
  }
}

async function listRecentCommits(
  cwd: string,
): Promise<Array<{ sha: string; title: string }>> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["log", "-n", "10", "--pretty=format:%h\t%s"],
      { cwd, timeout: 3_000 },
    );
    return stdout
      .split("\n")
      .map((line) => {
        const [sha, ...rest] = line.split("\t");
        return { sha: sha?.trim() ?? "", title: rest.join("\t").trim() };
      })
      .filter((entry) => entry.sha.length > 0);
  } catch {
    return [];
  }
}

function resolveToolReviewTarget(
  review: Static<typeof reviewTargetSchema>,
  fallbackTask: string | undefined,
): ReviewTarget | { error: string } {
  if (review.target === "uncommittedChanges") {
    return { type: "uncommittedChanges" };
  }
  if (review.target === "baseBranch") {
    const branch = review.branch?.trim();
    if (!branch) {
      return {
        error: "review.branch is required when review.target is 'baseBranch'.",
      };
    }
    return { type: "baseBranch", branch };
  }
  if (review.target === "commit") {
    const sha = review.sha?.trim();
    if (!sha) {
      return {
        error: "review.sha is required when review.target is 'commit'.",
      };
    }
    return { type: "commit", sha, title: review.title ?? null };
  }
  const instructions = review.instructions?.trim() || fallbackTask?.trim();
  if (!instructions) {
    return {
      error:
        "review.instructions (or task) is required when review.target is 'custom'.",
    };
  }
  return { type: "custom", instructions };
}

async function handleApprovalPrompt(
  request: ApprovalRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
  readOnly: boolean,
): Promise<ApprovalDecision> {
  if (signal?.aborted) return "cancel";
  if (readOnly || !ctx.hasUI) return "decline";

  const { title, detail } = formatApprovalDetails(request, ctx.cwd);
  const promptTitle = detail
    ? `Codex approval: ${title}\n${detail}`
    : `Codex approval: ${title}`;

  const selected = await ctx.ui.select(
    promptTitle,
    APPROVAL_CHOICES.map((choice) => choice.label),
    { signal, blockedKind: "permission" },
  );
  if (!selected) {
    return signal?.aborted ? "cancel" : "decline";
  }
  const match = APPROVAL_CHOICES.find((choice) => choice.label === selected);
  return match ? match.decision : "decline";
}

function formatContextLine(
  details: Pick<CodexDelegationDetails, "contextMessages" | "contextOmitted">,
): string | undefined {
  if (!details.contextMessages) return undefined;
  const plural = details.contextMessages === 1 ? "" : "s";
  const omitted = details.contextOmitted
    ? ` (${details.contextOmitted} older omitted)`
    : "";
  return `Shared Pi context: ${details.contextMessages} message${plural}${omitted}`;
}

const CODEX_SKIP_ANSWER = "No preference, use your recommendation.";
const CODEX_FINISH_ANSWER =
  "Not answered: the user finished the questions early; use your recommendation.";
const CODEX_SECRET_WARNING =
  "Codex marked this as secret, but your input will be visible on screen.";

/** Map a Codex `request_user_input` question to the shared panel's shape. */
export function toPanelQuestion(item: CodexQuestion): Question {
  return {
    id: item.id,
    question: item.question,
    header: item.header || undefined,
    options: item.options.map((option) => ({
      ...splitRecommended(option.label),
      description: option.description || undefined,
    })),
    // Codex sets isOther when free-form answers are welcome; the panel always
    // allows typing when a question has no options.
    allowCustom: item.isOther,
    warning: item.isSecret ? CODEX_SECRET_WARNING : undefined,
  };
}

/**
 * Ask Codex's `request_user_input` questions through the shared pi-contrib
 * question panel (plain dialogs in UIs without custom components). Returns
 * answers keyed by question id; `{}` when there is no UI (the client then
 * tells Codex nobody is available) and undefined when the user dismisses the
 * questions. Questions are not permissions, so this also runs in read-only
 * mode.
 */
export async function collectQuestionAnswers(
  questions: CodexQuestion[],
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<Record<string, string> | undefined> {
  if (signal?.aborted) return undefined;
  if (!ctx.hasUI || questions.length === 0) return {};
  const answers = await askQuestions(ctx, questions.map(toPanelQuestion), {
    agentName: "Codex",
    signal,
    // The shared panel is agent-agnostic; Codex's wording lives here.
    skipAnswer: CODEX_SKIP_ANSWER,
    finishLabel: "Finish questions",
    finishAnswer: CODEX_FINISH_ANSWER,
  });
  if (!answers || signal?.aborted) return undefined;
  return Object.fromEntries(answers.map(({ id, answer }) => [id, answer]));
}

function appendExpandedDetails(
  container: { addChild: (child: Component) => void },
  details: CodexDelegationDetails,
  theme: Theme,
): void {
  if (details.plan && details.plan.length > 0) {
    container.addChild(new Spacer(1));
    for (const planStep of details.plan) {
      const color =
        planStep.status === "completed"
          ? "success"
          : planStep.status === "inProgress"
            ? "accent"
            : "dim";
      container.addChild(
        new Text(theme.fg(color, formatPlanStepLine(planStep)), 0, 0),
      );
    }
  }

  if (details.activities.length > 0) {
    container.addChild(new Spacer(1));
    for (const activity of details.activities) {
      container.addChild(new Text(theme.fg("muted", activity), 0, 0));
    }
  }

  const contextLine = formatContextLine(details);
  if (contextLine) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("dim", contextLine), 0, 0));
  }

  if (details.diff?.diff) {
    container.addChild(new Spacer(1));
    const lines = details.diff.diff.replace(/\r/g, "").split("\n");
    const visible = lines.slice(0, EXPANDED_DIFF_MAX_LINES);
    for (const line of visible) {
      const color =
        line.startsWith("diff --git") || line.startsWith("@@")
          ? "accent"
          : line.startsWith("+") && !line.startsWith("+++")
            ? "success"
            : line.startsWith("-") && !line.startsWith("---")
              ? "error"
              : "dim";
      container.addChild(new Text(theme.fg(color, line), 0, 0));
    }
    if (lines.length > EXPANDED_DIFF_MAX_LINES) {
      container.addChild(
        new Text(
          theme.fg(
            "muted",
            `… ${lines.length - EXPANDED_DIFF_MAX_LINES} more diff lines`,
          ),
          0,
          0,
        ),
      );
    }
  }
}

function renderMessageCard(
  details: CodexDelegationDetails,
  expanded: boolean,
  outputPad: number,
  expandHint: string,
  theme: Theme,
): Component {
  const failed = details.status === "failed";
  const header = delegationHeader(details.status, failed);
  const headerParts = [theme.fg(header.color, `${header.icon} Codex`)];
  const badge = formatModelBadge(details.model, details.effort);
  if (badge) {
    headerParts.push(theme.fg("text", badge));
  }
  if (details.readOnly) {
    headerParts.push(theme.fg("muted", "[read-only]"));
  }
  const diffBadge = formatDiffBadge(details.diff);
  if (diffBadge) {
    headerParts.push(theme.fg("muted", diffBadge));
  }
  if (details.contextMessages) {
    headerParts.push(theme.fg("muted", "+ctx"));
  }
  const tokenBadge = formatTokenCount(details.tokenUsage);
  if (tokenBadge) {
    headerParts.push(theme.fg("dim", tokenBadge));
  }
  if (details.durationMs !== undefined) {
    headerParts.push(theme.fg("dim", formatDuration(details.durationMs)));
  }
  if (details.status && details.status !== "completed") {
    headerParts.push(theme.fg(header.color, formatTurnStatus(details.status)));
  }

  const box = new Box(outputPad, 1, (line) =>
    theme.bg("customMessageBg", line),
  );
  box.addChild(new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0));

  const taskText = expanded
    ? details.task
    : formatCompactLine(details.task, 110);
  box.addChild(new Text(theme.fg("dim", `▸ ${taskText}`), 0, 0));

  const hasExpandableDetails =
    details.activities.length > 0 ||
    (details.plan?.length ?? 0) > 0 ||
    Boolean(details.diff?.diff) ||
    Boolean(details.contextMessages);

  if (hasExpandableDetails) {
    if (expanded) {
      appendExpandedDetails(box, details, theme);
    } else {
      const count = details.activities.length;
      const summaryParts: string[] = [];
      if (count > 0) {
        summaryParts.push(count === 1 ? "1 step" : `${count} steps`);
      }
      if (details.diff?.files.length) {
        const fc = details.diff.files.length;
        summaryParts.push(fc === 1 ? "1 file diff" : `${fc} file diffs`);
      }
      const label =
        summaryParts.length > 0 ? summaryParts.join(", ") : "details";
      box.addChild(
        new Text(theme.fg("muted", `● ${label} (${expandHint})`), 0, 0),
      );
    }
  }

  box.addChild(new Spacer(1));
  box.addChild(
    new Markdown(details.responseText, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    }),
  );
  return box;
}

function getToolTimerText(
  state: ToolTimerState,
  isPartial: boolean,
  isError: boolean,
  durationMs: number | undefined,
  invalidate: () => void,
): string | undefined {
  if (state.startedAt !== undefined && isPartial && !state.interval) {
    state.interval = setInterval(() => invalidate(), 1_000);
    state.interval.unref();
  }
  if (!isPartial || isError) {
    state.endedAt ??= Date.now();
    if (state.interval) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }
  if (!isPartial && durationMs !== undefined) {
    return `Took ${formatDuration(durationMs)}`;
  }
  if (state.startedAt === undefined) return undefined;
  const end = state.endedAt ?? Date.now();
  return `${isPartial ? "Elapsed" : "Took"} ${formatDuration(end - state.startedAt)}`;
}

function toDetails(
  taskLabel: string,
  result: DelegationResult,
  responseText: string,
  readOnly: boolean,
  preamble?: PiContextPreamble,
): CodexDelegationDetails {
  return {
    delegated: true,
    task: taskLabel,
    model: result.model,
    effort: result.effort,
    status: result.status,
    activities: result.activities,
    plan: result.plan,
    diff: result.diff,
    tokenUsage: result.tokenUsage,
    steeredNotes: result.steeredNotes,
    contextMessages: preamble?.messageCount,
    contextOmitted: preamble?.omittedCount || undefined,
    responseText,
    durationMs: result.durationMs,
    readOnly,
  };
}

export function createCodexExtension(
  sessionOptions: CodexAppServerSessionOptions = {},
) {
  return function codex(pi: ExtensionAPI): void {
    const manager = new CodexSessionManager(sessionOptions);
    let readOnlyMode = false;
    let preferredModelId: string | undefined;
    let preferredEffort: string | undefined;
    let shareContext = false;
    /** Most recent connected session, kept for model labels after resets. */
    let lastKnownSession: CodexAppServerSession | undefined;
    /** Newest Pi message timestamp already shared with each warm session. */
    const sharedThrough = new WeakMap<CodexAppServerSession, number>();

    const resetStickyPreferences = () => {
      readOnlyMode = false;
      preferredModelId = undefined;
      preferredEffort = undefined;
      shareContext = false;
    };

    /**
     * Build the Pi-context preamble for a turn. A warm session only receives
     * messages newer than what it already saw; a cold one gets the full
     * bounded window.
     */
    const preparePiContext = (
      session: CodexAppServerSession,
      ctx: Partial<Pick<ExtensionContext, "sessionManager">>,
      enabled: boolean,
    ): PiContextPreamble | undefined => {
      if (!enabled) return undefined;
      if (!session.isActive()) sharedThrough.delete(session);
      let messages: unknown[] = [];
      try {
        messages = ctx.sessionManager?.buildSessionProjection().messages ?? [];
      } catch {
        return undefined;
      }
      return buildPiContextPreamble(messages, {
        sinceTimestamp: sharedThrough.get(session),
      });
    };

    const markPiContextShared = (
      session: CodexAppServerSession,
      preamble: PiContextPreamble | undefined,
    ): void => {
      if (preamble?.latestTimestamp !== undefined) {
        sharedThrough.set(session, preamble.latestTimestamp);
      }
    };

    const resolveEffectiveEffort = (
      session: CodexAppServerSession,
      modelId: string | undefined,
      overrideEffort: string | undefined,
    ): string | undefined => {
      if (overrideEffort) return overrideEffort;
      const modelInfo = session.findModel(
        modelId ?? session.getDefaultModelId(),
      );
      if (preferredEffort) {
        const supported = modelInfo?.supportedReasoningEfforts ?? [];
        if (
          supported.length === 0 ||
          supported.some((opt) => opt.effort === preferredEffort)
        ) {
          return preferredEffort;
        }
        return modelInfo?.defaultReasoningEffort;
      }
      return modelInfo?.defaultReasoningEffort ?? session.getDefaultEffort();
    };

    pi.on("session_start", async (event) => {
      if (event.reason !== "startup") {
        resetStickyPreferences();
        await manager.reset();
      }
    });

    pi.on("session_tree", async (event) => {
      if (event.newLeafId !== event.oldLeafId) {
        await manager.reset();
      }
    });

    pi.on("session_shutdown", async () => {
      resetStickyPreferences();
      await manager.reset();
    });

    pi.registerMessageRenderer<CodexDelegationDetails>(
      CUSTOM_MESSAGE_TYPE,
      (message, { expanded, outputPad, keyHint }, theme) => {
        const details = message.details;
        if (!details) return undefined;
        return renderMessageCard(
          details,
          expanded,
          outputPad,
          keyHint("app.tools.expand", "to view steps"),
          theme,
        );
      },
    );

    const codexTool = defineTool<
      typeof codexParameters,
      CodexToolDetails,
      ToolTimerState
    >({
      name: "codex",
      label: "Codex",
      description:
        "Delegate a task or native code review to the signed-in Codex CLI agent (codex) over app-server. Codex owns its internal thread, sandbox, and tools, and Pi shows its approval requests.",
      promptSnippet:
        "Delegate a task or native code review to the Codex CLI agent (codex) when explicitly requested by the user",
      promptGuidelines: [
        "Only call codex when the user explicitly asks to consult, ask, review with, or delegate to Codex; do not invoke it proactively during normal coding turns.",
        "When the user asks Codex to run a code review on uncommitted changes, a base branch, or a commit, pass the 'review' parameter to use Codex's native reviewer harness.",
      ],
      executionMode: "sequential",
      parameters: codexParameters,
      renderCall(args, theme, context) {
        if (context.executionStarted && context.state.startedAt === undefined) {
          context.state.startedAt = Date.now();
          context.state.endedAt = undefined;
        }
        const parts = [theme.fg("toolTitle", theme.bold("codex"))];
        const badge = formatModelBadge(args.model, args.effort);
        if (badge) {
          parts.push(theme.fg("text", badge));
        }
        if (args.review) {
          parts.push(theme.fg("muted", `[review: ${args.review.target}]`));
        }
        if (args.readOnly || args.review) {
          parts.push(theme.fg("muted", "[read-only]"));
        }
        if (args.newSession) {
          parts.push(theme.fg("muted", "[new session]"));
        }
        if (args.context && !args.review) {
          parts.push(theme.fg("muted", "[+context]"));
        }
        const previewSource =
          args.task ??
          (args.review
            ? args.review.branch
              ? `Review against ${args.review.branch}`
              : args.review.sha
                ? `Review commit ${args.review.sha}`
                : (args.review.instructions ?? "Review uncommitted changes")
            : "...");
        const taskPreview = context.expanded
          ? previewSource
          : formatCompactLine(previewSource, 90);
        return new Text(
          `${parts.join(" ")}\n${theme.fg("dim", `  ${taskPreview}`)}`,
          0,
          0,
        );
      },
      renderResult(result, { expanded, isPartial }, theme, context) {
        const timerText = getToolTimerText(
          context.state,
          isPartial,
          context.isError,
          context.durationMs,
          context.invalidate,
        );

        if (isPartial) {
          const partial = result.details as CodexToolPartialDetails | undefined;
          const waiting =
            partial?.phase === "permission" || partial?.phase === "question";
          const color = waiting
            ? "warning"
            : partial?.phase === "cancelling"
              ? "dim"
              : "accent";
          const glyph = waiting ? "⚠" : "▸";
          const statusParts = [
            theme.fg(color, `${glyph} ${partial?.statusText ?? "Working..."}`),
          ];
          const badge = formatModelBadge(partial?.model, partial?.effort);
          if (badge) {
            statusParts.push(theme.fg("text", badge));
          }
          if (timerText) {
            statusParts.push(theme.fg("dim", timerText));
          }

          const container = new Container();
          container.addChild(
            new Text(statusParts.join(theme.fg("dim", " · ")), 0, 0),
          );
          for (const planStep of partial?.plan?.slice(0, LIVE_PLAN_LINES) ??
            []) {
            const pColor =
              planStep.status === "completed"
                ? "success"
                : planStep.status === "inProgress"
                  ? "accent"
                  : "dim";
            container.addChild(
              new Text(theme.fg(pColor, formatPlanStepLine(planStep)), 0, 0),
            );
          }
          for (const step of partial?.activities.slice(-LIVE_ACTIVITY_LINES) ??
            []) {
            container.addChild(new Text(theme.fg("muted", step), 0, 0));
          }
          const preview = partial?.preview?.trim();
          if (preview) {
            container.addChild(new Spacer(1));
            container.addChild(
              new Text(
                theme.fg(
                  "toolOutput",
                  preview.split("\n").slice(-LIVE_PREVIEW_LINES).join("\n"),
                ),
                0,
                0,
              ),
            );
          }
          return container;
        }

        const details = result.details as CodexDelegationDetails | undefined;
        const fallbackText = result.content
          .filter(
            (content): content is { type: "text"; text: string } =>
              content.type === "text",
          )
          .map((content) => content.text)
          .join("\n");
        const bodyText = details?.responseText ?? fallbackText;
        const header = delegationHeader(details?.status, context.isError);

        const headerParts = [
          theme.fg(header.color, `${header.icon} ${header.label}`),
        ];
        const badge = formatModelBadge(details?.model, details?.effort);
        if (badge) {
          headerParts.push(theme.fg("text", badge));
        }
        if (details?.readOnly) {
          headerParts.push(theme.fg("muted", "[read-only]"));
        }
        const diffBadge = formatDiffBadge(details?.diff);
        if (diffBadge) {
          headerParts.push(theme.fg("muted", diffBadge));
        }
        if (details?.contextMessages) {
          headerParts.push(theme.fg("muted", "+ctx"));
        }
        const tokenBadge = formatTokenCount(details?.tokenUsage);
        if (tokenBadge) {
          headerParts.push(theme.fg("dim", tokenBadge));
        }
        const durationLabel =
          timerText ??
          (details?.durationMs !== undefined
            ? `Took ${formatDuration(details.durationMs)}`
            : undefined);
        if (durationLabel) {
          headerParts.push(theme.fg("dim", durationLabel));
        }
        if (
          details?.status &&
          details.status !== "completed" &&
          !context.isError
        ) {
          headerParts.push(
            theme.fg(header.color, formatTurnStatus(details.status)),
          );
        }
        const activityCount = details?.activities?.length ?? 0;
        if (!expanded && activityCount > 0) {
          headerParts.push(
            theme.fg(
              "muted",
              activityCount === 1 ? "1 step" : `${activityCount} steps`,
            ),
          );
        }

        const container = new Container();
        container.addChild(
          new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0),
        );

        if (expanded && details) {
          appendExpandedDetails(container, details, theme);
        }

        if (bodyText) {
          container.addChild(new Spacer(1));
          if (expanded) {
            container.addChild(
              new Markdown(bodyText, 0, 0, getMarkdownTheme(), {
                color: (value) => theme.fg("toolOutput", value),
              }),
            );
          } else {
            const expandHint = context.keyHint("app.tools.expand", "to expand");
            container.addChild(
              new MarkdownPreviewComponent(
                bodyText,
                theme,
                TOOL_PREVIEW_LINES,
                (hidden) =>
                  theme.fg("muted", `… (${hidden} more lines, ${expandHint})`),
              ),
            );
          }
        }

        return container;
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const effectiveSignal = signal ?? ctx.signal;
        const isReview = Boolean(params.review);
        const readOnly =
          isReview || (params.readOnly ?? readOnlyMode) || !ctx.hasUI;

        const emitPartial = (activity: DelegationActivity) => {
          const statusText =
            activity.phase === "permission"
              ? `Waiting for approval: ${activity.text}`
              : activity.text;
          const update: AgentToolUpdateCallback<CodexToolDetails> | undefined =
            onUpdate;
          update?.({
            content: [{ type: "text", text: statusText }],
            details: {
              partial: true,
              phase: activity.phase,
              statusText,
              model: activity.model,
              effort: activity.effort,
              activities: activity.activities,
              plan: activity.plan,
              preview: activity.preview,
              readOnly,
            },
          });
        };

        try {
          let reviewTarget: ReviewTarget | undefined;
          let taskLabel = params.task?.trim() ?? "";

          if (params.review) {
            const resolved = resolveToolReviewTarget(
              params.review,
              params.task,
            );
            if ("error" in resolved) {
              return {
                content: [{ type: "text", text: resolved.error }],
                details: {
                  delegated: true,
                  task: taskLabel || "Code review",
                  status: "failed",
                  activities: [],
                  responseText: resolved.error,
                  readOnly: true,
                },
                isError: true,
              };
            }
            reviewTarget = resolved;
            taskLabel = formatReviewTargetLabel(resolved);
          } else if (!taskLabel) {
            const msg = "Either 'task' or 'review' must be provided.";
            return {
              content: [{ type: "text", text: msg }],
              details: {
                delegated: true,
                task: "",
                status: "failed",
                activities: [],
                responseText: msg,
                readOnly,
              },
              isError: true,
            };
          }

          if (params.newSession && !reviewTarget) {
            await manager.reset();
          }
          const session = await manager.getOrCreate(ctx.cwd);
          const effectiveModel = params.model ?? preferredModelId;
          const effectiveEffort = resolveEffectiveEffort(
            session,
            effectiveModel,
            params.effort,
          );
          // Reviews stay isolated; tasks may carry the Pi conversation.
          const preamble = reviewTarget
            ? undefined
            : preparePiContext(session, ctx, params.context ?? shareContext);

          const result = reviewTarget
            ? await session.runReview({
                target: reviewTarget,
                model: effectiveModel,
                effort: effectiveEffort,
                signal: effectiveSignal,
                onActivity: emitPartial,
              })
            : await session.runTurn(withPiContext(taskLabel, preamble), {
                model: effectiveModel,
                effort: effectiveEffort,
                readOnly,
                signal: effectiveSignal,
                onApproval: (request) =>
                  handleApprovalPrompt(request, ctx, effectiveSignal, readOnly),
                onQuestion: (questions) =>
                  collectQuestionAnswers(questions, ctx, effectiveSignal),
                onActivity: emitPartial,
              });

          markPiContextShared(session, preamble);
          const responseText =
            result.text || `(Codex: ${formatTurnStatus(result.status)}.)`;
          const llmText =
            result.diff && result.diff.files.length > 0
              ? `${responseText}\n\nChanged files (${formatDiffBadge(result.diff) ?? ""}): ${result.diff.files.join(", ")}`
              : responseText;
          return {
            content: [{ type: "text", text: truncateForLlm(llmText) }],
            details: toDetails(
              taskLabel,
              result,
              responseText,
              readOnly,
              preamble,
            ),
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Codex delegation failed.";
          return {
            content: [{ type: "text", text: message }],
            details: {
              delegated: true,
              task: params.task ?? "Code review",
              status:
                error instanceof CodexAppServerError && error.cancelled
                  ? "interrupted"
                  : "failed",
              activities: [],
              responseText: message,
              readOnly,
            },
            isError: true,
          };
        }
      },
    });

    pi.registerTool(codexTool);

    const publishSlashResult = (
      taskLabel: string,
      readOnly: boolean,
      result: DelegationResult,
      ctx: ExtensionCommandContext,
      preamble?: PiContextPreamble,
    ): void => {
      const responseText = result.text || "No response text was returned.";
      if (ctx.mode === "print") {
        const header = delegationHeader(result.status, false);
        const headerParts = [
          `${header.icon} Codex`,
          formatModelBadge(result.model, result.effort),
          readOnly ? "[read-only]" : undefined,
          formatDiffBadge(result.diff),
          preamble ? "+ctx" : undefined,
          formatTokenCount(result.tokenUsage),
          formatDuration(result.durationMs),
          result.status !== "completed"
            ? formatTurnStatus(result.status)
            : undefined,
        ].filter(Boolean);
        console.log(headerParts.join(" · "));
        for (const activity of result.activities) {
          console.log(activity);
        }
        console.log("");
        console.log(responseText);
        return;
      }

      pi.sendMessage<CodexDelegationDetails>(
        {
          customType: CUSTOM_MESSAGE_TYPE,
          content: buildContextContent(taskLabel, result, readOnly),
          display: true,
          details: toDetails(
            taskLabel,
            result,
            responseText,
            readOnly,
            preamble,
          ),
        },
        { triggerTurn: false },
      );
    };

    const runSlashDelegation = async (
      task: string,
      requestedReadOnly: boolean,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const readOnly = requestedReadOnly || !ctx.hasUI;
      const session = await manager.getOrCreate(ctx.cwd);
      const effectiveModel = preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        undefined,
      );
      const preamble = preparePiContext(session, ctx, shareContext);
      const prompt = withPiContext(task, preamble);

      let result: DelegationResult;
      if (ctx.mode === "tui" && ctx.hasUI) {
        const abortController = new AbortController();
        const steerDismissController = new AbortController();
        let steerInFlight = false;
        const initialModel = session.getModelDisplayName(
          effectiveModel ?? session.getDefaultModelId(),
        );
        const outcome = await ctx.ui.custom<
          { ok: true; result: DelegationResult } | { ok: false; error: unknown }
        >((tui, theme, keybindings, done) => {
          const handleSteer = () => {
            if (steerInFlight || !session.canSteerActiveTurn()) return;
            steerInFlight = true;
            void ctx.ui
              .input("Steer Codex:", "Course-correct active turn...", {
                signal: steerDismissController.signal,
              })
              .then(async (note) => {
                const trimmed = note?.trim();
                if (!trimmed) return;
                try {
                  await session.steerTurn(trimmed);
                } catch {
                  ctx.ui.notify(
                    "Turn already finished — steering was not sent.",
                    "warning",
                  );
                }
              })
              .finally(() => {
                steerInFlight = false;
              });
          };

          const panel = new CodexLivePanel(
            tui,
            theme,
            keybindings,
            task,
            readOnly,
            initialModel,
            effectiveEffort,
            () => {
              steerDismissController.abort();
              abortController.abort();
            },
            handleSteer,
          );
          session
            .runTurn(prompt, {
              model: effectiveModel,
              effort: effectiveEffort,
              readOnly,
              signal: abortController.signal,
              onApproval: (request) =>
                handleApprovalPrompt(
                  request,
                  ctx,
                  abortController.signal,
                  readOnly,
                ),
              onQuestion: (questions) =>
                collectQuestionAnswers(questions, ctx, abortController.signal),
              onActivity: (activity) => panel.update(activity),
            })
            .then((res) => {
              steerDismissController.abort();
              done({ ok: true, result: res });
            })
            .catch((error) => {
              steerDismissController.abort();
              done({ ok: false, error });
            });
          return panel;
        });

        if (!outcome) {
          ctx.ui.notify("Codex delegation cancelled.", "info");
          return;
        }
        if (!outcome.ok) {
          throw outcome.error;
        }
        result = outcome.result;
      } else {
        result = await session.runTurn(prompt, {
          model: effectiveModel,
          effort: effectiveEffort,
          readOnly,
          signal: ctx.signal,
          onApproval: (request) =>
            handleApprovalPrompt(request, ctx, ctx.signal, readOnly),
          onQuestion: (questions) =>
            collectQuestionAnswers(questions, ctx, ctx.signal),
        });
      }

      markPiContextShared(session, preamble);
      publishSlashResult(task, readOnly, result, ctx, preamble);
    };

    const runSlashReview = async (
      target: ReviewTarget,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const taskLabel = formatReviewTargetLabel(target);
      const session = await manager.getOrCreate(ctx.cwd);
      const effectiveModel = preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        undefined,
      );

      let result: DelegationResult;
      if (ctx.mode === "tui" && ctx.hasUI) {
        const abortController = new AbortController();
        const initialModel = session.getModelDisplayName(
          effectiveModel ?? session.getDefaultModelId(),
        );
        const outcome = await ctx.ui.custom<
          { ok: true; result: DelegationResult } | { ok: false; error: unknown }
        >((tui, theme, keybindings, done) => {
          const panel = new CodexLivePanel(
            tui,
            theme,
            keybindings,
            taskLabel,
            true,
            initialModel,
            effectiveEffort,
            () => abortController.abort(),
          );
          session
            .runReview({
              target,
              model: effectiveModel,
              effort: effectiveEffort,
              signal: abortController.signal,
              onActivity: (activity) => panel.update(activity),
            })
            .then((res) => done({ ok: true, result: res }))
            .catch((error) => done({ ok: false, error }));
          return panel;
        });

        if (!outcome) {
          ctx.ui.notify("Codex code review cancelled.", "info");
          return;
        }
        if (!outcome.ok) {
          throw outcome.error;
        }
        result = outcome.result;
      } else {
        result = await session.runReview({
          target,
          model: effectiveModel,
          effort: effectiveEffort,
          signal: ctx.signal,
        });
      }

      publishSlashResult(taskLabel, true, result, ctx);
    };

    const showReviewPicker = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const choice = await ctx.ui.select("Select Codex review target", [
        "Uncommitted changes",
        "Against a base branch...",
        "Recent commit...",
        "Custom review instructions...",
      ]);
      if (!choice) return;

      if (choice === "Uncommitted changes") {
        await runSlashReview({ type: "uncommittedChanges" }, ctx);
        return;
      }

      if (choice === "Against a base branch...") {
        const branches = await listGitBranches(ctx.cwd);
        let branch: string | undefined;
        if (branches.length > 0) {
          const manualOption = "Type branch name...";
          const picked = await ctx.ui.select("Select base branch", [
            ...branches,
            manualOption,
          ]);
          if (!picked) return;
          branch =
            picked === manualOption
              ? await ctx.ui.input("Base branch name:", "main")
              : picked;
        } else {
          branch = await ctx.ui.input("Base branch name:", "main");
        }
        const trimmed = branch?.trim();
        if (!trimmed) return;
        await runSlashReview({ type: "baseBranch", branch: trimmed }, ctx);
        return;
      }

      if (choice === "Recent commit...") {
        const commits = await listRecentCommits(ctx.cwd);
        let sha: string | undefined;
        let title: string | null = null;
        if (commits.length > 0) {
          const manualOption = "Enter commit SHA...";
          const entries = commits.map((c) => ({
            label: c.title ? `${c.sha} — ${c.title}` : c.sha,
            commit: c,
          }));
          const picked = await ctx.ui.select("Select commit to review", [
            ...entries.map((e) => e.label),
            manualOption,
          ]);
          if (!picked) return;
          if (picked === manualOption) {
            sha = await ctx.ui.input("Commit SHA:", "HEAD");
          } else {
            const match = entries.find((e) => e.label === picked);
            sha = match?.commit.sha;
            title = match?.commit.title || null;
          }
        } else {
          sha = await ctx.ui.input("Commit SHA:", "HEAD");
        }
        const trimmed = sha?.trim();
        if (!trimmed) return;
        await runSlashReview({ type: "commit", sha: trimmed, title }, ctx);
        return;
      }

      const drafted = await ctx.ui.editor("Custom Codex review instructions:");
      const instructions = drafted?.trim();
      if (!instructions) return;
      await runSlashReview({ type: "custom", instructions }, ctx);
    };

    const connectedSession = async (
      ctx: ExtensionCommandContext,
    ): Promise<CodexAppServerSession> => {
      const session = await manager.getOrCreate(ctx.cwd);
      await session.ensureConnected(undefined, ctx.signal);
      lastKnownSession = session;
      return session;
    };

    const showSettings = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await connectedSession(ctx);
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
        createSettingsPanel(
          tui,
          theme,
          session,
          {
            current: () => ({
              modelId: preferredModelId,
              effort: preferredEffort,
              readOnly: readOnlyMode,
              shareContext,
            }),
            setModel: (modelId) => {
              preferredModelId = modelId;
              const supported =
                session.findModel(modelId)?.supportedReasoningEfforts ?? [];
              if (
                preferredEffort &&
                supported.length > 0 &&
                !supported.some((opt) => opt.effort === preferredEffort)
              ) {
                preferredEffort = undefined;
              }
            },
            setEffort: (effort) => {
              preferredEffort = effort;
            },
            setReadOnly: (readOnly) => {
              readOnlyMode = readOnly;
            },
            setShareContext: (enabled) => {
              shareContext = enabled;
            },
          },
          () => done(undefined),
        ),
      );
    };

    const describeStatus = (): string => {
      const active = manager.getActiveSession();
      // Model metadata survives a reset, so labels stay friendly.
      const known = active ?? lastKnownSession;
      const activeModelId = preferredModelId ?? known?.getDefaultModelId();
      const activeModelName = known
        ? known.getModelDisplayName(activeModelId)
        : activeModelId;
      const activeEffort =
        preferredEffort ??
        (known
          ? (known.findModel(activeModelId)?.defaultReasoningEffort ??
            known.getDefaultEffort())
          : undefined);
      return [
        "Codex",
        formatModelBadge(activeModelName, activeEffort),
        readOnlyMode ? PERMISSION_LABELS.readOnly : PERMISSION_LABELS.ask,
        shareContext ? "+Pi context" : undefined,
        active ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · ");
    };

    /**
     * Bare `/codex`: an action menu. "Settings..." opens a persistent settings
     * screen and returns here on Esc, so you can configure and then act without
     * re-running the command.
     */
    const showCommandMenu = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      for (;;) {
        const options = [
          ...MENU_ACTIONS,
          ...(manager.getActiveSession() ? [RESET_ACTION] : []),
        ];
        const choice = await ctx.ui.select(describeStatus(), options);
        if (!choice) return;

        switch (choice) {
          case "Settings...":
            await showSettings(ctx);
            continue;
          case RESET_ACTION:
            await manager.reset();
            ctx.ui.notify("Codex session reset.", "info");
            continue;
          case "Run code review...":
            await showReviewPicker(ctx);
            return;
          default: {
            const drafted = await ctx.ui.editor(
              readOnlyMode
                ? "Delegate read-only task to Codex:"
                : "Delegate task to Codex:",
            );
            const task = drafted?.trim();
            if (!task) continue;
            await runSlashDelegation(task, readOnlyMode, ctx);
            return;
          }
        }
      }
    };

    pi.registerCommand("codex", {
      description:
        "Delegate a task or code review to the Codex CLI agent (codex)",
      handler: async (args, ctx) => {
        const task = args.trim();
        try {
          if (!task) {
            if (ctx.mode === "tui" && ctx.hasUI) {
              await showCommandMenu(ctx);
            } else {
              ctx.ui.notify("Usage: /codex <task>", "warning");
            }
            return;
          }
          await runSlashDelegation(task, readOnlyMode, ctx);
        } catch (error) {
          if (error instanceof CodexAppServerError && error.cancelled) {
            ctx.ui.notify("Codex delegation cancelled.", "info");
            return;
          }
          const message =
            error instanceof Error ? error.message : "Codex delegation failed.";
          ctx.ui.notify(message, "error");
        }
      },
    });
  };
}

export default createCodexExtension();
