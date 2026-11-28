import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CodexAppServerError,
  CodexAppServerSession,
  describeWebSearch,
  formatApprovalDetails,
  parseUnifiedDiffSummary,
} from "../src/app-server-client.ts";
import {
  buildContextContent,
  CUSTOM_MESSAGE_TYPE,
  createCodexExtension,
  formatBoundedDiffMarkdown,
  formatDiffBadge,
  formatTokenCount,
  truncateForLlm,
} from "../src/index.ts";

const mockServerPath = fileURLToPath(
  new URL("./mock-app-server.mjs", import.meta.url),
);
const mockSessionOptions = {
  command: process.execPath,
  args: [mockServerPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

test("formatApprovalDetails extracts commands, cached file diffs, permissions, and redacts tokens", () => {
  const cwd = "/workspace/app";
  const cmd = formatApprovalDetails(
    {
      kind: "commandExecution",
      itemId: "c1",
      command:
        "curl -H 'Authorization: Bearer secret123' -H 'X-Key: sk-abcdefghijklmnop' https://example.com",
      cwd: "/workspace/app/sub",
    },
    cwd,
  );
  assert.equal(cmd.title, "Run shell command");
  assert.match(cmd.detail ?? "", /Bearer <redacted>/);
  assert.match(cmd.detail ?? "", /sk-<redacted>/);
  assert.doesNotMatch(cmd.detail ?? "", /secret123/);
  assert.match(cmd.detail ?? "", /in sub/);

  const file = formatApprovalDetails(
    {
      kind: "fileChange",
      itemId: "f1",
      changes: [
        {
          path: "/workspace/app/src/index.ts",
          diff: "--- a/src/index.ts\n+++ b/src/index.ts\n+line1\n+line2\n-old1\n",
        },
      ],
    },
    cwd,
  );
  assert.equal(file.title, "Apply file changes");
  assert.match(file.detail ?? "", /src\/index\.ts \(\+2 -1\)/);

  const perm = formatApprovalDetails(
    {
      kind: "permissions",
      itemId: "p1",
      permissions: {
        network: { enabled: true },
        fileSystem: { write: ["/workspace/app/out"] },
      },
    },
    cwd,
  );
  assert.equal(perm.title, "Grant additional permissions");
  assert.match(perm.detail ?? "", /network access/);
  assert.match(perm.detail ?? "", /write: out/);
});

test("truncateForLlm and buildContextContent cap large responses safely", () => {
  const huge = "x".repeat(80_000);
  const truncated = truncateForLlm(huge);
  assert.ok(Buffer.byteLength(truncated, "utf8") < 60_000);
  assert.match(truncated, /Output truncated/);

  const ctx = buildContextContent(
    "Review repo",
    {
      text: "Looks good",
      model: "GPT-5.4",
      effort: "high",
      status: "completed",
    },
    true,
  );
  assert.match(
    ctx,
    /<codex_delegation model="GPT-5\.4" effort="high" status="completed" readOnly="true">/,
  );
  assert.match(ctx, /Task: Review repo/);
  assert.match(ctx, /Looks good/);
});

test("CodexAppServerSession paginates models, separates commentary from final_answer, surfaces reasoning headlines, and supports graceful turn/interrupt", async () => {
  const session = new CodexAppServerSession(process.cwd(), mockSessionOptions);
  try {
    const liveEvents = [];
    const first = await session.runTurn("Hello world", {
      onApproval: async () => "decline",
      onActivity: (a) => liveEvents.push(a),
    });

    // Paginated model/list filters hidden models.
    const models = session.getAvailableModels();
    assert.deepEqual(
      models.map((m) => m.model),
      ["gpt-5.4", "gpt-5.4-mini"],
    );

    // Final text contains only final_answer, not commentary.
    assert.match(
      first.text,
      /Turn 1 on mock-thread-\d+-1 \(gpt-5\.4\/medium sandbox=workspaceWrite net=true reviewer=user\): Hello world/,
    );
    assert.doesNotMatch(first.text, /Checking package\.json first/);

    // Commentary and reasoning summary headline are recorded in activities.
    assert.ok(
      first.activities.some((a) => a.includes("Inspecting repository files")),
    );
    assert.ok(
      first.activities.some((a) =>
        a.includes("Checking package.json first..."),
      ),
    );
    assert.ok(
      first.activities.some((a) =>
        a.includes("Completed ($ cat package.json)"),
      ),
    );
    assert.ok(
      liveEvents.some(
        (a) =>
          a.phase === "thinking" &&
          a.text.includes("Inspecting repository files"),
      ),
    );

    // Legacy models without phase still return their message text.
    const legacy = await session.runTurn("[legacy-phase] Legacy check", {
      onApproval: async () => "decline",
    });
    assert.match(legacy.text, /Turn 2 .*Legacy check/);

    // Non-approval server requests (MCP elicitation, requestUserInput) fail closed without hanging.
    const nonApproval = await session.runTurn(
      "[need-non-approval] check tools",
      {
        onApproval: async () => "decline",
      },
    );
    assert.match(nonApproval.text, /elicit=decline userInputKeys=0/);

    // Graceful turn/interrupt cancels in-flight turn without killing warm thread.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    await assert.rejects(
      () =>
        session.runTurn("[slow] long work", {
          signal: ac.signal,
          onApproval: async () => "decline",
        }),
      (error) => error instanceof CodexAppServerError && error.cancelled,
    );
    assert.equal(session.isActive(), true);

    const afterCancel = await session.runTurn("After cancel", {
      onApproval: async () => "decline",
    });
    assert.match(afterCancel.text, /Turn 5 .*After cancel/);
  } finally {
    await session.close();
  }
});

test("CodexAppServerSession pauses turn timeout during approval and enriches fileChange approvals", async () => {
  const session = new CodexAppServerSession(process.cwd(), {
    ...mockSessionOptions,
    turnTimeoutMs: 200,
  });
  try {
    const seenRequests = [];
    const result = await session.runTurn(
      "[need-file-approval] [need-perm-approval] apply patch",
      {
        onApproval: async (req) => {
          seenRequests.push(req);
          await new Promise((resolve) => setTimeout(resolve, 260));
          return req.kind === "permissions" ? "acceptForSession" : "accept";
        },
      },
    );
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0].kind, "fileChange");
    assert.equal(seenRequests[0].changes.length, 1);
    assert.match(seenRequests[0].changes[0].path, /src\/index\.ts$/);
    assert.match(result.text, /fileApproval=accept/);
    assert.match(result.text, /permScope=session permNet=true/);
  } finally {
    await session.close();
  }
});

