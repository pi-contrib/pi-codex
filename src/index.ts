import {
  type AgentToolUpdateCallback,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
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
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  CodexAppServerError,
  CodexAppServerSession,
  type CodexAppServerSessionOptions,
  type DelegationActivity,
  type DelegationResult,
  formatApprovalDetails,
  formatTurnStatus,
} from "./app-server-client.ts";

export const CUSTOM_MESSAGE_TYPE = "codex-delegation";
const TOOL_PREVIEW_LINES = 15;
const LIVE_PREVIEW_LINES = 6;
const LIVE_ACTIVITY_LINES = 4;

const codexParameters = Type.Object({
  task: Type.String({
    description: "The task to delegate to the Codex CLI agent (codex).",
  }),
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

function formatCompactLine(text: string, maxLength = 100): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

/** Build a safe, size-bounded string for Pi's LLM context. */
export function buildContextContent(
  task: string,
  result: Pick<DelegationResult, "text" | "model" | "effort" | "status">,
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
  const body = result.text || `(Codex: ${formatTurnStatus(result.status)}.)`;
  const raw = `<codex_delegation ${attrs}>\nTask: ${task}\n\nResponse:\n${body}\n</codex_delegation>`;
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
  private readonly startedAt = Date.now();
  private readonly timer: NodeJS.Timeout;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private frame = 0;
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
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.task = task;
    this.readOnly = readOnly;
    this.onCancel = onCancel;
    this.activity = {
      phase: "starting",
      text: "Starting Codex app-server",
      model: initialModel,
      effort: initialEffort,
      activities: [],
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
    const isCancelling = this.activity.phase === "cancelling";
    const glyph = isPermission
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

    const recentSteps = this.activity.activities.slice(-LIVE_ACTIVITY_LINES);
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

    lines.push("");
    lines.push(
      ` ${truncateToWidth(this.theme.fg("dim", "esc to cancel"), innerWidth)}`,
    );
    lines.push(...this.bottomBorder.render(width));
    return lines;
  }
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

  if (details.activities.length > 0) {
    if (expanded) {
      box.addChild(new Spacer(1));
      for (const activity of details.activities) {
        box.addChild(new Text(theme.fg("muted", activity), 0, 0));
      }
    } else {
      const count = details.activities.length;
      const stepLabel = count === 1 ? "1 step" : `${count} steps`;
      box.addChild(
        new Text(theme.fg("muted", `● ${stepLabel} (${expandHint})`), 0, 0),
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

export function createCodexExtension(
  sessionOptions: CodexAppServerSessionOptions = {},
) {
  return function codex(pi: ExtensionAPI): void {
    const manager = new CodexSessionManager(sessionOptions);
    let readOnlyMode = false;
    let preferredModelId: string | undefined;
    let preferredEffort: string | undefined;

    const resetStickyPreferences = () => {
      readOnlyMode = false;
      preferredModelId = undefined;
      preferredEffort = undefined;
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
        "Delegate a task to the signed-in Codex CLI agent (codex) over app-server. Codex owns its internal thread, sandbox, and tools, and Pi shows its approval requests.",
      promptSnippet:
        "Delegate a task to the Codex CLI agent (codex) when explicitly requested by the user",
      promptGuidelines: [
        "Only call codex when the user explicitly asks to consult, ask, or delegate to Codex; do not invoke it proactively during normal coding turns.",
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
        if (args.readOnly) {
          parts.push(theme.fg("muted", "[read-only]"));
        }
        if (args.newSession) {
          parts.push(theme.fg("muted", "[new session]"));
        }
        const taskPreview = args.task
          ? context.expanded
            ? args.task
            : formatCompactLine(args.task, 90)
          : "...";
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
          const color =
            partial?.phase === "permission"
              ? "warning"
              : partial?.phase === "cancelling"
                ? "dim"
                : "accent";
          const glyph = partial?.phase === "permission" ? "⚠" : "▸";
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

        if (expanded && activityCount > 0 && details?.activities) {
          container.addChild(new Spacer(1));
          for (const activity of details.activities) {
            container.addChild(new Text(theme.fg("muted", activity), 0, 0));
          }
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
        const readOnly = (params.readOnly ?? readOnlyMode) || !ctx.hasUI;
        try {
          if (params.newSession) {
            await manager.reset();
          }
          const session = await manager.getOrCreate(ctx.cwd);
          const effectiveModel = params.model ?? preferredModelId;
          const effectiveEffort = resolveEffectiveEffort(
            session,
            effectiveModel,
            params.effort,
          );
          const result = await session.runTurn(params.task, {
            model: effectiveModel,
            effort: effectiveEffort,
            readOnly,
            signal: effectiveSignal,
            onApproval: (request) =>
              handleApprovalPrompt(request, ctx, effectiveSignal, readOnly),
            onActivity: (activity) => {
              const statusText =
                activity.phase === "permission"
                  ? `Waiting for approval: ${activity.text}`
                  : activity.text;
              const update:
                | AgentToolUpdateCallback<CodexToolDetails>
                | undefined = onUpdate;
              update?.({
                content: [{ type: "text", text: statusText }],
                details: {
                  partial: true,
                  phase: activity.phase,
                  statusText,
                  model: activity.model,
                  effort: activity.effort,
                  activities: activity.activities,
                  preview: activity.preview,
                  readOnly,
                },
              });
            },
          });

          const responseText =
            result.text || `(Codex: ${formatTurnStatus(result.status)}.)`;
          return {
            content: [{ type: "text", text: truncateForLlm(responseText) }],
            details: {
              delegated: true,
              task: params.task,
              model: result.model,
              effort: result.effort,
              status: result.status,
              activities: result.activities,
              responseText,
              durationMs: result.durationMs,
              readOnly,
            },
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Codex delegation failed.";
          return {
            content: [{ type: "text", text: message }],
            details: {
              delegated: true,
              task: params.task,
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
            task,
            readOnly,
            initialModel,
            effectiveEffort,
            () => abortController.abort(),
          );
          session
            .runTurn(task, {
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
              onActivity: (activity) => panel.update(activity),
            })
            .then((res) => done({ ok: true, result: res }))
            .catch((error) => done({ ok: false, error }));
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
        result = await session.runTurn(task, {
          model: effectiveModel,
          effort: effectiveEffort,
          readOnly,
          signal: ctx.signal,
          onApproval: (request) =>
            handleApprovalPrompt(request, ctx, ctx.signal, readOnly),
        });
      }

      const responseText = result.text || "No response text was returned.";
      if (ctx.mode === "print") {
        const header = delegationHeader(result.status, false);
        const headerParts = [
          `${header.icon} Codex`,
          formatModelBadge(result.model, result.effort),
          readOnly ? "[read-only]" : undefined,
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
          content: buildContextContent(task, result, readOnly),
          display: true,
          details: {
            delegated: true,
            task,
            model: result.model,
            effort: result.effort,
            status: result.status,
            activities: result.activities,
            responseText,
            durationMs: result.durationMs,
            readOnly,
          },
        },
        { triggerTurn: false },
      );
    };

    const showModelPicker = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await manager.getOrCreate(ctx.cwd);
      await session.ensureConnected(undefined, ctx.signal);
      const models = session.getAvailableModels();
      if (models.length === 0) {
        ctx.ui.notify(
          "No selectable models were reported by Codex app-server.",
          "warning",
        );
        return;
      }
      const currentId = preferredModelId ?? session.getDefaultModelId();
      const entries = models.map((model) => {
        const currentTag = model.model === currentId ? " (current)" : "";
        const label =
          model.displayName !== model.model
            ? `${model.displayName} [${model.model}]${currentTag}`
            : `${model.model}${currentTag}`;
        return { label, model };
      });
      const selected = await ctx.ui.select(
        "Select Codex model",
        entries.map((entry) => entry.label),
      );
      if (!selected) return;
      const match = entries.find((entry) => entry.label === selected);
      if (!match) return;
      preferredModelId = match.model.model;
      const supportedEfforts = match.model.supportedReasoningEfforts;
      if (
        preferredEffort &&
        supportedEfforts.length > 0 &&
        !supportedEfforts.some((opt) => opt.effort === preferredEffort)
      ) {
        preferredEffort = match.model.defaultReasoningEffort;
      }
      const badge = formatModelBadge(
        match.model.displayName,
        preferredEffort ?? match.model.defaultReasoningEffort,
      );
      ctx.ui.notify(
        `Codex model set to ${badge ?? match.model.model}.`,
        "info",
      );
    };

    const showEffortPicker = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await manager.getOrCreate(ctx.cwd);
      await session.ensureConnected(undefined, ctx.signal);
      const activeModelId = preferredModelId ?? session.getDefaultModelId();
      const modelInfo = session.findModel(activeModelId);
      const efforts = modelInfo?.supportedReasoningEfforts ?? [];
      if (efforts.length === 0) {
        ctx.ui.notify(
          "The active Codex model does not expose selectable reasoning efforts.",
          "warning",
        );
        return;
      }
      const currentEffort =
        preferredEffort ??
        modelInfo?.defaultReasoningEffort ??
        session.getDefaultEffort();
      const entries = efforts.map((opt) => {
        const currentTag = opt.effort === currentEffort ? " (current)" : "";
        const desc = opt.description ? ` — ${opt.description}` : "";
        return {
          label: `${opt.effort}${currentTag}${desc}`,
          effort: opt.effort,
        };
      });
      const selected = await ctx.ui.select(
        `Select Codex reasoning effort (${modelInfo?.displayName ?? activeModelId ?? "default"})`,
        entries.map((entry) => entry.label),
      );
      if (!selected) return;
      const match = entries.find((entry) => entry.label === selected);
      if (!match) return;
      preferredEffort = match.effort;
      ctx.ui.notify(`Codex reasoning effort set to ${match.effort}.`, "info");
    };

    const showCommandMenu = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const active = manager.getActiveSession();
      const activeModelId = preferredModelId ?? active?.getDefaultModelId();
      const activeModelName = active
        ? active.getModelDisplayName(activeModelId)
        : activeModelId;
      const activeEffort =
        preferredEffort ??
        (active
          ? (active.findModel(activeModelId)?.defaultReasoningEffort ??
            active.getDefaultEffort())
          : undefined);
      const statusParts = [
        "Codex",
        formatModelBadge(activeModelName, activeEffort),
        active ? "active session" : "idle",
        readOnlyMode ? "read-only" : undefined,
      ].filter(Boolean);

      const toggleLabel = readOnlyMode
        ? "Permissions: Read-only (switch to Ask)"
        : "Permissions: Ask (switch to Read-only)";
      const options = [
        "Delegate task...",
        "Switch model...",
        "Switch reasoning effort...",
        toggleLabel,
        ...(active ? ["Reset session"] : []),
      ];
      const choice = await ctx.ui.select(statusParts.join(" · "), options);
      if (!choice) return;

      if (choice === "Reset session") {
        await manager.reset();
        ctx.ui.notify("Codex session reset.", "info");
        return;
      }
      if (choice === "Switch model...") {
        await showModelPicker(ctx);
        return;
      }
      if (choice === "Switch reasoning effort...") {
        await showEffortPicker(ctx);
        return;
      }
      if (choice === toggleLabel) {
        readOnlyMode = !readOnlyMode;
        ctx.ui.notify(
          readOnlyMode
            ? "Codex permissions set to Read-only (offline sandbox + auto-decline)."
            : "Codex permissions set to Ask.",
          "info",
        );
        return;
      }

      const promptTitle = readOnlyMode
        ? "Delegate read-only task to Codex:"
        : "Delegate task to Codex:";
      const drafted = await ctx.ui.editor(promptTitle);
      const task = drafted?.trim();
      if (!task) return;
      await runSlashDelegation(task, readOnlyMode, ctx);
    };

    pi.registerCommand("codex", {
      description: "Delegate a task to the Codex CLI agent (codex)",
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
