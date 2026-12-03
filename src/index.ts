import {
  type AgentQuestion,
  type BaseToolParams,
  collectAgentQuestions,
  createAgentExtension,
  type DelegationContext,
  formatModelBadge,
  type HeaderBadge,
  promptPermissionSelect,
  question,
  type SelectOption,
} from "@pi-contrib/pi-agent";
import { Type } from "typebox";
import {
  type ApprovalDecision,
  type ApprovalRequest,
  CodexAppServerSession,
  type CodexAppServerSessionOptions,
  type CodexQuestion,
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
  shareContext: boolean;
};

type CodexToolParams = BaseToolParams & {
  effort?: string;
};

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

function buildEffortOptions(session: CodexAppServerSession): SelectOption[] {
  const seen = new Map<string, string | undefined>();
  for (const model of session.getAvailableModels()) {
    for (const option of model.supportedReasoningEfforts) {
      if (!seen.has(option.effort)) {
        seen.set(option.effort, option.description || undefined);
      }
    }
  }
  const fallback = session.getDefaultEffort();
  return [
    {
      value: DEFAULT_VALUE,
      label: fallback ? `Default (${fallback})` : "Default",
      description: "Follow the selected model's default reasoning effort.",
    },
    ...[...seen.entries()].map(([effort, description]) => ({
      value: effort,
      label: effort,
      description,
    })),
  ];
}

export function createCodexExtension(
  sessionOptions: CodexAppServerSessionOptions = {},
) {
  const extraParameters = {
    effort: Type.Optional(
      Type.String({
        description:
          "Optional single-turn reasoning effort override (e.g. low, medium, high, xhigh).",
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
        readOnly: state.readOnly,
      };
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
      ctx,
      signal,
      onActivity,
    }) {
      const requestedReadOnly =
        source === "tool"
          ? (params?.readOnly ?? state.readOnly)
          : state.readOnly;
      const readOnly = requestedReadOnly || !ctx.hasUI;
      const effectiveModel = params?.model ?? state.preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        state.preferredEffort,
        params?.effort,
      );
      const result = await session.runTurn(prompt, {
        model: effectiveModel,
        effort: effectiveEffort,
        readOnly,
        signal,
        onApproval: (request) =>
          handleApprovalPrompt(request, ctx, signal, readOnly),
        onQuestion: (questions) =>
          collectQuestionAnswers(questions, ctx, signal),
        onActivity: onActivity
          ? (activity) => onActivity({ ...activity, readOnly })
          : undefined,
      });
      return {
        ...result,
        readOnly,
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
      async runReview({ session, state, target, params, signal, onActivity }) {
        const effectiveModel = params?.model ?? state.preferredModelId;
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
      title: "Codex settings",
      description: "Sticky for this Pi session · defaults for the codex tool",
      blockedMessage: "Configuring Codex settings",
      buildFields(session, state) {
        const models = session.getAvailableModels();
        const hasModels = models.length > 0;
        const defaultModelId = session.getDefaultModelId();
        const effortOptions = buildEffortOptions(session);
        const hasEfforts = effortOptions.length > 1;
        return {
          model: question.select({
            prompt: "Model",
            description:
              "Model for Codex turns, as reported live by Codex app-server.",
            options: hasModels
              ? models.map((model) => ({
                  value: model.model,
                  label:
                    model.model === defaultModelId
                      ? `Default (${model.displayName})`
                      : model.displayName,
                  description: model.model,
                }))
              : [{ value: "", label: "Default" }],
            default:
              state.preferredModelId ??
              defaultModelId ??
              models[0]?.model ??
              "",
            when: () => hasModels,
          }),
          effort: question.select({
            prompt: "Reasoning effort",
            description:
              "How hard Codex reasons per turn. Unsupported levels clamp to the selected model's default.",
            options: effortOptions,
            default: state.preferredEffort ?? DEFAULT_VALUE,
            when: () => hasEfforts,
          }),
          permissions: question.select({
            prompt: "Permissions",
            description:
              "Ask shows approval requests in Pi; Read-only uses an offline read-only sandbox and auto-declines approvals.",
            options: [
              { value: "ask", label: "Ask" },
              { value: "readOnly", label: "Read-only" },
            ],
            default: state.readOnly ? "readOnly" : "ask",
          }),
          shareContext: question.confirm({
            prompt: "Share Pi conversation",
            description:
              "Prepend the recent Pi conversation (bounded, redacted) to /codex tasks. The codex tool can override this per call.",
            yesLabel: "On",
            noLabel: "Off",
            default: state.shareContext,
          }),
        };
      },
      async applyValues({ values, session, state }) {
        const selectedModel =
          typeof values.model === "string" && values.model
            ? values.model
            : undefined;
        if (selectedModel) {
          state.preferredModelId = selectedModel;
        }
        const selectedEffort =
          typeof values.effort === "string" && values.effort !== DEFAULT_VALUE
            ? values.effort
            : undefined;
        const supported =
          session.findModel(
            state.preferredModelId ?? session.getDefaultModelId(),
          )?.supportedReasoningEfforts ?? [];
        state.preferredEffort =
          selectedEffort &&
          (supported.length === 0 ||
            supported.some((opt) => opt.effort === selectedEffort))
            ? selectedEffort
            : undefined;
        state.readOnly = values.permissions === "readOnly";
        state.shareContext = Boolean(values.shareContext);
      },
    },
  });
}

export default createCodexExtension();
