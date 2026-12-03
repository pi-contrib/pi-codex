import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import {
  AgentError,
  type DelegationActivity,
  type DelegationPhase,
  formatReviewTargetLabel,
  killChildGroup,
  type PlanStep,
  type PlanStepStatus,
  parseUnifiedDiffSummary,
  type ReviewTarget,
  redactSecrets,
  sanitizeExcerpt,
  shortenPath,
  type TokenUsageSummary,
  type TurnDiffSummary,
  waitForExit,
} from "@pi-contrib/pi-agent";

export {
  type DelegationActivity,
  type DelegationPhase,
  formatReviewTargetLabel,
  type PlanStep,
  type PlanStepStatus,
  parseUnifiedDiffSummary,
  type ReviewTarget,
  redactSecrets,
  sanitizeExcerpt,
  type TokenUsageSummary,
  type TurnDiffSummary,
};

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 2_000;
const TERM_GRACE_MS = 1_000;
const KILL_GRACE_MS = 2_000;
const MAX_MODEL_PAGES = 10;
export const MAX_OUTPUT_CHARS = 200_000;
const STREAM_PREVIEW_CHARS = 1_200;

function isAuthMessage(message: string): boolean {
  return /authentication required|not logged in|unauthenticated|unauthorized|sign in required|login required|missing.*api.?key/i.test(
    message.trim(),
  );
}

type JsonRpcMessage = Record<string, unknown>;

export type CodexReasoningEffortOption = {
  effort: string;
  description: string;
};

export type CodexModelInfo = {
  id: string;
  model: string;
  displayName: string;
  isDefault: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts: CodexReasoningEffortOption[];
};

export type CodexSkillInfo = {
  name: string;
  path: string;
  description: string;
  scope: string;
};

export type CodexTurnSkillInput = {
  name: string;
  path: string;
};

export type FileUpdateChange = {
  path: string;
  kind?: string | { type?: string; move_path?: string | null };
  diff?: string;
};

export type PermissionProfile = {
  network?: { enabled?: boolean | null } | null;
  fileSystem?: {
    read?: string[] | null;
    write?: string[] | null;
  } | null;
};

export type ApprovalRequest =
  | {
      kind: "commandExecution";
      itemId: string;
      command?: string | null;
      cwd?: string | null;
      reason?: string | null;
      networkHost?: string | null;
    }
  | {
      kind: "fileChange";
      itemId: string;
      reason?: string | null;
      grantRoot?: string | null;
      changes: FileUpdateChange[];
    }
  | {
      kind: "permissions";
      itemId: string;
      cwd?: string | null;
      reason?: string | null;
      permissions: PermissionProfile;
    };

export type ApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "decline"
  | "cancel";

export type ApprovalHandler = (
  request: ApprovalRequest,
) => Promise<ApprovalDecision>;

export type CodexQuestion = {
  id: string;
  header: string;
  question: string;
  options: Array<{ label: string; description: string }>;
  isOther: boolean;
  isSecret: boolean;
};

/** Sent for every question when nobody can answer (no UI, no handler). */
export const NO_USER_ANSWER =
  "No user is available to answer; proceed with your best judgement.";

/** Sent for every question when the user dismisses the questions. */
export const DISMISSED_ANSWER =
  "The user dismissed the question without answering; proceed with your best judgement.";

/**
 * Developer instruction that steers Codex to ask through `request_user_input`
 * (so Pi can show its question panel) instead of writing questions as text.
 */
export const QUESTION_DEVELOPER_INSTRUCTIONS =
  "When you need information, preferences, or decisions from the user, ask with the request_user_input tool instead of writing the questions in your reply. Offer 2-3 options per question when sensible.";

/** Answers keyed by question id, or undefined when the user dismissed the questions. */
export type QuestionHandler = (
  questions: CodexQuestion[],
) => Promise<Record<string, string> | undefined>;

/** Parse the `questions` payload of an `item/tool/requestUserInput` request. */
export function parseUserInputQuestions(payload: unknown): CodexQuestion[] {
  if (!Array.isArray(payload)) return [];
  const questions: CodexQuestion[] = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string") continue;
    if (typeof record.question !== "string" || !record.question.trim()) {
      continue;
    }
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (!option || typeof option !== "object") return [];
          const { label, description } = option as Record<string, unknown>;
          if (typeof label !== "string" || !label.trim()) return [];
          return [
            {
              label: sanitizeExcerpt(label, 300),
              description:
                typeof description === "string"
                  ? sanitizeExcerpt(description, 300)
                  : "",
            },
          ];
        })
      : [];
    questions.push({
      id: record.id,
      header:
        typeof record.header === "string"
          ? sanitizeExcerpt(record.header, 80)
          : "",
      question: sanitizeExcerpt(record.question, 500),
      options,
      isOther: record.isOther === true,
      isSecret: record.isSecret === true,
    });
  }
  return questions;
}

export type DelegationResult = {
  text: string;
  status: string;
  model?: string;
  modelId?: string;
  effort?: string;
  mode?: string;
  activities: string[];
  plan: PlanStep[];
  diff?: TurnDiffSummary;
  tokenUsage?: TokenUsageSummary;
  steeredNotes: string[];
  reviewTarget?: ReviewTarget;
  durationMs: number;
};

export type ActivityHandler = (activity: DelegationActivity) => void;

export type CodexAppServerSessionOptions = {
  command?: string;
  args?: string[];
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  cancelGraceMs?: number;
};

export type RunTurnOptions = {
  model?: string;
  effort?: string;
  readOnly?: boolean;
  collaborationMode?: "plan" | "default";
  skill?: CodexTurnSkillInput;
  signal?: AbortSignal;
  onApproval: ApprovalHandler;
  onQuestion?: QuestionHandler;
  onActivity?: ActivityHandler;
};

export type RunReviewOptions = {
  target: ReviewTarget;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  onActivity?: ActivityHandler;
};

export function formatTurnStatus(status: string): string {
  switch (status) {
    case "completed":
      return "Turn ended normally";
    case "interrupted":
      return "Turn was cancelled";
    case "failed":
      return "Turn failed";
    default:
      return "Unknown turn status";
  }
}

/** Describe a Codex webSearch item from its query or structured action. */
export function describeWebSearch(
  item: Record<string, unknown>,
): string | undefined {
  const query = typeof item.query === "string" ? item.query.trim() : "";
  if (query) return sanitizeExcerpt(query, 80);
  const action = item.action as
    | {
        type?: string;
        query?: string | null;
        queries?: string[] | null;
        url?: string | null;
        pattern?: string | null;
      }
    | null
    | undefined;
  if (action) {
    if (action.type === "search") {
      const joined = (action.queries ?? [])
        .filter((q) => typeof q === "string" && q.trim())
        .join(", ");
      const text = action.query?.trim() || joined;
      if (text) return sanitizeExcerpt(text, 80);
    }
    if (
      (action.type === "openPage" || action.type === "open_page") &&
      action.url?.trim()
    ) {
      return `open ${sanitizeExcerpt(action.url, 72)}`;
    }
    if (
      (action.type === "findInPage" || action.type === "find_in_page") &&
      (action.pattern?.trim() || action.url?.trim())
    ) {
      return sanitizeExcerpt(
        `find "${action.pattern ?? ""}"${action.url ? ` in ${action.url}` : ""}`,
        80,
      );
    }
  }
  return undefined;
}

