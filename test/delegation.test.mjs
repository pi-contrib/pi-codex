import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildContextContent,
  buildContextPreamble,
  formatBoundedDiffMarkdown,
  formatDiffBadge,
  formatTokenCount,
  truncateForLlm,
} from "@pi-contrib/pi-agent";
import {
  CodexAppServerError,
  CodexAppServerSession,
  describeWebSearch,
  formatApprovalDetails,
  parseUnifiedDiffSummary,
  parseUserInputQuestions,
} from "../src/app-server-client.ts";
import { CUSTOM_MESSAGE_TYPE, createCodexExtension } from "../src/index.ts";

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

const KEY = {
  down: "\x1b[B",
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  ctrlS: "\x13",
};

/** Press keys on a custom component (strings) or run a callback with it. */
async function runScript(component, script) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (typeof script === "function") {
    await script(component);
    return;
  }
  for (const key of script) component.handleInput(key);
}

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

  const ctx = buildContextContent({
    tagName: "codex_delegation",
    agentName: "Codex",
    task: "Review repo",
    result: {
      text: "Looks good",
      model: "GPT-5.4",
      effort: "high",
      status: "completed",
      readOnly: true,
    },
  });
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
    // A finished commentary moves to the step list and is not also kept as
    // the streaming preview (which rendered the same line twice).
    const commentaryDone = liveEvents.find((a) =>
      a.activities.some((step) => step.includes("Checking package.json")),
    );
    assert.ok(commentaryDone);
    assert.doesNotMatch(
      commentaryDone.preview ?? "",
      /Checking package\.json first/,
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
  const settingsScripts = [];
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
          if (component.render(100).join("\n").includes("Codex settings")) {
            const script = settingsScripts.shift() ?? [KEY.esc];
            void runScript(component, script);
          }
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

    // 2. Pick reasoning effort = high in the pi-tui Settings form;
    //    submitting returns to the action menu.
    queuedChoices.push((opt) => opt === "Settings...", undefined);
    settingsScripts.push([
      KEY.tab,
      KEY.down,
      KEY.down,
      KEY.down,
      KEY.enter,
      KEY.ctrlS,
    ]);
    const menuCallsBefore = selectCalls.length;
    await registeredCommand.handler("", baseCtx);
    assert.equal(selectCalls.length - menuCallsBefore, 2);
    assert.match(selectCalls.at(-1).title, /^Codex · GPT-5\.4 \(high\) · Ask/);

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
    queuedChoices.push((opt) => opt === "Reset session", undefined);
    await registeredCommand.handler("", baseCtx);
    assert.match(selectCalls.at(-1).title, /GPT-5\.4 \(high\) · Ask · idle$/);
    await handlers.get("session_tree")?.(
      { oldLeafId: "a", newLeafId: "b" },
      baseCtx,
    );

    await registeredCommand.handler("after reset", baseCtx);
    assert.match(
      sentMessages[1].message.details.responseText,
      /Turn 1 .*gpt-5\.4\/high sandbox=workspaceWrite net=true/,
    );

    // 5. Toggle Read-only via settings: subsequent run enforces readOnly offline sandbox + auto-decline.
    queuedChoices.push((opt) => opt === "Settings...", undefined);
    settingsScripts.push([KEY.tab, KEY.tab, KEY.down, KEY.enter, KEY.ctrlS]);
    await registeredCommand.handler("", baseCtx);
    assert.match(selectCalls.at(-1).title, / · Read-only · /);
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

  const ctx = buildContextContent({
    tagName: "codex_delegation",
    agentName: "Codex",
    task: "Fix bug",
    result: {
      text: "Fixed.",
      model: "GPT-5.4",
      effort: "high",
      status: "completed",
      diff,
      steeredNotes: ["Focus on src/a.ts"],
      readOnly: false,
    },
  });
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

test("buildPiContextPreamble renders a bounded, redacted transcript and skips earlier Codex delegations", () => {
  const messages = [
    { role: "compactionSummary", summary: "We set up the repo.", timestamp: 1 },
    { role: "user", content: "Why does login fail?", timestamp: 2 },
    {
      role: "assistant",
      timestamp: 3,
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "Let me check auth.ts." },
        { type: "toolCall", name: "read", arguments: { path: "src/auth.ts" } },
        { type: "toolCall", name: "codex", arguments: { task: "old" } },
      ],
    },
    {
      role: "toolResult",
      toolName: "read",
      timestamp: 4,
      content: [
        {
          type: "text",
          text: "const key = 'sk-proj-abcdefghijklmnop'; // Bearer abc.def",
        },
      ],
    },
    {
      role: "toolResult",
      toolName: "codex",
      timestamp: 5,
      content: [{ type: "text", text: "OLD CODEX RESULT" }],
    },
    {
      role: "custom",
      customType: CUSTOM_MESSAGE_TYPE,
      timestamp: 6,
      content: "OLD SLASH RESULT",
    },
    {
      role: "bashExecution",
      command: "npm test",
      output: "1 failing",
      exitCode: 1,
      timestamp: 7,
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Token expiry is wrong" },
        { type: "image" },
      ],
      timestamp: 8,
    },
  ];

  const full = buildContextPreamble(messages, {
    excludeToolName: "codex",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.ok(full);
  assert.match(
    full.text,
    /^<pi_conversation>\nBackground from the user's Pi coding session/,
  );
  assert.match(
    full.text,
    /Summary of earlier conversation:\nWe set up the repo\./,
  );
  assert.match(full.text, /User:\nWhy does login fail\?/);
  assert.match(
    full.text,
    /Pi:\nLet me check auth\.ts\.\n→ read \{"path":"src\/auth\.ts"\}/,
  );
  assert.match(
    full.text,
    /← read result:\nconst key = 'sk-<redacted>'; \/\/ Bearer <redacted>/,
  );
  assert.match(full.text, /User ran \$ npm test \(exit 1\):\n1 failing/);
  assert.match(full.text, /Token expiry is wrong\n\[image\]/);
  assert.doesNotMatch(
    full.text,
    /private reasoning|OLD CODEX RESULT|OLD SLASH RESULT|"task":"old"|abcdefghijklmnop/,
  );
  assert.equal(full.messageCount, 6);
  assert.equal(full.omittedCount, 0);
  assert.equal(full.latestTimestamp, 8);

  // Only messages newer than what the warm session already saw.
  const delta = buildContextPreamble(messages, {
    sinceTimestamp: 7,
    excludeToolName: "codex",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.equal(delta?.messageCount, 1);
  assert.match(
    delta?.text ?? "",
    /continues the Pi context shared with you earlier/,
  );
  assert.equal(
    buildContextPreamble(messages, {
      sinceTimestamp: 8,
      excludeToolName: "codex",
      excludeCustomType: CUSTOM_MESSAGE_TYPE,
    }),
    undefined,
  );

  // Newest messages win when the budget is tight.
  const tight = buildContextPreamble(messages, {
    maxChars: 60,
    excludeToolName: "codex",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.equal(tight?.messageCount, 1);
  assert.match(tight?.text ?? "", /\[5 earlier messages omitted\]/);
  assert.match(tight?.text ?? "", /Token expiry is wrong/);
});

test("the /codex Share Pi conversation setting shares context once per warm thread; the tool opts in per call and reviews stay isolated", async () => {
  const handlers = new Map();
  const sent = [];
  let command;
  let tool;
  createCodexExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, options) {
      command = options;
    },
    sendMessage(message) {
      sent.push(message);
    },
  });

  const piMessages = [
    {
      role: "user",
      content: "The cache key ignores the tenant id.",
      timestamp: 10,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Agreed, see cache.ts line 40." }],
      timestamp: 11,
    },
  ];
  const queued = [];
  const settingsScripts = [];
  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
  const tempCwd = mkdtempSync(join(tmpdir(), "pi-codex-cmd-"));
  const ctx = {
    cwd: tempCwd,
    mode: "tui",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      buildSessionProjection: () => ({ messages: [...piMessages] }),
    },
    ui: {
      notify() {},
      async select(_title, options) {
        if (queued.length === 0) return options[0];
        const matcher = queued.shift();
        return matcher ? options.find(matcher) : undefined;
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      custom(factory) {
        return new Promise((resolve) => {
          let component;
          component = factory(
            { requestRender() {} },
            theme,
            { matches: () => false },
            (value) => {
              component?.dispose?.();
              resolve(value);
            },
          );
          if (component.render(100).join("\n").includes("Codex settings")) {
            const script = settingsScripts.shift() ?? [KEY.esc];
            void runScript(component, script);
          }
        });
      },
    },
  };

  try {
    // Off by default: only the task is sent.
    await command.handler("plain task", ctx);
    assert.doesNotMatch(sent[0].details.responseText, /pi_conversation/);
    assert.equal(sent[0].details.contextMessages, undefined);

    // Turn on "Share Pi conversation" in Settings.
    queued.push((o) => o === "Settings...", null);
    settingsScripts.push([KEY.tab, KEY.tab, KEY.tab, "y", KEY.ctrlS]);
    await command.handler("", ctx);

    await command.handler("fix the cache key", ctx);
    const first = sent[1].details;
    assert.match(first.responseText, /<pi_conversation>/);
    assert.match(first.responseText, /The cache key ignores the tenant id\./);
    assert.match(first.responseText, /Task:\nfix the cache key$/);
    assert.equal(first.contextMessages, 2);
    assert.equal(first.task, "fix the cache key");
    assert.match(sent[1].content, /Task: fix the cache key\n/);

    // The warm thread already has those messages: only the new one is sent.
    piMessages.push({
      role: "user",
      content: "Also add a regression test.",
      timestamp: 12,
    });
    await command.handler("continue", ctx);
    const second = sent[2].details;
    assert.match(second.responseText, /continues the Pi context/);
    assert.match(second.responseText, /Also add a regression test\./);
    assert.doesNotMatch(second.responseText, /tenant id/);
    assert.equal(second.contextMessages, 1);

    // Nothing new: no preamble at all.
    await command.handler("again", ctx);
    assert.doesNotMatch(sent[3].details.responseText, /pi_conversation/);

    // After a reset the fresh thread gets the full window again.
    queued.push((o) => o === "Reset session", null);
    await command.handler("", ctx);
    await command.handler("after reset", ctx);
    assert.match(
      sent[4].details.responseText,
      /tenant id[\s\S]*regression test/,
    );

    // Tool: context: false overrides the sticky setting.
    const quiet = await tool.execute(
      "c1",
      { task: "no ctx", context: false },
      undefined,
      undefined,
      ctx,
    );
    assert.doesNotMatch(quiet.content[0].text, /pi_conversation/);
    assert.equal(quiet.details.contextMessages, undefined);

    // Tool: context: true on a fresh thread shares the full window.
    const loud = await tool.execute(
      "c2",
      { task: "with ctx", context: true, newSession: true },
      undefined,
      undefined,
      ctx,
    );
    assert.match(loud.content[0].text, /<pi_conversation>[\s\S]*tenant id/);
    assert.equal(loud.details.contextMessages, 3);

    // Reviews never carry the Pi conversation.
    const review = await tool.execute(
      "c3",
      { review: { target: "uncommittedChanges" }, context: true },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(review.isError, undefined);
    assert.equal(review.details.contextMessages, undefined);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("CodexAppServerSession forwards request_user_input questions to onQuestion and returns the answers", async () => {
  const session = new CodexAppServerSession(process.cwd(), {
    ...mockSessionOptions,
    turnTimeoutMs: 200,
  });
  try {
    let seen;
    const phases = [];
    const answered = await session.runTurn("[need-question] pick", {
      onApproval: async () => "decline",
      onActivity: (activity) => phases.push(activity.phase),
      onQuestion: async (questions) => {
        seen = questions;
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { db: "Postgres", name: "demo" };
      },
    });
    assert.deepEqual(
      seen.map((q) => [q.id, q.header, q.options.length, q.isOther]),
      [
        ["db", "Database", 2, true],
        ["name", "Name", 0, false],
      ],
    );
    assert.equal(seen[0].options[0].description, "Local file");
    assert.match(answered.text, /db=Postgres name=demo/);
    assert.ok(phases.includes("question"));
    assert.ok(!phases.includes("permission"));

    // Without a handler Codex is told nobody is available.
    const unanswered = await session.runTurn("[need-question] pick", {
      onApproval: async () => "decline",
    });
    assert.match(unanswered.text, /db=No user is available/);

    // A partial answer fills the rest; dismissing tells Codex so.
    const partial = await session.runTurn("[need-question] pick", {
      onApproval: async () => "decline",
      onQuestion: async () => ({ db: "Postgres" }),
    });
    assert.match(partial.text, /db=Postgres name=No user is available/);
    const dismissed = await session.runTurn("[need-question] pick", {
      onApproval: async () => "decline",
      onQuestion: async () => undefined,
    });
    assert.match(dismissed.text, /db=The user dismissed/);
  } finally {
    await session.close();
  }
});

test("parseUserInputQuestions drops malformed entries", () => {
  const questions = parseUserInputQuestions([
    null,
    { id: "a" },
    { id: "b", question: "  " },
    {
      id: "c",
      header: "H",
      question: "Q?",
      options: [{ label: "(Recommended) Yes", description: "d" }, { nope: 1 }],
    },
  ]);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].options.length, 1);
  assert.equal(questions[0].options[0].label, "(Recommended) Yes");
  assert.deepEqual(parseUserInputQuestions("x"), []);
});

test("CodexAppServerSession and /codex support skills/list, collaborationMode/list (/plan one-shot), /compact, inline dispatch, and fallback", async () => {
  // 1. Graceful fallback when collaborationMode/list is unsupported
  const noCollabSession = new CodexAppServerSession(process.cwd(), {
    command: process.execPath,
    args: [mockServerPath, "--no-collab"],
  });
  try {
    await noCollabSession.ensureConnected();
    assert.equal(noCollabSession.supportsPlanCollaborationMode(), false);
    assert.deepEqual(
      noCollabSession.getAvailableSkills().map((s) => [s.name, s.description]),
      [["deploy-staging", "Deploy branch to staging"]],
    );
  } finally {
    await noCollabSession.close();
  }

  // 2. End-to-end /codex inline dispatch, one-shot /plan, $skill, /compact, file-path fallback, and completions
  const handlers = new Map();
  const sent = [];
  const notifications = [];
  let command;
  let tool;
  createCodexExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, options) {
      command = options;
    },
    sendMessage(message) {
      sent.push(message);
    },
  });

  const tempCwd = mkdtempSync(join(tmpdir(), "pi-codex-cmd-"));
  const ctx = {
    cwd: tempCwd,
    mode: "rpc",
    hasUI: true,
    signal: undefined,
    ui: {
      notify(msg, level) {
        notifications.push([level, msg]);
      },
      async select(_title, options) {
        return options[0];
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
    },
  };

  try {
    // Inline /codex /compact when idle notifies without spawning an empty thread turn
    await command.handler("/compact", ctx);
    assert.deepEqual(notifications.at(-1), [
      "info",
      "No active Codex session to compact.",
    ]);
    assert.equal(sent.length, 0);

    // Inline /codex /plan runs one-shot collaborationMode="plan"
    await command.handler("/plan Refactor auth middleware", ctx);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].details.mode, "plan");
    assert.equal(sent[0].details.modeBadge, "[plan]");
    assert.match(sent[0].details.responseText, /collab=plan/);
    assert.match(sent[0].details.responseText, /: Refactor auth middleware$/);

    // Follow-up normal turn resets collaborationMode back to "default" automatically!
    await command.handler("Now implement step 1", ctx);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].details.mode, undefined);
    assert.match(sent[1].details.responseText, /collab=default/);

    // Subsequent normal turn no longer needs collaborationMode override
    await command.handler("Continue step 2", ctx);
    assert.equal(sent.length, 3);
    assert.doesNotMatch(sent[2].details.responseText, /collab=/);

    // Inline $skill sends structured SkillUserInput item
    await command.handler("$deploy-staging canary", ctx);
    assert.equal(sent.length, 4);
    assert.match(
      sent[3].details.responseText,
      /skill=deploy-staging:\/repo\/\.agents\/skills\/deploy-staging\/SKILL\.md/,
    );
    assert.match(sent[3].details.responseText, /: \$deploy-staging canary$/);

    // Warm /compact compacts the active thread in place
    await command.handler("/compact", ctx);
    assert.deepEqual(notifications.at(-1), [
      "info",
      "Codex session compacted.",
    ]);

    // File path like /etc/hosts falls back safely as a verbatim task
    await command.handler("/etc/hosts check entries", ctx);
    assert.equal(sent.length, 5);
    assert.match(sent[4].details.responseText, /compacted=true/);
    assert.match(sent[4].details.responseText, /: \/etc\/hosts check entries$/);

    // Warm tab-completions cover both / and $ prefixes
    assert.deepEqual(
      command.getArgumentCompletions("/")?.map((c) => c.value),
      ["/review", "/compact", "/plan "],
    );
    assert.deepEqual(
      command.getArgumentCompletions("$")?.map((c) => c.value),
      ["$deploy-staging "],
    );

    // Tool mode: "plan" also works one-shot (including in readOnly mode)
    const toolPlan = await tool.execute(
      "tp-1",
      { task: "Outline migration", mode: "plan", readOnly: true },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(toolPlan.isError, undefined);
    assert.match(toolPlan.content[0].text, /collab=plan/);
    assert.equal(toolPlan.details.planFiles?.length, 1);
    const planRel = toolPlan.details.planFiles[0];
    assert.match(
      planRel,
      /^\.agents\/plans\/\d{4}-\d{2}-\d{2}-\d{4}-codex-.*\.md$/,
    );
    assert.match(readFileSync(join(tempCwd, planRel), "utf8"), /collab=plan/);
    assert.match(toolPlan.content[0].text, new RegExp(`Plan file: ${planRel}`));
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(tempCwd, { recursive: true, force: true });
  }
});
