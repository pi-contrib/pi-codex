import {
  type AgentCommand,
  type AgentQuestion,
  type AgentSettingOption,
  type BaseToolParams,
  collectAgentQuestions,
  createAgentExtension,
  type DelegationContext,
  formatModelBadge,
  type HeaderBadge,
  promptPermissionSelect,
  type RunTurnRequest,
} from "@pi-contrib/pi-agent";
import { Type } from "typebox";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  CodexAppServerSession,
  type CodexAppServerSessionOptions,
  type CodexQuestion,
  type CodexTurnSkillInput,
  formatApprovalDetails,
  formatTurnStatus,
} from "./app-server-client.ts";

export const CUSTOM_MESSAGE_TYPE = "codex-delegation";

const DEFAULT_VALUE = "default";
const CODEX_SKIP_ANSWER = "No preference, use your recommendation.";
const CODEX_FINISH_ANSWER =
  "Not answered: the user finished the questions early; use your recommendation.";
const CODEX_SECRET_WARNING =
  "Codex marked this as secret, but option selection will be visible on screen.";

const APPROVAL_CHOICES: ReadonlyArray<{
  label: string;
  decision: ApprovalDecision;
}> = [
  { label: "Allow once", decision: "accept" },
  { label: "Allow for session", decision: "acceptForSession" },
  { label: "Decline", decision: "decline" },
  { label: "Cancel turn", decision: "cancel" },
];

type CodexState = {
  readOnly: boolean;
  preferredModelId?: string;
  preferredEffort?: string;
  warnedUnavailableModel?: string;
  shareContext: boolean;
};

type CodexToolParams = BaseToolParams & {
  effort?: string;
  mode?: "plan";
};

type CodexSlashOverride =
  | { kind: "plan" }
  | { kind: "skill"; skill: CodexTurnSkillInput };

function isCodexSlashOverride(value: unknown): value is CodexSlashOverride {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "plan" || kind === "skill";
}

/** Map a Codex `request_user_input` question onto `@pi-contrib/pi-agent`'s question shape. */
export function toAgentQuestion(item: CodexQuestion): AgentQuestion {
  return {
    id: item.id,
    question: item.question,
    header: item.header || undefined,
    options: item.options.map((option) => ({
      label: option.label,
      description: option.description || undefined,
    })),
    allowOther: item.isOther,
    secret: item.isSecret,
    warning:
      item.isSecret && item.options.length > 0
        ? CODEX_SECRET_WARNING
        : undefined,
  };
}

/**
 * Ask Codex's `request_user_input` questions through `@pi-contrib/pi-agent`
 * (`AskPanel` in TUI, plain dialogs in RPC). Returns answers keyed by id; `{}`
 * when there is no UI; `undefined` when dismissed/aborted.
 */