function summarizeDiffCounts(diff: string | undefined): string | undefined {
  if (!diff) return undefined;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  if (added === 0 && removed === 0) return undefined;
  return `+${added} -${removed}`;
}

function formatFileChangesSummary(
  changes: FileUpdateChange[],
  cwd: string,
): string | undefined {
  if (changes.length === 0) return undefined;
  const parts = changes.slice(0, 3).map((change) => {
    const shortPath = shortenPath(change.path, cwd);
    const counts = summarizeDiffCounts(change.diff);
    return counts ? `${shortPath} (${counts})` : shortPath;
  });
  if (changes.length > 3) {
    parts.push(`+${changes.length - 3} more`);
  }
  return parts.join(", ");
}

/** Extract a human-readable title and action detail from a Codex approval request. */
export function formatApprovalDetails(
  request: ApprovalRequest,
  cwd: string,
): { title: string; detail?: string } {
  if (request.kind === "commandExecution") {
    const title = request.networkHost
      ? `Allow network access (${sanitizeExcerpt(request.networkHost, 64)})`
      : "Run shell command";
    const details: string[] = [];
    if (request.command?.trim()) {
      details.push(`$ ${sanitizeExcerpt(request.command, 140)}`);
    }
    if (request.cwd?.trim() && request.cwd !== cwd) {
      details.push(`in ${shortenPath(request.cwd, cwd)}`);
    }
    if (request.reason?.trim()) {
      details.push(sanitizeExcerpt(request.reason, 120));
    }
    return {
      title,
      detail:
        details.length > 0
          ? sanitizeExcerpt(details.join(" · "), 180)
          : undefined,
    };
  }

  if (request.kind === "fileChange") {
    const title = "Apply file changes";
    const details: string[] = [];
    const changesSummary = formatFileChangesSummary(request.changes, cwd);
    if (changesSummary) {
      details.push(changesSummary);
    }
    if (request.grantRoot?.trim()) {
      details.push(`root: ${shortenPath(request.grantRoot, cwd)}`);
    }
    if (request.reason?.trim()) {
      details.push(sanitizeExcerpt(request.reason, 120));
    }
    return {
      title,
      detail:
        details.length > 0
          ? sanitizeExcerpt(details.join(" · "), 180)
          : undefined,
    };
  }

  const title = "Grant additional permissions";
  const details: string[] = [];
  if (request.permissions.network?.enabled) {
    details.push("network access");
  }
  const writePaths = request.permissions.fileSystem?.write ?? [];
  if (writePaths.length > 0) {
    details.push(
      `write: ${writePaths
        .slice(0, 3)
        .map((p) => shortenPath(p, cwd))
        .join(", ")}`,
    );
  }
  const readPaths = request.permissions.fileSystem?.read ?? [];
  if (readPaths.length > 0) {
    details.push(
      `read: ${readPaths
        .slice(0, 3)
        .map((p) => shortenPath(p, cwd))
        .join(", ")}`,
    );
  }
  if (request.reason?.trim()) {
    details.push(sanitizeExcerpt(request.reason, 120));
  }
  return {
    title,
    detail:
      details.length > 0
        ? sanitizeExcerpt(details.join(" · "), 180)
        : undefined,
  };
}

function extractReasoningHeadline(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#+\s*/, "")
        .replace(/\*\*/g, "")
        .trim(),
    )
    .find((line) => line.length > 0);
  if (!cleaned) return undefined;
  return sanitizeExcerpt(cleaned, 72);
}

export class CodexAppServerError extends AgentError {
  constructor(message: string, options?: { cancelled?: boolean }) {
    super(message, options);
    this.name = "CodexAppServerError";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Unknown Codex app-server failure";
}

function safeError(message: string): CodexAppServerError {
  if (/ENOENT|spawn/i.test(message)) {
    return new CodexAppServerError(
      "Codex CLI (codex) was not found on PATH. Install it via 'npm install -g @openai/codex' and run 'codex login'.",
    );
  }
  if (isAuthMessage(message)) {
    return new CodexAppServerError(
      "Codex sign-in required. Run 'codex login' in your terminal (or set OPENAI_API_KEY), then retry.",
    );
  }
  return new CodexAppServerError(
    `Codex app-server failed: ${sanitizeExcerpt(message)}`,
  );
}

type PendingRequest = {
  resolve: (value: JsonRpcMessage) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  method: string;
};

type ActiveTurnWaiter = {
  turnId?: string;
  resolve: (turn: TurnPayload) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  remainingMs: number;
  timerStartedAt: number;
};

type TurnErrorPayload = {
  message?: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
};

type TurnPayload = {
  id: string;
  status: string;
  error?: TurnErrorPayload | null;
  durationMs?: number | null;
};

type WireModel = {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{
    reasoningEffort?: string;
    description?: string;
  }>;
};

type WireThreadStartResult = {
  thread?: { id?: string };
  model?: string;
  reasoningEffort?: string | null;
  sandbox?: Record<string, unknown>;
};

type WireTokenBreakdown = {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
};

type TrackedAgentMessage = {
  text: string;
  phase: string | null;
  truncated: boolean;
};

export class CodexAppServerSession {
  private readonly cwd: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly startupTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly cancelGraceMs: number;

  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: Interface | undefined;
  private exitPromise: Promise<void> | undefined;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  private threadId: string | undefined;
  private baselineSandboxPolicy: Record<string, unknown> | undefined;
  private defaultModelId: string | undefined;
  private defaultEffort: string | undefined;
  private availableModels: CodexModelInfo[] = [];
  private availableSkills: CodexSkillInfo[] = [];
  private supportsPlanMode = false;
  private appliedCollaborationMode: "plan" | "default" = "default";
  private completedTurnCount = 0;

  // Active turn state
  private turnActive = false;
  private activeTurnThreadId: string | undefined;
  private activeTurnSteerable = false;
  private activeTurnWaiter: ActiveTurnWaiter | undefined;
  private activeModelLabel: string | undefined;
  private activeEffort: string | undefined;
  private currentApprovalHandler: ApprovalHandler | undefined;
  private currentQuestionHandler: QuestionHandler | undefined;
  private currentActivityHandler: ActivityHandler | undefined;
  private currentCancelCallback: (() => void) | undefined;
  private lastPhase: DelegationPhase = "starting";
  private lastStatusText = "Starting Codex app-server";