test("extension /codex keeps model & effort sticky across reset and tree rewinds, while codex tool overrides are single-turn", async () => {
  const handlers = new Map();
  const sentMessages = [];
  let registeredCommand;
  let registeredTool;

  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(tool) {
      registeredTool = tool;
    },
    registerCommand(_name, options) {
      registeredCommand = options;
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };

  createCodexExtension(mockSessionOptions)(pi);

  const selectCalls = [];
  const queuedChoices = [];
  const theme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
  };
  const keybindings = { matches: () => false };
  const fakeTui = { requestRender() {} };

  const baseCtx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    ui: {
      theme,
      notify() {},
      async select(title, options, opts) {
        selectCalls.push({ title, options, opts });
        if (queuedChoices.length > 0) {
          const matcher = queuedChoices.shift();
          return typeof matcher === "function"
            ? options.find((opt) => matcher(opt))
            : matcher;
        }
        return options[0];
      },
      async editor() {
        return undefined;
      },
      custom(factory) {
        return new Promise((resolve) => {
          let component;
          component = factory(fakeTui, theme, keybindings, (value) => {
            component?.dispose?.();
            resolve(value);
          });
        });
      },
    },
  };

  try {
    // 1. Prompt starting with -- is passed verbatim; Esc on approval declines without aborting.
    queuedChoices.push(undefined);
    await registeredCommand.handler(
      "--literal [need-cmd-approval] check",
      baseCtx,
    );
    assert.equal(selectCalls.length, 1);
    assert.equal(selectCalls[0].opts?.blockedKind, "permission");
    assert.match(selectCalls[0].title, /npm test/);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].message.customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sentMessages[0].options, { triggerTurn: false });
    assert.match(
      sentMessages[0].message.details.responseText,
      /cmdApproval=decline: --literal/,
    );

    // 2. Switch reasoning effort to high via /codex menu.
    queuedChoices.push(
      (opt) => opt === "Switch reasoning effort...",
      (opt) => opt.startsWith("high"),
    );
    await registeredCommand.handler("", baseCtx);

    // 3. Tool call with single-turn model/effort override does NOT mutate sticky gpt-5.4/high.
    const toolOverride = await registeredTool.execute(
      "call-1",
      {
        task: "quick check",
        model: "gpt-5.4-mini",
        effort: "low",
        readOnly: true,
      },
      undefined,
      undefined,
      baseCtx,
    );
    assert.equal(toolOverride.isError, undefined);
    assert.match(
      toolOverride.content[0].text,
      /gpt-5\.4-mini\/low sandbox=readOnly net=false/,
    );

    // 4. Reset session via menu + tree rewind: sticky effort=high persists!
    queuedChoices.push((opt) => opt === "Reset session");
    await registeredCommand.handler("", baseCtx);
    await handlers.get("session_tree")?.(
      { oldLeafId: "a", newLeafId: "b" },
      baseCtx,
    );

    await registeredCommand.handler("after reset", baseCtx);
    assert.match(
      sentMessages[1].message.details.responseText,
      /Turn 1 .*gpt-5\.4\/high sandbox=workspaceWrite net=true/,
    );

    // 5. Toggle Read-only via menu: subsequent run enforces readOnly offline sandbox + auto-decline.
    queuedChoices.push((opt) => opt.includes("switch to Read-only"));
    await registeredCommand.handler("", baseCtx);
    const selectCountBefore = selectCalls.length;
    await registeredCommand.handler("[need-cmd-approval] audit", baseCtx);
    assert.equal(selectCalls.length, selectCountBefore);
    assert.match(
      sentMessages[2].message.details.responseText,
      /sandbox=readOnly net=false .*cmdApproval=decline/,
    );
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      baseCtx,
    );
  }
});