export async function collectQuestionAnswers(
  questions: CodexQuestion[],
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<Record<string, string> | undefined> {
  if (signal?.aborted) return undefined;
  if (!ctx.hasUI || questions.length === 0) return {};
  const collected = await collectAgentQuestions(
    questions.map(toAgentQuestion),
    ctx,
    {
      agentName: "Codex",
      signal,
      skipAnswer: CODEX_SKIP_ANSWER,
      finishLabel: "Finish questions",
      finishAnswer: CODEX_FINISH_ANSWER,
    },
  );
  if (!collected || signal?.aborted) return undefined;
  return collected.answersById;
}

async function handleApprovalPrompt(
  request: ApprovalRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
  readOnly: boolean,
): Promise<ApprovalDecision> {
  const { title, detail } = formatApprovalDetails(request, ctx.cwd);
  return promptPermissionSelect(ctx, {
    title: `Codex approval: ${title}`,
    detail,
    choices: APPROVAL_CHOICES,
    signal,
    readOnly,
    onAborted: "cancel",
    onDenied: "decline",
  });
}

function resolveEffectiveEffort(
  session: CodexAppServerSession,
  modelId: string | undefined,
  preferredEffort: string | undefined,
  overrideEffort: string | undefined,
): string | undefined {
  if (overrideEffort) return overrideEffort;
  const modelInfo = session.findModel(modelId ?? session.getDefaultModelId());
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
}

function defaultLabel(name: string | undefined): string {
  return name ? `Default (${name})` : "Default";
}

function buildModelOptions(
  session: CodexAppServerSession,
): AgentSettingOption[] {
  return [
    {
      value: DEFAULT_VALUE,
      label: defaultLabel(
        session.getModelDisplayName(session.getDefaultModelId()),
      ),
      description: "Follow Codex CLI's default model",
    },
    ...session.getAvailableModels().map((model) => ({
      value: model.model,
      label: model.displayName,
      description: model.model,
    })),
  ];
}

function buildEffortOptions(
  session: CodexAppServerSession,
  modelId: string | undefined,
): AgentSettingOption[] {
  const selected = session.findModel(modelId ?? session.getDefaultModelId());
  const seen = new Map<string, string | undefined>();
  for (const model of selected ? [selected] : session.getAvailableModels()) {
    for (const option of model.supportedReasoningEfforts) {
      if (!seen.has(option.effort)) {
        seen.set(option.effort, option.description || undefined);
      }
    }
  }
  const fallback =
    selected?.defaultReasoningEffort ?? session.getDefaultEffort();
  return [
    {
      value: DEFAULT_VALUE,
      label: defaultLabel(fallback),
      description: "Follow the selected model's default reasoning effort.",
    },
    ...[...seen.entries()].map(([effort, description]) => ({
      value: effort,
      label: effort,
      description,
    })),
  ];
}

async function resolveModel({
  session,
  state,
  params,
  ctx,
  signal,
  onActivity,
}: Pick<
  RunTurnRequest<CodexAppServerSession, CodexState, CodexToolParams>,
  "session" | "state" | "params" | "ctx" | "signal" | "onActivity"
>): Promise<string | undefined> {
  if (params?.model !== undefined) return params.model;
  const saved = state.preferredModelId;
  if (!saved) return undefined;
  await session.ensureConnected(onActivity, signal);
  if (session.getAvailableModels().length === 0 || session.findModel(saved))
    return saved;
  if (state.warnedUnavailableModel !== saved) {
    ctx.ui.notify(
      `Saved Codex model "${saved}" is unavailable; using default.`,
      "warning",
    );
    state.warnedUnavailableModel = saved;
  }
  return undefined;
}

export type CodexExtensionOptions = CodexAppServerSessionOptions & {
  settingsPath?: string | false;
};

export function createCodexExtension({
  settingsPath,
  ...sessionOptions
}: CodexExtensionOptions = {}) {
  const extraParameters = {
    effort: Type.Optional(
      Type.String({
        description:
          "Optional single-turn reasoning effort override (e.g. low, medium, high, xhigh).",
      }),
    ),
    mode: Type.Optional(
      Type.Literal("plan", {
        description:
          "Optional single-turn collaboration mode ('plan' explores and returns a plan without mutating sticky session state).",
      }),
    ),
  };

  return createAgentExtension<
    CodexAppServerSession,
    CodexState,
    typeof extraParameters,
    CodexToolParams
  >({
    name: "Codex",
    commandName: "codex",
    commandDescription:
      "Delegate a task or code review to the Codex CLI agent (codex)",
    customMessageType: CUSTOM_MESSAGE_TYPE,
    contextTagName: "codex_delegation",
    tool: {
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
      taskDescription:
        "The task to delegate to the Codex CLI agent (codex). Required unless 'review' is specified.",
      modelDescription:
        "Optional single-turn Codex model ID override (does not change the session's sticky model).",
      readOnlyDescription:
        "Enforce an offline read-only sandbox and auto-decline approval prompts for this call. Recommended for read-only reviews.",
      newSessionDescription:
        "Reset the warm Codex thread before running this task.",
      contextDescription:
        "Share the recent Pi conversation with Codex as background (bounded and redacted). Defaults to the sticky /codex context setting.",
      extraParameters,
      formatCallBadges(args) {
        const badges: HeaderBadge[] = [];
        const badge = formatModelBadge(args.model, args.effort);
        if (badge) badges.push({ text: badge, color: "text" });
        if (args.review) {
          badges.push({
            text: `[review: ${args.review.target}]`,
            color: "muted",
          });
        }
        if (args.mode === "plan" && !args.review) {
          badges.push({ text: "[plan]", color: "muted" });
        }
        if (args.readOnly || args.review) {
          badges.push({ text: "[read-only]", color: "muted" });
        }
        if (args.newSession) {
          badges.push({ text: "[new session]", color: "muted" });
        }
        if (args.context && !args.review) {
          badges.push({ text: "[+context]", color: "muted" });
        }
        return badges;
      },
    },
    createInitialState: () => ({
      readOnly: false,
      preferredModelId: undefined,
      preferredEffort: undefined,
      shareContext: false,
    }),
    createSession: (cwd) => new CodexAppServerSession(cwd, sessionOptions),
    formatStatus: formatTurnStatus,
    steering: {
      promptTitle: "Steer Codex:",
      placeholder: "Course-correct active turn...",
    },
    getInitialPanelMeta(session, state, slashOverride) {
      const effectiveModel = state.preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        state.preferredEffort,
        undefined,
      );
      const isPlan =
        isCodexSlashOverride(slashOverride) && slashOverride.kind === "plan";
      return {
        startingText: "Starting Codex app-server",
        model: session.getModelDisplayName(
          effectiveModel ?? session.getDefaultModelId(),
        ),
        effort: effectiveEffort,
        modeBadge: isPlan ? "[plan]" : undefined,
        readOnly: state.readOnly,
      };
    },
    commands: {
      getBuiltinCommands({ activeSession }) {
        // Show /compact in Commands... only when an active thread already has turns,
        // while keeping it dispatchable inline when idle (`activeSession === undefined`)
        // so `/codex /compact` notifies instead of sending "/compact" as a prompt.
        if (activeSession && !activeSession.hasTurns()) {
          return [];
        }
        return [
          {
            name: "compact",
            description: "Compact the active Codex thread history",
            input: "none",
            skipContext: true,
            async run(api) {
              const current = api.getActiveSession();
              if (!api.wasSessionActive || !current?.hasTurns()) {
                api.ctx.ui.notify(
                  "No active Codex session to compact.",
                  "info",
                );
                return "done";
              }
              await current.compactThread(api.ctx.signal);
              api.ctx.ui.notify("Codex session compacted.", "info");
              return "done";
            },
          },
        ];
      },
      getDiscoveredCommands(session) {
        const discovered: AgentCommand<CodexAppServerSession, CodexState>[] =
          [];
        if (session.supportsPlanCollaborationMode()) {
          discovered.push({
            name: "plan",
            description: "Explore and produce a plan for a task (one-shot)",
            argumentHint: "<task>",
            group: "builtin",
            input: "required",
            async run(api, args) {
              await api.runSlashTask(args, {
                slashOverride: { kind: "plan" } satisfies CodexSlashOverride,
              });
            },
          });
        }
        for (const skill of session.getAvailableSkills()) {
          discovered.push({
            name: skill.name,
            prefix: "$",
            description: skill.description || undefined,
            argumentHint: "[instructions]",
            input: "optional",
            async run(api, args) {
              const prompt = args ? `$${skill.name} ${args}` : `$${skill.name}`;
              await api.runSlashTask(prompt, {
                slashOverride: {
                  kind: "skill",
                  skill: { name: skill.name, path: skill.path },
                } satisfies CodexSlashOverride,
              });
            },
          });
        }
        return discovered;
      },
    },
    delegatePromptTitle: (state) =>
      state.readOnly
        ? "Delegate read-only task to Codex:"
        : "Delegate task to Codex:",
    describeStatus({ activeSession, lastKnownSession, state }) {
      const known = activeSession ?? lastKnownSession;
      const activeModelId =
        state.preferredModelId ?? known?.getDefaultModelId();
      const activeModelName = known
        ? known.getModelDisplayName(activeModelId)
        : activeModelId;
      const activeEffort =
        state.preferredEffort ??
        (known
          ? (known.findModel(activeModelId)?.defaultReasoningEffort ??
            known.getDefaultEffort())
          : undefined);
      return [
        "Codex",
        formatModelBadge(activeModelName, activeEffort),
        state.readOnly ? "Read-only" : "Ask",
        state.shareContext ? "+Pi context" : undefined,
        activeSession ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · ");
    },
    async runTurn({
      session,
      state,
      prompt,
      source,
      params,
      slashOverride,
      ctx,
      signal,
      onActivity,
    }) {
      const requestedReadOnly =
        source === "tool"
          ? (params?.readOnly ?? state.readOnly)
          : state.readOnly;
      const readOnly = requestedReadOnly || !ctx.hasUI;
      const effectiveModel = await resolveModel({
        session,
        state,
        params,
        ctx,
        signal,
        onActivity,
      });
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        state.preferredEffort,
        params?.effort,
      );
      const override = isCodexSlashOverride(slashOverride)
        ? slashOverride
        : undefined;
      const isPlan =
        (source === "tool" && params?.mode === "plan") ||
        override?.kind === "plan";
      const result = await session.runTurn(prompt, {
        model: effectiveModel,
        effort: effectiveEffort,
        readOnly,
        collaborationMode: isPlan ? "plan" : undefined,
        skill: override?.kind === "skill" ? override.skill : undefined,
        signal,
        onApproval: (request) =>
          handleApprovalPrompt(request, ctx, signal, readOnly),
        onQuestion: (questions) =>
          collectQuestionAnswers(questions, ctx, signal),
        onActivity: onActivity
          ? (activity) =>
              onActivity({
                ...activity,
                modeBadge: isPlan ? "[plan]" : undefined,
                readOnly,
              })
          : undefined,
      });
      return {
        ...result,
        modeBadge: isPlan ? "[plan]" : undefined,
        readOnly,
        ...(isPlan && result.status === "completed" && result.text.trim()
          ? {
              planArtifacts: [
                { kind: "inline" as const, content: result.text },
              ],
            }
          : {}),
      };
    },
    review: {
      getInitialPanelMeta(session, state) {
        const effectiveModel = state.preferredModelId;
        const effectiveEffort = resolveEffectiveEffort(
          session,
          effectiveModel,
          state.preferredEffort,
          undefined,
        );
        return {
          startingText: "Starting Codex app-server",
          model: session.getModelDisplayName(
            effectiveModel ?? session.getDefaultModelId(),
          ),
          effort: effectiveEffort,
          readOnly: true,
        };
      },
      async runReview({
        session,
        state,
        target,
        params,
        ctx,
        signal,
        onActivity,
      }) {
        const effectiveModel = await resolveModel({
          session,
          state,
          params,
          ctx,
          signal,
          onActivity,
        });
        const effectiveEffort = resolveEffectiveEffort(
          session,
          effectiveModel,
          state.preferredEffort,
          params?.effort,
        );
        const result = await session.runReview({
          target,
          model: effectiveModel,
          effort: effectiveEffort,
          signal,
          onActivity: onActivity
            ? (activity) => onActivity({ ...activity, readOnly: true })
            : undefined,
        });
        return {
          ...result,
          readOnly: true,
        };
      },
    },
    settings: {
      namespace: "codex",
      filePath: settingsPath,
      serialize: (state) => ({
        model: state.preferredModelId,
        effort: state.preferredEffort,
        permissions: state.readOnly ? "readOnly" : "ask",
        shareContext: state.shareContext,
      }),
      hydrate(state, data) {
        if (typeof data.model === "string" && data.model.trim())
          state.preferredModelId = data.model;
        if (typeof data.effort === "string" && data.effort.trim())
          state.preferredEffort = data.effort;
        if (data.permissions === "ask" || data.permissions === "readOnly")
          state.readOnly = data.permissions === "readOnly";
        if (typeof data.shareContext === "boolean")
          state.shareContext = data.shareContext;
      },
      getItems({ state, activeSession, lastKnownSession }) {
        const known = activeSession ?? lastKnownSession;
        const defaultModel = known?.getDefaultModelId();
        const modelId = state.preferredModelId ?? defaultModel;
        const hasModels = known && known.getAvailableModels().length > 0;
        return [
          {
            kind: "select",
            id: "model",
            label: "Model",
            description:
              "Model for Codex turns, as reported live by Codex app-server.",
            searchable: true,
            currentValue: state.preferredModelId
              ? (known?.getModelDisplayName(modelId) ?? state.preferredModelId)
              : defaultLabel(known?.getModelDisplayName(defaultModel)),
            currentOptionValue: state.preferredModelId ?? DEFAULT_VALUE,
            getCachedOptions: () =>
              hasModels ? buildModelOptions(known) : undefined,
            loadOptions: async ({ ensureSession }) =>
              buildModelOptions(await ensureSession()),
            onSelect(value, { state, activeSession, lastKnownSession }) {
              const session = activeSession ?? lastKnownSession;
              const defaultId = session?.getDefaultModelId();
              state.preferredModelId =
                value === DEFAULT_VALUE || value === defaultId
                  ? undefined
                  : value;
              const choices = session?.findModel(
                state.preferredModelId ?? defaultId,
              )?.supportedReasoningEfforts;
              if (
                choices?.length &&
                state.preferredEffort &&
                !choices.some((opt) => opt.effort === state.preferredEffort)
              ) {
                state.preferredEffort = undefined;
              }
            },
          },
          {
            kind: "select",
            id: "effort",
            label: "Reasoning effort",
            description:
              "How hard Codex reasons per turn. Available levels depend on the selected model.",
            searchable: false,
            currentValue:
              state.preferredEffort ??
              defaultLabel(
                known?.findModel(modelId)?.defaultReasoningEffort ??
                  known?.getDefaultEffort(),
              ),
            currentOptionValue: state.preferredEffort ?? DEFAULT_VALUE,
            getCachedOptions: () =>
              hasModels ? buildEffortOptions(known, modelId) : undefined,
            loadOptions: async ({ ensureSession }) =>
              buildEffortOptions(await ensureSession(), state.preferredModelId),
            onSelect(value, { state }) {
              state.preferredEffort =
                value === DEFAULT_VALUE ? undefined : value;
            },
          },
          {
            kind: "cycle",
            id: "permissions",
            label: "Permissions",
            description:
              "Ask shows approval requests; Read-only uses an offline sandbox and auto-declines approvals.",
            options: [
              { value: "ask", label: "Ask" },
              { value: "readOnly", label: "Read-only" },
            ],
            currentValue: state.readOnly ? "Read-only" : "Ask",
            onSelect(value, { state }) {
              state.readOnly = value === "readOnly";
            },
          },
          {
            kind: "cycle",
            id: "shareContext",
            label: "Share Pi conversation",
            description:
              "Prepend recent Pi messages (bounded and redacted) to tasks. The codex tool can override this per call.",
            options: [
              { value: "off", label: "Off" },
              { value: "on", label: "On" },
            ],
            currentValue: state.shareContext ? "On" : "Off",
            onSelect(value, { state }) {
              state.shareContext = value === "on";
            },
          },
        ];
      },
    },
  });
}

export default createCodexExtension();