  private activities: string[] = [];
  private currentPlan: PlanStep[] = [];
  private currentDiff: TurnDiffSummary | undefined;
  private currentTokenUsage: TokenUsageSummary | undefined;
  private steeredNotes: string[] = [];
  private readonly agentMessages = new Map<string, TrackedAgentMessage>();
  private readonly finalAnswerTexts: string[] = [];
  private lastAgentMessageText = "";
  private activePreviewText = "";
  private readonly fileChangeItems = new Map<string, FileUpdateChange[]>();
  private readonly webSearchLabels = new Map<string, string>();
  private readonly reasoningStartTimes = new Map<string, number>();
  private readonly reasoningSummaries = new Map<string, string>();
  private readonly finalizedItems = new Set<string>();
  private approvalDepth = 0;

  constructor(cwd: string, options: CodexAppServerSessionOptions = {}) {
    this.cwd = cwd;
    this.command = options.command ?? "codex";
    // Codex only exposes `request_user_input` outside Plan mode behind this
    // under-development feature flag; without it questions never reach Pi.
    // If Codex drops the flag it only logs "ignored setting" on stderr and
    // questions silently stop arriving — re-check on Codex upgrades.
    this.args = options.args ?? [
      "app-server",
      "--stdio",
      "-c",
      "features.default_mode_request_user_input=true",
    ];
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  }

  isActive(): boolean {
    return (
      !this.closed &&
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.threadId !== undefined
    );
  }

  isRunningTurn(): boolean {
    return this.turnActive;
  }

  canSteerActiveTurn(): boolean {
    return (
      this.turnActive &&
      this.activeTurnSteerable &&
      this.activeTurnThreadId !== undefined &&
      this.activeTurnWaiter?.turnId !== undefined
    );
  }

  getDefaultModelId(): string | undefined {
    return this.defaultModelId;
  }

  getDefaultEffort(): string | undefined {
    return this.defaultEffort;
  }

  getAvailableModels(): CodexModelInfo[] {
    return [...this.availableModels];
  }

  getAvailableSkills(): CodexSkillInfo[] {
    return [...this.availableSkills];
  }

  supportsPlanCollaborationMode(): boolean {
    return this.supportsPlanMode;
  }

  hasTurns(): boolean {
    return this.completedTurnCount > 0;
  }

  findModel(modelId: string | undefined): CodexModelInfo | undefined {
    if (!modelId) return undefined;
    return this.availableModels.find(
      (entry) => entry.model === modelId || entry.id === modelId,
    );
  }

  getModelDisplayName(modelId: string | undefined): string | undefined {
    if (!modelId) return undefined;
    return this.findModel(modelId)?.displayName ?? modelId;
  }

  async ensureConnected(
    onActivity?: ActivityHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.isActive()) return;
    if (signal?.aborted) {
      throw new CodexAppServerError("Codex delegation was cancelled.", {
        cancelled: true,
      });
    }

    if (this.child || this.closed) {
      await this.close();
      this.closed = false;
    }

    const previousHandler = this.currentActivityHandler;
    if (onActivity) this.currentActivityHandler = onActivity;
    this.emit("starting", "Starting Codex app-server");

    const onAbort = () => {
      void this.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.startProcess();
      const initialized = await this.request(
        "initialize",
        {
          clientInfo: { name: "pi-codex", version: "0.1.0" },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
          },
        },
        this.startupTimeoutMs,
      );
      if (initialized.error) {
        throw this.remoteError(initialized.error);
      }

      this.notify("initialized", {});

      await this.loadModels();
      await this.loadSkills();
      await this.loadCollaborationModes();

      const started = await this.request(
        "thread/start",
        {
          cwd: this.cwd,
          ephemeral: true,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
          developerInstructions: QUESTION_DEVELOPER_INSTRUCTIONS,
        },
        this.startupTimeoutMs,
      );
      if (started.error) throw this.remoteError(started.error);

      const result = started.result as WireThreadStartResult | undefined;
      if (!result?.thread?.id) {
        throw new CodexAppServerError(
          "Codex app-server did not return a thread ID.",
        );
      }
      this.threadId = result.thread.id;
      this.appliedCollaborationMode = "default";
      this.completedTurnCount = 0;
      this.baselineSandboxPolicy = result.sandbox;
      this.defaultModelId =
        result.model ??
        this.availableModels.find((m) => m.isDefault)?.model ??
        this.availableModels[0]?.model;
      this.defaultEffort =
        result.reasoningEffort ??
        this.findModel(this.defaultModelId)?.defaultReasoningEffort;
    } catch (error) {
      await this.close();
      if (signal?.aborted) {
        throw new CodexAppServerError("Codex delegation was cancelled.", {
          cancelled: true,
        });
      }
      if (error instanceof CodexAppServerError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (onActivity) this.currentActivityHandler = previousHandler;
    }
  }

  async steerTurn(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const threadId = this.activeTurnThreadId;
    const expectedTurnId = this.activeTurnWaiter?.turnId;
    if (
      !this.turnActive ||
      !this.activeTurnSteerable ||
      !threadId ||
      !expectedTurnId
    ) {
      throw new CodexAppServerError(
        "No steerable Codex turn is currently active.",
      );
    }
    const response = await this.request(
      "turn/steer",
      {
        threadId,
        expectedTurnId,
        input: [{ type: "text", text: trimmed }],
      },
      this.startupTimeoutMs,
    );
    if (response.error) {
      throw this.remoteError(response.error);
    }
    this.steeredNotes.push(trimmed);
    this.activities.push(`↳ Steered: ${sanitizeExcerpt(trimmed, 100)}`);
    this.emit(this.lastPhase, this.lastStatusText);
  }

  async compactThread(signal?: AbortSignal): Promise<void> {
    if (!this.isActive() || !this.threadId) {
      throw new CodexAppServerError("No active Codex session to compact.");
    }
    if (this.turnActive) {
      throw new CodexAppServerError("A Codex delegation is already running.");
    }
    if (signal?.aborted) {
      throw new CodexAppServerError("Codex compaction was cancelled.", {
        cancelled: true,
      });
    }
    const response = await this.request(
      "thread/compact/start",
      { threadId: this.threadId },
      this.turnTimeoutMs,
    );
    if (response.error) {
      throw this.remoteError(response.error);
    }
  }