test("describeWebSearch falls back to structured action when query is empty", () => {
  assert.equal(describeWebSearch({ query: "node docs" }), "node docs");
  assert.equal(
    describeWebSearch({
      query: "",
      action: { type: "search", queries: ["a", "b"] },
    }),
    "a, b",
  );
  assert.equal(
    describeWebSearch({
      query: "",
      action: { type: "openPage", url: "https://example.com" },
    }),
    "open https://example.com",
  );
  assert.equal(
    describeWebSearch({
      query: "",
      action: {
        type: "findInPage",
        pattern: "time",
        url: "https://example.com",
      },
    }),
    'find "time" in https://example.com',
  );
  assert.equal(describeWebSearch({ query: "", action: null }), undefined);
});

test("parseUnifiedDiffSummary, token/diff formatters, and buildContextContent handle diff and steering metadata", () => {
  const diff = parseUnifiedDiffSummary(
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new1\n+new2\n",
  );
  assert.ok(diff);
  assert.deepEqual(diff.files, ["src/a.ts"]);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(formatDiffBadge(diff), "+2 -1");
  assert.equal(
    formatTokenCount({
      totalTokens: 14200,
      inputTokens: 10000,
      cachedInputTokens: 0,
      outputTokens: 4200,
      reasoningOutputTokens: 0,
    }),
    "14.2k tok",
  );

  const bounded = formatBoundedDiffMarkdown("line1\nline2\nline3\nline4", 2);
  assert.match(bounded, /```diff/);
  assert.match(bounded, /2 more diff lines/);

  const ctx = buildContextContent(
    "Fix bug",
    {
      text: "Fixed.",
      model: "GPT-5.4",
      effort: "high",
      status: "completed",
      diff,
      steeredNotes: ["Focus on src/a.ts"],
    },
    false,
  );
  assert.match(ctx, /Steering notes: Focus on src\/a\.ts/);
  assert.match(ctx, /Changed files \(\+2 -1\): src\/a\.ts/);
  assert.doesNotMatch(ctx, /@@ -1 \+1,2 @@/);
});

test("CodexAppServerSession supports isolated read-only runReview, mid-turn steerTurn, and plan/diff/token telemetry", async () => {
  const session = new CodexAppServerSession(process.cwd(), mockSessionOptions);
  try {
    const livePlans = [];
    const first = await session.runTurn("[with-plan] [with-diff] initial", {
      onApproval: async () => "decline",
      onActivity: (a) => {
        if (a.plan.length > 0) livePlans.push(a.plan);
      },
    });
    assert.ok(livePlans.length > 0);
    assert.equal(first.plan.length, 3);
    assert.equal(first.diff?.added, 2);
    assert.equal(first.diff?.removed, 1);
    assert.deepEqual(first.diff?.files, ["src/index.ts"]);
    assert.equal(first.tokenUsage?.totalTokens, 14200);

    // Native code review runs on a dedicated ephemeral read-only thread (thread-2) without disturbing thread-1.
    const review = await session.runReview({
      target: { type: "baseBranch", branch: "main" },
      model: "gpt-5.4",
      effort: "high",
    });
    assert.match(
      review.text,
      /Review on mock-thread-\d+-2 \(sandbox=read-only model=gpt-5\.4 effort=high target=baseBranch:main\): Found 1 P1 issue\./,
    );

    // Next normal turn still runs on the original warm coding thread (thread-1) and supports turn/steer!
    let steered = false;
    const steeredTurn = await session.runTurn("[wait-steer] keep going", {
      onApproval: async () => "decline",
      onActivity: (a) => {
        if (!steered && a.steerable) {
          steered = true;
          void session.steerTurn("focus on unit tests");
        }
      },
    });
    assert.match(steeredTurn.text, /on mock-thread-\d+-1 /);
    assert.match(steeredTurn.text, /steered=focus on unit tests/);
    assert.deepEqual(steeredTurn.steeredNotes, ["focus on unit tests"]);
    assert.ok(
      steeredTurn.activities.some((step) =>
        step.includes("↳ Steered: focus on unit tests"),
      ),
    );
  } finally {
    await session.close();
  }
});