  async runTurn(
    task: string,
    options: RunTurnOptions,
  ): Promise<DelegationResult> {
    const requestedMode = options.collaborationMode;
    return this.executeTurnLifecycle({
      signal: options.signal,
      onApproval: options.onApproval,
      onQuestion: options.onQuestion,
      onActivity: options.onActivity,
      steerable: true,
      mode: requestedMode === "plan" ? "plan" : undefined,
      start: async () => {
        if (!this.threadId) {
          throw new CodexAppServerError("Codex thread is not initialized.");
        }
        const effectiveModelId = options.model ?? this.defaultModelId;
        const modelInfo = this.findModel(effectiveModelId);
        const effectiveEffort =
          options.effort ??
          (effectiveModelId === this.defaultModelId
            ? this.defaultEffort
            : undefined) ??
          modelInfo?.defaultReasoningEffort;

        this.activeModelLabel =
          modelInfo?.displayName ?? effectiveModelId ?? this.defaultModelId;
        this.activeEffort = effectiveEffort;
        this.activeTurnThreadId = this.threadId;

        const sandboxPolicy: Record<string, unknown> = options.readOnly
          ? { type: "readOnly", networkAccess: false }
          : (this.baselineSandboxPolicy ?? {
              type: "workspaceWrite",
              writableRoots: [this.cwd],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            });

        const input: Array<Record<string, unknown>> = [];
        if (options.skill) {
          input.push({
            type: "skill",
            name: options.skill.name,
            path: options.skill.path,
          });
        }
        input.push({
          type: "text",
          text: task || (options.skill ? `$${options.skill.name}` : ""),
        });

        const resolvedModelForMode =
          effectiveModelId ?? this.defaultModelId ?? "default";
        let collaborationModePayload: Record<string, unknown> | undefined;
        if (requestedMode === "plan") {
          collaborationModePayload = {
            mode: "plan",
            settings: {
              model: resolvedModelForMode,
              reasoning_effort: effectiveEffort ?? null,
              developer_instructions: null,
            },
          };
          this.appliedCollaborationMode = "plan";
        } else if (this.appliedCollaborationMode === "plan") {
          collaborationModePayload = {
            mode: "default",
            settings: {
              model: resolvedModelForMode,
              reasoning_effort: effectiveEffort ?? null,
              developer_instructions: QUESTION_DEVELOPER_INSTRUCTIONS,
            },
          };
          this.appliedCollaborationMode = "default";
        }

        this.emit("thinking", "Thinking");

        const started = await this.request(
          "turn/start",
          {
            threadId: this.threadId,
            input,
            model: effectiveModelId ?? null,
            effort: effectiveEffort ?? null,
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandboxPolicy,
            ...(collaborationModePayload
              ? { collaborationMode: collaborationModePayload }
              : {}),
          },
          this.startupTimeoutMs,
        );
        if (started.error) {
          throw this.remoteError(started.error);
        }
        const turnId = (started.result as { turn?: { id?: string } })?.turn?.id;
        return {
          turnId,
          modelId: effectiveModelId,
          effort: effectiveEffort,
        };
      },
    });
  }

  async runReview(options: RunReviewOptions): Promise<DelegationResult> {
    return this.executeTurnLifecycle({
      signal: options.signal,
      onApproval: async () => "decline",
      onActivity: options.onActivity,
      steerable: false,
      reviewTarget: options.target,
      start: async () => {
        const effectiveModelId = options.model ?? this.defaultModelId;
        const modelInfo = this.findModel(effectiveModelId);
        const effectiveEffort =
          options.effort ??
          (effectiveModelId === this.defaultModelId
            ? this.defaultEffort
            : undefined) ??
          modelInfo?.defaultReasoningEffort;

        this.activeModelLabel =
          modelInfo?.displayName ?? effectiveModelId ?? this.defaultModelId;
        this.activeEffort = effectiveEffort;

        this.emit("starting", "Starting isolated review thread");

        const reviewThread = await this.request(
          "thread/start",
          {
            cwd: this.cwd,
            ephemeral: true,
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: "read-only",
            ...(effectiveModelId ? { model: effectiveModelId } : {}),
            ...(effectiveEffort
              ? { config: { model_reasoning_effort: effectiveEffort } }
              : {}),
          },
          this.startupTimeoutMs,
        );
        if (reviewThread.error) {
          throw this.remoteError(reviewThread.error);
        }
        const reviewThreadId = (
          reviewThread.result as WireThreadStartResult | undefined
        )?.thread?.id;
        if (!reviewThreadId) {
          throw new CodexAppServerError(
            "Codex app-server did not create a review thread.",
          );
        }

        this.activeTurnThreadId = reviewThreadId;
        this.emit("thinking", "Reviewing code");

        const started = await this.request(
          "review/start",
          {
            threadId: reviewThreadId,
            target: options.target,
            delivery: "inline",
          },
          this.startupTimeoutMs,
        );
        if (started.error) {
          throw this.remoteError(started.error);
        }
        const turnId = (started.result as { turn?: { id?: string } })?.turn?.id;
        return {
          turnId,
          modelId: effectiveModelId,
          effort: effectiveEffort,
        };
      },
    });
  }

  private async executeTurnLifecycle(config: {
    signal?: AbortSignal;
    onApproval: ApprovalHandler;
    onQuestion?: QuestionHandler;
    onActivity?: ActivityHandler;
    steerable: boolean;
    mode?: string;
    reviewTarget?: ReviewTarget;
    start: () => Promise<{
      turnId?: string;
      modelId?: string;
      effort?: string;
    }>;
  }): Promise<DelegationResult> {
    if (this.turnActive) {
      throw new CodexAppServerError("A Codex delegation is already running.");
    }
    if (config.signal?.aborted) {
      throw new CodexAppServerError("Codex delegation was cancelled.", {
        cancelled: true,
      });
    }

    const startedAt = Date.now();
    this.turnActive = true;
    this.activeTurnThreadId = undefined;
    this.activeTurnSteerable = config.steerable;
    this.currentApprovalHandler = config.onApproval;
    this.currentQuestionHandler = config.onQuestion;
    this.currentActivityHandler = config.onActivity;
    this.activities = [];
    this.currentPlan = [];
    this.currentDiff = undefined;
    this.currentTokenUsage = undefined;
    this.steeredNotes = [];
    this.agentMessages.clear();
    this.finalAnswerTexts.length = 0;
    this.lastAgentMessageText = "";
    this.activePreviewText = "";
    this.fileChangeItems.clear();
    this.webSearchLabels.clear();
    this.reasoningStartTimes.clear();
    this.reasoningSummaries.clear();
    this.finalizedItems.clear();
    this.approvalDepth = 0;

    let cancelGraceTimer: NodeJS.Timeout | undefined;
    let cancelRequested = false;

    const triggerInterrupt = () => {
      if (cancelRequested) return;
      cancelRequested = true;
      this.emit("cancelling", "Cancelling");
      const threadId = this.activeTurnThreadId;
      const turnId = this.activeTurnWaiter?.turnId;
      if (threadId && turnId) {
        void this.request(
          "turn/interrupt",
          { threadId, turnId },
          this.cancelGraceMs,
        ).catch(() => {});
      }
      cancelGraceTimer = setTimeout(() => {
        void this.close();
      }, this.cancelGraceMs);
      cancelGraceTimer.unref();
    };

    this.currentCancelCallback = triggerInterrupt;
    config.signal?.addEventListener("abort", triggerInterrupt, { once: true });

    try {
      await this.ensureConnected(config.onActivity, config.signal);

      const turnCompletedPromise = this.createTurnWaiter();
      const { turnId, modelId, effort } = await config.start();

      if (turnId && this.activeTurnWaiter) {
        this.activeTurnWaiter.turnId = turnId;
        this.emit(this.lastPhase, this.lastStatusText);
      }

      if (cancelRequested && this.activeTurnThreadId && turnId) {
        void this.request(
          "turn/interrupt",
          { threadId: this.activeTurnThreadId, turnId },
          this.cancelGraceMs,
        ).catch(() => {});
      }

      const completedTurn = await turnCompletedPromise;
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }

      if (
        cancelRequested ||
        config.signal?.aborted ||
        completedTurn.status === "interrupted"
      ) {
        throw new CodexAppServerError("Codex delegation was cancelled.", {
          cancelled: true,
        });
      }

      if (completedTurn.status === "failed") {
        throw this.turnError(completedTurn.error);
      }

      this.emit("finished", formatTurnStatus(completedTurn.status));
      if (!config.reviewTarget) {
        this.completedTurnCount += 1;
      }

      const rawText =
        this.finalAnswerTexts.length > 0
          ? this.finalAnswerTexts.join("\n\n").trim()
          : this.lastAgentMessageText.trim();
      const anyTruncated = [...this.agentMessages.values()].some(
        (m) => m.truncated,
      );
      const text = anyTruncated
        ? `${rawText}\n\n[Codex response truncated at ${MAX_OUTPUT_CHARS} characters]`
        : rawText;

      return {
        text,
        status: completedTurn.status,
        model: this.activeModelLabel,
        modelId,
        effort,
        mode: config.mode,
        activities: [...this.activities],
        plan: [...this.currentPlan],
        diff: this.currentDiff,
        tokenUsage: this.currentTokenUsage,
        steeredNotes: [...this.steeredNotes],
        reviewTarget: config.reviewTarget,
        durationMs: completedTurn.durationMs ?? Date.now() - startedAt,
      };
    } catch (error) {
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
      this.clearTurnWaiter();
      if (cancelRequested || config.signal?.aborted) {
        throw new CodexAppServerError("Codex delegation was cancelled.", {
          cancelled: true,
        });
      }
      if (error instanceof CodexAppServerError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      config.signal?.removeEventListener("abort", triggerInterrupt);
      if (cancelGraceTimer !== undefined) clearTimeout(cancelGraceTimer);
      this.clearTurnWaiter();
      this.turnActive = false;
      this.activeTurnThreadId = undefined;
      this.activeTurnSteerable = false;
      this.currentApprovalHandler = undefined;
      this.currentQuestionHandler = undefined;
      this.currentActivityHandler = undefined;
      this.currentCancelCallback = undefined;
      this.approvalDepth = 0;
    }
  }

  async close(): Promise<void> {
    if (this.closed && !this.child) return;
    this.closed = true;

    const closeErr = new CodexAppServerError("Codex app-server closed.");
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(closeErr);
    }
    this.pending.clear();

    if (this.activeTurnWaiter) {
      const waiter = this.activeTurnWaiter;
      this.clearTurnWaiter();
      waiter.reject(closeErr);
    }

    const child = this.child;
    const exitPromise = this.exitPromise;
    this.child = undefined;
    this.exitPromise = undefined;
    this.threadId = undefined;
    this.activeTurnThreadId = undefined;
    this.baselineSandboxPolicy = undefined;
    this.availableSkills = [];
    this.supportsPlanMode = false;
    this.appliedCollaborationMode = "default";
    this.completedTurnCount = 0;
    this.lines?.close();
    this.lines = undefined;

    if (!child || child.exitCode !== null) return;

    killChildGroup(child, "SIGTERM");
    await waitForExit(exitPromise, TERM_GRACE_MS);

    if (child.exitCode === null) {
      killChildGroup(child, "SIGKILL");
      await waitForExit(exitPromise, KILL_GRACE_MS);
    }
  }

  private async loadModels(): Promise<void> {
    const collected = new Map<string, CodexModelInfo>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
      const response = await this.request(
        "model/list",
        {
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        },
        this.startupTimeoutMs,
      );
      if (response.error) throw this.remoteError(response.error);
      const result = response.result as
        | { data?: WireModel[]; nextCursor?: string | null }
        | undefined;
      for (const item of result?.data ?? []) {
        if (item.hidden) continue;
        const model = item.model ?? item.id;
        if (!model) continue;
        const efforts: CodexReasoningEffortOption[] = (
          item.supportedReasoningEfforts ?? []
        )
          .filter(
            (opt): opt is { reasoningEffort: string; description?: string } =>
              typeof opt.reasoningEffort === "string" &&
              opt.reasoningEffort.length > 0,
          )
          .map((opt) => ({
            effort: opt.reasoningEffort,
            description: opt.description ?? "",
          }));
        collected.set(model, {
          id: item.id ?? model,
          model,
          displayName: item.displayName ?? model,
          isDefault: Boolean(item.isDefault),
          defaultReasoningEffort: item.defaultReasoningEffort,
          supportedReasoningEfforts: efforts,
        });
      }
      cursor = result?.nextCursor ?? null;
      if (!cursor) break;
    }
    this.availableModels = [...collected.values()];
  }

  private async loadSkills(): Promise<void> {
    try {
      const response = await this.request(
        "skills/list",
        { cwds: [this.cwd] },
        this.startupTimeoutMs,
      );
      if (response.error) {
        this.availableSkills = [];
        return;
      }
      const entries = (
        response.result as
          | {
              data?: Array<{
                skills?: Array<{
                  name?: unknown;
                  path?: unknown;
                  description?: unknown;
                  shortDescription?: unknown;
                  enabled?: unknown;
                  scope?: unknown;
                  interface?: { shortDescription?: unknown } | null;
                }>;
              }>;
            }
          | undefined
      )?.data;
      const seen = new Map<string, CodexSkillInfo>();
      for (const group of entries ?? []) {
        for (const raw of group.skills ?? []) {
          if (raw.enabled === false) continue;
          const name = typeof raw.name === "string" ? raw.name.trim() : "";
          const path = typeof raw.path === "string" ? raw.path.trim() : "";
          if (!name || !path || seen.has(name)) continue;
          const descRaw =
            (typeof raw.interface?.shortDescription === "string" &&
              raw.interface.shortDescription.trim()) ||
            (typeof raw.shortDescription === "string" &&
              raw.shortDescription.trim()) ||
            (typeof raw.description === "string" && raw.description.trim()) ||
            "";
          seen.set(name, {
            name,
            path,
            description: descRaw ? sanitizeExcerpt(descRaw, 160) : "",
            scope: typeof raw.scope === "string" ? raw.scope : "user",
          });
        }
      }
      this.availableSkills = [...seen.values()];
    } catch {
      this.availableSkills = [];
    }
  }

  private async loadCollaborationModes(): Promise<void> {
    try {
      const response = await this.request(
        "collaborationMode/list",
        {},
        this.startupTimeoutMs,
      );
      if (response.error) {
        this.supportsPlanMode = false;
        return;
      }
      const presets = (
        response.result as
          | { data?: Array<{ mode?: unknown; name?: unknown }> }
          | undefined
      )?.data;
      this.supportsPlanMode = (presets ?? []).some(
        (preset) =>
          preset.mode === "plan" ||
          (typeof preset.name === "string" &&
            preset.name.trim().toLowerCase() === "plan"),
      );
    } catch {
      this.supportsPlanMode = false;
    }
  }

  private createTurnWaiter(): Promise<TurnPayload> {
    return new Promise<TurnPayload>((resolve, reject) => {
      const waiter: ActiveTurnWaiter = {
        resolve,
        reject,
        remainingMs: this.turnTimeoutMs,
        timerStartedAt: Date.now(),
      };
      waiter.timer = setTimeout(() => {
        if (this.activeTurnWaiter === waiter) {
          this.activeTurnWaiter = undefined;
        }
        reject(new CodexAppServerError("Codex turn timed out."));
      }, this.turnTimeoutMs);
      waiter.timer.unref();
      this.activeTurnWaiter = waiter;
    });
  }

  private clearTurnWaiter(): void {
    const waiter = this.activeTurnWaiter;
    if (!waiter) return;
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    this.activeTurnWaiter = undefined;
  }

  private pauseTurnTimer(): void {
    this.approvalDepth += 1;
    if (this.approvalDepth !== 1) return;
    const waiter = this.activeTurnWaiter;
    if (!waiter || waiter.timer === undefined) return;
    clearTimeout(waiter.timer);
    waiter.timer = undefined;
    const elapsed = Date.now() - waiter.timerStartedAt;
    waiter.remainingMs = Math.max(1_000, waiter.remainingMs - elapsed);
  }

  private resumeTurnTimer(): void {
    this.approvalDepth = Math.max(0, this.approvalDepth - 1);
    if (this.approvalDepth !== 0) return;
    const waiter = this.activeTurnWaiter;
    if (!waiter || waiter.timer !== undefined) return;
    waiter.timerStartedAt = Date.now();
    waiter.timer = setTimeout(() => {
      if (this.activeTurnWaiter === waiter) {
        this.activeTurnWaiter = undefined;
      }
      waiter.reject(new CodexAppServerError("Codex turn timed out."));
    }, waiter.remainingMs);
    waiter.timer.unref();
  }

  private startProcess(): void {
    if (this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: { ...process.env },
      });
    } catch (error) {
      throw safeError(errorMessage(error));
    }

    this.child = child;
    this.exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });

    // Drain stderr so child never blocks on a full pipe buffer.
    child.stderr.resume();

    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.receive(line));
    child.on("error", (error) => {
      this.threadId = undefined;
      this.failAll(safeError(error.message));
    });
    child.on("close", () => {
      this.threadId = undefined;
      this.child = undefined;
      this.failAll(
        new CodexAppServerError(
          "Codex app-server process exited unexpectedly.",
        ),
      );
    });
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonRpcMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      message = parsed as JsonRpcMessage;
    } catch {
      this.failAll(
        new CodexAppServerError("Codex app-server sent malformed JSON."),
      );
      return;
    }

    // Response to a client-initiated request
    if (
      typeof message.id === "number" &&
      ("result" in message || "error" in message) &&
      typeof message.method !== "string"
    ) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }

    // Server-initiated request (has both method and id)
    if (
      typeof message.method === "string" &&
      (typeof message.id === "number" || typeof message.id === "string")
    ) {
      void this.handleServerRequest(message.id, message.method, message.params);
      return;
    }

    // Server notification
    if (typeof message.method === "string") {
      this.handleNotification(message.method, message.params);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    const record =
      params && typeof params === "object"
        ? (params as Record<string, unknown>)
        : {};

    if (method === "item/commandExecution/requestApproval") {
      const networkCtx = record.networkApprovalContext as
        | { host?: string }
        | null
        | undefined;
      const request: ApprovalRequest = {
        kind: "commandExecution",
        itemId: String(record.itemId ?? ""),
        command: typeof record.command === "string" ? record.command : null,
        cwd: typeof record.cwd === "string" ? record.cwd : null,
        reason: typeof record.reason === "string" ? record.reason : null,
        networkHost: networkCtx?.host ?? null,
      };
      const decision = await this.askApproval(request);
      this.respond(id, { decision });
      if (decision === "cancel") {
        this.currentCancelCallback?.();
      }
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      const itemId = String(record.itemId ?? "");
      const request: ApprovalRequest = {
        kind: "fileChange",
        itemId,
        reason: typeof record.reason === "string" ? record.reason : null,
        grantRoot:
          typeof record.grantRoot === "string" ? record.grantRoot : null,
        changes: this.fileChangeItems.get(itemId) ?? [],
      };
      const decision = await this.askApproval(request);
      this.respond(id, { decision });
      if (decision === "cancel") {
        this.currentCancelCallback?.();
      }
      return;
    }

    if (method === "item/permissions/requestApproval") {
      const requestedPermissions = (record.permissions ??
        {}) as PermissionProfile;
      const request: ApprovalRequest = {
        kind: "permissions",
        itemId: String(record.itemId ?? ""),
        cwd: typeof record.cwd === "string" ? record.cwd : null,
        reason: typeof record.reason === "string" ? record.reason : null,
        permissions: requestedPermissions,
      };
      const decision = await this.askApproval(request);
      if (decision === "accept" || decision === "acceptForSession") {
        const granted: Record<string, unknown> = {};
        if (requestedPermissions.network) {
          granted.network = requestedPermissions.network;
        }
        if (requestedPermissions.fileSystem) {
          granted.fileSystem = requestedPermissions.fileSystem;
        }
        this.respond(id, {
          permissions: granted,
          scope: decision === "acceptForSession" ? "session" : "turn",
        });
      } else {
        this.respond(id, { permissions: {}, scope: "turn" });
        if (decision === "cancel") {
          this.currentCancelCallback?.();
        }
      }
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      this.respond(id, { action: "decline", content: null, _meta: null });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const questions = parseUserInputQuestions(record.questions);
      const answers = await this.askQuestions(questions);
      for (const question of questions) {
        answers[question.id] ??= NO_USER_ANSWER;
      }
      this.respond(id, {
        answers: Object.fromEntries(
          Object.entries(answers).map(([questionId, answer]) => [
            questionId,
            { answers: [answer] },
          ]),
        ),
      });
      return;
    }

    this.respondError(id, -32601, `Method not supported: ${method}`);
  }

  private async askQuestions(
    questions: CodexQuestion[],
  ): Promise<Record<string, string>> {
    if (questions.length === 0 || !this.currentQuestionHandler) return {};
    const previousPhase = this.lastPhase;
    const previousText = this.lastStatusText;
    this.emit("question", "Waiting for your answers");
    this.pauseTurnTimer();
    try {
      const answers = await this.currentQuestionHandler(questions);
      return (
        answers ??
        Object.fromEntries(questions.map(({ id }) => [id, DISMISSED_ANSWER]))
      );
    } catch {
      return {};
    } finally {
      this.emit(previousPhase, previousText);
      this.resumeTurnTimer();
    }
  }

  private async askApproval(
    request: ApprovalRequest,
  ): Promise<ApprovalDecision> {
    const { title } = formatApprovalDetails(request, this.cwd);
    this.emit("permission", title);
    this.pauseTurnTimer();
    let decision: ApprovalDecision = "decline";
    try {
      if (this.currentApprovalHandler) {
        decision = await this.currentApprovalHandler(request);
      }
    } catch {
      decision = "decline";
    } finally {
      this.resumeTurnTimer();
    }
    return decision;
  }

  private handleNotification(method: string, params: unknown): void {
    const record =
      params && typeof params === "object"
        ? (params as Record<string, unknown>)
        : {};

    if (
      typeof record.threadId === "string" &&
      this.activeTurnThreadId &&
      record.threadId !== this.activeTurnThreadId
    ) {
      return;
    }

    if (method === "turn/completed") {
      const turn = record.turn as TurnPayload | undefined;
      if (!turn || !this.activeTurnWaiter) return;
      if (
        this.activeTurnWaiter.turnId &&
        turn.id &&
        this.activeTurnWaiter.turnId !== turn.id
      ) {
        return;
      }
      const waiter = this.activeTurnWaiter;
      this.clearTurnWaiter();
      waiter.resolve(turn);
      return;
    }

    if (method === "turn/plan/updated") {
      const rawPlan = Array.isArray(record.plan) ? record.plan : [];
      const nextPlan: PlanStep[] = [];
      for (const entry of rawPlan) {
        if (!entry || typeof entry !== "object") continue;
        const stepObj = entry as { step?: unknown; status?: unknown };
        if (typeof stepObj.step !== "string" || !stepObj.step.trim()) continue;
        const status: PlanStepStatus =
          stepObj.status === "completed" || stepObj.status === "inProgress"
            ? stepObj.status
            : "pending";
        nextPlan.push({
          step: sanitizeExcerpt(stepObj.step, 100),
          status,
        });
      }
      this.currentPlan = nextPlan;
      this.emit(this.lastPhase, this.lastStatusText);
      return;
    }

    if (method === "turn/diff/updated") {
      if (typeof record.diff === "string") {
        this.currentDiff = parseUnifiedDiffSummary(record.diff);
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const tokenUsage = record.tokenUsage as
        | { last?: WireTokenBreakdown; total?: WireTokenBreakdown }
        | undefined;
      const breakdown = tokenUsage?.last ?? tokenUsage?.total;
      if (breakdown && typeof breakdown.totalTokens === "number") {
        this.currentTokenUsage = {
          totalTokens: breakdown.totalTokens,
          inputTokens: breakdown.inputTokens ?? 0,
          cachedInputTokens: breakdown.cachedInputTokens ?? 0,
          outputTokens: breakdown.outputTokens ?? 0,
          reasoningOutputTokens: breakdown.reasoningOutputTokens ?? 0,
        };
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const itemId = String(record.itemId ?? "reasoning");
      const delta = typeof record.delta === "string" ? record.delta : "";
      if (!this.reasoningStartTimes.has(itemId)) {
        this.reasoningStartTimes.set(itemId, Date.now());
      }
      const next = (this.reasoningSummaries.get(itemId) ?? "") + delta;
      this.reasoningSummaries.set(itemId, next);
      const headline = extractReasoningHeadline(next);
      this.emit("thinking", headline ? `Thinking: ${headline}` : "Thinking");
      return;
    }

    if (method === "item/agentMessage/delta") {
      const itemId = String(record.itemId ?? "message");
      const delta = typeof record.delta === "string" ? record.delta : "";
      let tracked = this.agentMessages.get(itemId);
      if (!tracked) {
        tracked = { text: "", phase: null, truncated: false };
        this.agentMessages.set(itemId, tracked);
      }
      if (tracked.text.length + delta.length > MAX_OUTPUT_CHARS) {
        tracked.text += delta.slice(0, MAX_OUTPUT_CHARS - tracked.text.length);
        tracked.truncated = true;
      } else {
        tracked.text += delta;
      }
      this.activePreviewText = tracked.text;
      this.emit(
        "message",
        tracked.phase === "commentary" ? "Working" : "Responding",
      );
      return;
    }

    if (method === "item/fileChange/patchUpdated") {
      const itemId = String(record.itemId ?? "");
      const changes = Array.isArray(record.changes)
        ? (record.changes as FileUpdateChange[])
        : undefined;
      if (itemId && changes) {
        this.fileChangeItems.set(itemId, changes);
      }
      return;
    }

    if (method === "item/started") {
      const item = record.item as Record<string, unknown> | undefined;
      if (!item || typeof item.type !== "string") return;
      const itemId = String(item.id ?? "");

      if (item.type === "enteredReviewMode") {
        this.emit("thinking", "Reviewing code");
        return;
      }

      if (item.type === "reasoning") {
        if (itemId && !this.reasoningStartTimes.has(itemId)) {
          this.reasoningStartTimes.set(itemId, Date.now());
        }
        this.emit("thinking", "Thinking");
        return;
      }

      if (item.type === "agentMessage") {
        const text = typeof item.text === "string" ? item.text : "";
        const phase = typeof item.phase === "string" ? item.phase : null;
        if (itemId) {
          this.agentMessages.set(itemId, {
            text,
            phase,
            truncated: false,
          });
        }
        if (text) {
          this.activePreviewText = text;
        }
        return;
      }

      if (item.type === "commandExecution") {
        const cmd =
          typeof item.command === "string"
            ? sanitizeExcerpt(item.command, 88)
            : "command";
        this.emit("tool", `Running: $ ${cmd}`);
        return;
      }

      if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes)
          ? (item.changes as FileUpdateChange[])
          : [];
        if (itemId) {
          this.fileChangeItems.set(itemId, changes);
        }
        const summary = formatFileChangesSummary(changes, this.cwd);
        this.emit(
          "tool",
          summary ? `Editing: ${summary}` : "Applying file changes",
        );
        return;
      }

      if (item.type === "mcpToolCall") {
        const label = sanitizeExcerpt(
          `${String(item.server ?? "mcp")}/${String(item.tool ?? "tool")}`,
          88,
        );
        this.emit("tool", `Running: ${label}`);
        return;
      }

      if (item.type === "webSearch") {
        const label = describeWebSearch(item);
        if (itemId && label) {
          this.webSearchLabels.set(itemId, label);
        }
        this.emit("tool", label ? `Searching: ${label}` : "Searching web");
        return;
      }

      if (item.type === "collabAgentToolCall") {
        const label = sanitizeExcerpt(String(item.tool ?? "sub-agent"), 88);
        this.emit("tool", `Running: ${label}`);
        return;
      }
      return;
    }

    if (method === "item/completed") {
      const item = record.item as Record<string, unknown> | undefined;
      if (!item || typeof item.type !== "string") return;
      const itemId = String(item.id ?? "");
      if (itemId && this.finalizedItems.has(itemId)) return;
      if (itemId) this.finalizedItems.add(itemId);

      if (item.type === "exitedReviewMode") {
        const reviewText = typeof item.review === "string" ? item.review : "";
        if (reviewText.trim()) {
          const bounded =
            reviewText.length > MAX_OUTPUT_CHARS
              ? reviewText.slice(0, MAX_OUTPUT_CHARS)
              : reviewText;
          this.finalAnswerTexts.push(bounded);
          this.lastAgentMessageText = bounded;
          this.activePreviewText = bounded;
          this.emit("message", "Responding");
        }
        return;
      }

      if (item.type === "reasoning") {
        const startedMs =
          (typeof item.startedAtMs === "number"
            ? item.startedAtMs
            : undefined) ?? this.reasoningStartTimes.get(itemId);
        const completedMs =
          typeof item.completedAtMs === "number"
            ? item.completedAtMs
            : Date.now();
        const seconds =
          startedMs !== undefined
            ? `${Math.max(0.1, (completedMs - startedMs) / 1000).toFixed(1)}s`
            : undefined;
        const summaryParts = Array.isArray(item.summary)
          ? item.summary.filter((s): s is string => typeof s === "string")
          : [];
        const combinedSummary =
          summaryParts.join("\n") ||
          (itemId ? (this.reasoningSummaries.get(itemId) ?? "") : "");
        const headline = extractReasoningHeadline(combinedSummary);
        const base = seconds ? `○ Thought for ${seconds}` : "○ Thought";
        this.activities.push(headline ? `${base} — ${headline}` : base);
        this.emit("thinking", headline ? `Thought: ${headline}` : "Thinking");
        return;
      }

      if (item.type === "agentMessage") {
        const tracked = itemId ? this.agentMessages.get(itemId) : undefined;
        const rawText =
          typeof item.text === "string" && item.text.length > 0
            ? item.text
            : (tracked?.text ?? "");
        const text =
          rawText.length > MAX_OUTPUT_CHARS
            ? rawText.slice(0, MAX_OUTPUT_CHARS)
            : rawText;
        const phase =
          typeof item.phase === "string"
            ? item.phase
            : (tracked?.phase ?? null);

        if (text.trim()) {
          this.lastAgentMessageText = text;
          this.activePreviewText = text;
          if (phase === "commentary") {
            this.activities.push(`\uf075 ${sanitizeExcerpt(text, 100)}`);
            // The finished commentary now lives in the step list; keeping it
            // as the preview too would render the same line twice.
            this.activePreviewText = "";
            this.emit("message", "Working");
          } else if (phase === "final_answer") {
            this.finalAnswerTexts.push(text);
            this.emit("message", "Responding");
          } else {
            this.emit("message", "Responding");
          }
        }
        return;
      }

      if (item.type === "commandExecution") {
        const cmd =
          typeof item.command === "string"
            ? sanitizeExcerpt(item.command, 88)
            : "command";
        const status = String(item.status ?? "completed");
        const failed =
          status === "failed" ||
          status === "declined" ||
          (typeof item.exitCode === "number" && item.exitCode !== 0);
        const verb =
          status === "declined" ? "Declined" : failed ? "Failed" : "Completed";
        this.activities.push(`● ${verb} ($ ${cmd})`);
        this.emit("tool", `${verb}: $ ${cmd}`);
        return;
      }

      if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes)
          ? (item.changes as FileUpdateChange[])
          : (this.fileChangeItems.get(itemId) ?? []);
        const summary =
          formatFileChangesSummary(changes, this.cwd) ?? "file changes";
        const status = String(item.status ?? "completed");
        const verb =
          status === "declined"
            ? "Declined"
            : status === "failed"
              ? "Failed"
              : "Edited";
        this.activities.push(`● ${verb} (${summary})`);
        this.emit("tool", `${verb}: ${summary}`);
        return;
      }

      if (item.type === "mcpToolCall") {
        const label = sanitizeExcerpt(
          `${String(item.server ?? "mcp")}/${String(item.tool ?? "tool")}`,
          88,
        );
        const status = String(item.status ?? "completed");
        const verb = status === "failed" ? "Failed" : "Completed";
        this.activities.push(`● ${verb} (${label})`);
        this.emit("tool", `${verb}: ${label}`);
        return;
      }

      if (item.type === "webSearch") {
        const label =
          describeWebSearch(item) ??
          (itemId ? this.webSearchLabels.get(itemId) : undefined);
        this.activities.push(
          label ? `● Searched (${label})` : "● Searched web",
        );
        this.emit("tool", label ? `Searched: ${label}` : "Searched web");
        return;
      }

      if (item.type === "imageView") {
        const filePath =
          typeof item.path === "string"
            ? shortenPath(item.path, this.cwd)
            : "image";
        this.activities.push(`● Viewed (${sanitizeExcerpt(filePath, 88)})`);
        return;
      }

      if (item.type === "collabAgentToolCall") {
        const label = sanitizeExcerpt(String(item.tool ?? "sub-agent"), 88);
        const status = String(item.status ?? "completed");
        const verb = status === "failed" ? "Failed" : "Completed";
        this.activities.push(`● ${verb} (${label})`);
        this.emit("tool", `${verb}: ${label}`);
      }
    }
  }

  private emit(phase: DelegationPhase, text: string): void {
    this.lastPhase = phase;
    this.lastStatusText = text;
    const preview =
      this.activePreviewText.length > 0
        ? this.activePreviewText.slice(-STREAM_PREVIEW_CHARS)
        : undefined;
    this.currentActivityHandler?.({
      phase,
      text,
      model: this.activeModelLabel,
      effort: this.activeEffort,
      activities: [...this.activities],
      plan: [...this.currentPlan],
      preview,
      steerable: this.canSteerActiveTurn(),
      tokenUsage: this.currentTokenUsage,
    });
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<JsonRpcMessage> {
    if (!this.child || this.closed) {
      return Promise.reject(
        new CodexAppServerError("Codex app-server is not running."),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const waiter: PendingRequest = {
        resolve,
        reject,
        method,
      };
      waiter.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CodexAppServerError(
            `Codex app-server timed out during ${method}.`,
          ),
        );
      }, timeoutMs);
      waiter.timer.unref();
      this.pending.set(id, waiter);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: "2.0", method, params });
  }

  private respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  private respondError(
    id: number | string,
    code: number,
    message: string,
  ): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private write(message: JsonRpcMessage): void {
    if (!this.child || this.closed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private remoteError(error: unknown): CodexAppServerError {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "unknown";
    const message =
      error && typeof error === "object" && "message" in error
        ? String(error.message)
        : "request failed";
    if (isAuthMessage(message)) {
      return new CodexAppServerError(
        "Codex sign-in required. Run 'codex login' in your terminal (or set OPENAI_API_KEY), then retry.",
      );
    }
    return new CodexAppServerError(
      `Codex app-server request failed (${code}): ${sanitizeExcerpt(message)}`,
    );
  }

  private turnError(
    error: TurnErrorPayload | null | undefined,
  ): CodexAppServerError {
    const message = error?.message ?? "Codex turn failed.";
    if (error?.codexErrorInfo === "unauthorized" || isAuthMessage(message)) {
      return new CodexAppServerError(
        "Codex sign-in required. Run 'codex login' in your terminal (or set OPENAI_API_KEY), then retry.",
      );
    }
    return new CodexAppServerError(
      `Codex turn failed: ${sanitizeExcerpt(message, 160)}`,
    );
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    if (this.activeTurnWaiter) {
      const waiter = this.activeTurnWaiter;
      this.clearTurnWaiter();
      waiter.reject(error);
    }
  }
}
