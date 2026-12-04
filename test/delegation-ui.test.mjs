import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CodexAppServerError,
  CodexAppServerSession,
} from "../src/app-server-client.ts";
import {
  CUSTOM_MESSAGE_TYPE,
  createCodexExtension,
  toAgentQuestion,
} from "../src/index.ts";

const mockServerPath = fileURLToPath(
  new URL("./mock-app-server.mjs", import.meta.url),
);
const mockSessionOptions = {
  command: process.execPath,
  settingsPath: false,
  args: [mockServerPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

function createTheme() {
  return {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    italic: (text) => text,
    underline: (text) => text,
    strikethrough: (text) => text,
  };
}

function setup(mode = "tui", options = mockSessionOptions) {
  const events = [];
  const theme = createTheme();
  const keybindings = {
    matches: (data, id) =>
      (data === "\x1b" && id === "tui.select.cancel") ||
      (data === "\x0f" && id === "app.tools.expand"),
  };
  const fakeTui = {
    requestRender() {
      events.push(["render"]);
    },
  };
  let tool;
  let command;
  let messageRenderer;
  const lifecycle = new Map();
  const selectQueue = [];
  const settingsScripts = [];

  createCodexExtension(options)({
    on(event, handler) {
      lifecycle.set(event, handler);
      return () => {};
    },
    registerMessageRenderer(type, renderer) {
      messageRenderer = { type, renderer };
    },
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, value) {
      command = value;
    },
    sendMessage(message, opts) {
      events.push(["message", message, opts]);
    },
  });

  const ctx = {
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: process.cwd(),
    signal: undefined,
    ui: {
      theme,
      notify(msg, type) {
        events.push(["notify", msg, type]);
      },
      async select(title, choices, opts) {
        events.push(["select", title, choices, opts]);
        if (selectQueue.length > 0) {
          const matcher = selectQueue.shift();
          return matcher ? choices.find(matcher) : undefined;
        }
        return choices[0];
      },
      async input(title, placeholder, opts) {
        events.push(["input", title, placeholder, opts]);
        return "focus on edge cases";
      },
      async editor(title) {
        events.push(["editor", title]);
        return "Editor drafted task";
      },
      custom(factory) {
        events.push(["custom:open"]);
        return new Promise((resolve, reject) => {
          let component;
          let resolved = false;
          const done = (value) => {
            if (resolved) return;
            resolved = true;
            component?.dispose?.();
            events.push(["custom:close"]);
            resolve(value);
          };
          component = factory(fakeTui, theme, keybindings, done);
          events.push(["custom:component", component]);
          if (component.render(100).join("\n").includes("Codex settings")) {
            const script = settingsScripts.shift() ?? ["\x1b"];
            Promise.resolve()
              .then(async () => {
                if (typeof script === "function") await script(component);
                else for (const key of script) component.handleInput(key);
              })
              .catch(reject);
          }
        });
      },
    },
  };

  return {
    ctx,
    events,
    theme,
    tool,
    command,
    messageRenderer,
    lifecycle,
    selectQueue,
    settingsScripts,
  };
}

test("/codex in TUI runs inside ctx.ui.custom live panel and sends one CustomMessage", async () => {
  const { command, ctx, events, lifecycle } = setup("tui");
  try {
    await command.handler("Inspect package.json", ctx);
    assert.ok(events.some(([type]) => type === "custom:open"));
    assert.ok(events.some(([type]) => type === "custom:close"));

    const componentEvent = events.find(([type]) => type === "custom:component");
    const panelLines = componentEvent[1].render(100).join("\n");
    assert.match(panelLines, /Codex/);
    assert.match(panelLines, /esc to cancel/);

    const sent = events.filter(([type]) => type === "message");
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1].customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sent[0][2], { triggerTurn: false });
    assert.match(sent[0][1].details.responseText, /Inspect package\.json/);
  } finally {
    await lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("/codex Escape cancellation notifies without injecting a CustomMessage", async (t) => {
  t.mock.method(CodexAppServerSession.prototype, "runTurn", async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new CodexAppServerError("Codex delegation was cancelled.", {
      cancelled: true,
    });
  });

  const { command, ctx, events } = setup("tui");
  await command.handler("Long task", ctx);

  assert.equal(events.filter(([type]) => type === "message").length, 0);
  assert.ok(
    events.some(
      ([type, msg, level]) =>
        type === "notify" && /cancelled/i.test(msg) && level === "info",
    ),
  );
});

test("message renderer displays single card with model, effort, collapsed step count, and expands all steps", () => {
  const { messageRenderer } = setup("tui");
  const styledTheme = {
    ...createTheme(),
    fg: (color, text) => (text ? `<${color}>${text}</${color}>` : text),
  };
  const message = {
    customType: CUSTOM_MESSAGE_TYPE,
    content: "context text",
    display: true,
    details: {
      delegated: true,
      task: "Audit auth",
      model: "GPT-5.4",
      effort: "high",
      status: "completed",
      durationMs: 2400,
      readOnly: true,
      plan: [
        { step: "Inspect tokens", status: "completed" },
        { step: "Verify expiry", status: "inProgress" },
      ],
      diff: {
        diff: "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n-old\n+new\n",
        files: ["src/auth.ts"],
        added: 1,
        removed: 1,
      },
      tokenUsage: {
        totalTokens: 14200,
        inputTokens: 10000,
        cachedInputTokens: 0,
        outputTokens: 4200,
        reasoningOutputTokens: 0,
      },
      activities: [
        "○ Thought for 0.8s — Checking auth tokens",
        "● Completed ($ cat src/auth.ts)",
        "\uf075 Found one edge case",
      ],
      responseText: "All checks passed.",
    },
  };

  const collapsed = messageRenderer
    .renderer(
      message,
      { expanded: false, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(120)
    .join("\n");
  assert.match(collapsed, /<success>✓ Codex<\/success>/);
  assert.match(collapsed, /<text>GPT-5\.4 \(high\)<\/text>/);
  assert.match(collapsed, /\[read-only\]/);
  assert.match(collapsed, /\+1 -1/);
  assert.match(collapsed, /14\.2k tok/);
  assert.match(collapsed, /2\.4s/);
  assert.match(collapsed, /3 steps, 1 file diff \(ctrl\+o to view steps\)/);
  assert.match(collapsed, /All checks passed\./);

  const expanded = messageRenderer
    .renderer(
      message,
      { expanded: true, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(120)
    .join("\n");
  assert.match(expanded, /✓ Inspect tokens/);
  assert.match(expanded, /Checking auth tokens/);
  assert.match(expanded, /Completed \(\$ cat src\/auth\.ts\)/);
  assert.match(expanded, /Found one edge case/);
  assert.match(expanded, /diff --git a\/src\/auth\.ts/);
});

test("codex tool renders call header with effort, partial progress, and collapsed 15-line Markdown preview", () => {
  const { tool, theme } = setup("tui");
  const state = {};

  const callText = tool
    .renderCall(
      {
        task: "Review project",
        model: "gpt-5.4",
        effort: "high",
        readOnly: true,
      },
      theme,
      { executionStarted: true, expanded: false, state },
    )
    .render(100)
    .join("\n");
  assert.match(callText, /codex gpt-5\.4 \(high\) \[read-only\]/);
  assert.match(callText, /Review project/);

  const partialText = tool
    .renderResult(
      {
        content: [{ type: "text", text: "Waiting for approval: npm test" }],
        details: {
          partial: true,
          phase: "permission",
          statusText: "Waiting for approval: npm test",
          model: "GPT-5.4",
          effort: "high",
          activities: ["● Completed ($ cat package.json)"],
          preview: "Line A\nLine B",
        },
      },
      { expanded: false, isPartial: true },
      theme,
      { state, isError: false, invalidate: () => {}, keyHint: () => "" },
    )
    .render(100)
    .join("\n");
  assert.match(partialText, /⚠ Waiting for approval: npm test/);
  assert.match(partialText, /GPT-5\.4 \(high\)/);
  assert.match(partialText, /Completed \(\$ cat package\.json\)/);
  assert.match(partialText, /Line B/);

  const longBody = Array.from(
    { length: 30 },
    (_, i) => `Item line ${i + 1}`,
  ).join("\n\n");
  const collapsed = tool
    .renderResult(
      {
        content: [{ type: "text", text: longBody }],
        details: {
          delegated: true,
          task: "Review project",
          model: "GPT-5.4",
          effort: "high",
          status: "completed",
          durationMs: 3100,
          activities: ["● Completed ($ cat package.json)"],
          responseText: longBody,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {
        state,
        isError: false,
        durationMs: 3100,
        invalidate: () => {},
        keyHint: () => "ctrl+o to expand",
      },
    )
    .render(100)
    .join("\n");
  assert.match(
    collapsed,
    /✓ Completed · GPT-5\.4 \(high\) · Took 3\.1s · 1 step/,
  );
  assert.match(collapsed, /more lines, ctrl\+o to expand/);
  assert.doesNotMatch(collapsed, /Item line 30/);

  const expanded = tool
    .renderResult(
      {
        content: [{ type: "text", text: longBody }],
        details: {
          delegated: true,
          task: "Review project",
          model: "GPT-5.4",
          effort: "high",
          status: "completed",
          durationMs: 3100,
          activities: ["● Completed ($ cat package.json)"],
          responseText: longBody,
        },
      },
      { expanded: true, isPartial: false },
      theme,
      {
        state,
        isError: false,
        durationMs: 3100,
        invalidate: () => {},
        keyHint: () => "ctrl+o to expand",
      },
    )
    .render(100)
    .join("\n");
  assert.match(expanded, /Completed \(\$ cat package\.json\)/);
  assert.match(expanded, /Item line 30/);
});

test("Codex settings apply without spawning for toggles, lazily discover options, and persist across instances", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-codex-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "codex.json");
  const options = { ...mockSessionOptions, settingsPath };
  const tui = setup("tui", options);
  const connect = t.mock.method(
    CodexAppServerSession.prototype,
    "ensureConnected",
  );
  t.after(() => tui.lifecycle.get("session_shutdown")());
  const open = async (script) => {
    tui.selectQueue.push((o) => o === "Settings...", null);
    tui.settingsScripts.push(script);
    await tui.command.handler("", tui.ctx);
    return tui.events.filter(([type]) => type === "select").at(-1)[1];
  };
  assert.match(
    await open(["\x1b[A", " ", "\x1b"]),
    /Ask · \+Pi context · idle$/,
  );
  assert.equal(connect.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
    codex: { permissions: "ask", shareContext: true },
  });

  assert.match(
    await open(async (panel) => {
      const screen = () => panel.render(100).join("\n");
      panel.handleInput("\x1b[B"); // Reasoning effort
      panel.handleInput("\r");
      assert.match(screen(), /Connecting to Codex/);
      for (let i = 0; i < 200 && !screen().includes("Deep reasoning"); i++)
        await delay(10);
      assert.match(screen(), /Deep reasoning/);
      for (const key of ["\x1b[B", "\x1b[B", "\x1b[B", "\r", "\x1b[A", "\r"])
        panel.handleInput(key);
      assert.match(screen(), /GPT-5\.4 Mini/);
      for (const key of "mini") panel.handleInput(key);
      panel.handleInput("\r");
      assert.match(screen(), /Reasoning effort\s+Default \(low\)/);
      panel.handleInput("\x1b");
    }),
    /GPT-5\.4 Mini \(low\) · Ask · \+Pi context · active session$/,
  );
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(
    JSON.parse(readFileSync(settingsPath, "utf8")).codex.model,
    "gpt-5.4-mini",
  );

  const rpc = setup("rpc", options);
  t.after(() => rpc.lifecycle.get("session_shutdown")());
  rpc.selectQueue.push(
    (o) => o === "Settings...",
    (o) => o === "Model: gpt-5.4-mini",
    null, // leave the model unchanged
    null,
    null,
  );
  await rpc.command.handler("", rpc.ctx);
  assert.equal(connect.mock.callCount(), 2);
  assert.ok(
    rpc.events.some(
      ([type, title, choices]) =>
        type === "select" &&
        title.endsWith("› Model") &&
        choices.some((o) => o.startsWith("✓ GPT-5.4 Mini")),
    ),
  );
  await rpc.command.handler("Use the saved model", rpc.ctx);
  assert.match(
    rpc.events.find(([type]) => type === "message")[1].details.responseText,
    /gpt-5\.4-mini\/low/,
  );
});

test("Codex falls back from a stale saved model in delegation and review and warns once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-codex-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "codex.json");
  writeFileSync(settingsPath, JSON.stringify({ codex: { model: "gone" } }));
  const { ctx, events, lifecycle, tool } = setup("rpc", {
    ...mockSessionOptions,
    settingsPath,
  });
  t.after(() => lifecycle.get("session_shutdown")());
  const review = await tool.execute(
    "review",
    { review: { target: "uncommittedChanges" } },
    undefined,
    undefined,
    ctx,
  );
  assert.match(review.content[0].text, /model=gpt-5\.4/);
  const turn = await tool.execute(
    "turn",
    { task: "test fallback" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(turn.content[0].text, /gpt-5\.4\/medium/);
  assert.deepEqual(
    events.filter(
      ([type, , level]) => type === "notify" && level === "warning",
    ),
    [
      [
        "notify",
        'Saved Codex model "gone" is unavailable; using default.',
        "warning",
      ],
    ],
  );
});

test("Codex RPC delegation skips ctx.ui.custom", async () => {
  const rpcSetup = setup("rpc");
  try {
    await rpcSetup.command.handler("RPC task", rpcSetup.ctx);
    assert.equal(
      rpcSetup.events.some(([type]) => type === "custom:open"),
      false,
    );
    assert.equal(
      rpcSetup.events.filter(([type]) => type === "message").length,
      1,
    );
  } finally {
    await rpcSetup.lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      rpcSetup.ctx,
    );
  }
});

test("codex tool runs native review target and CodexLivePanel supports Enter steering", async () => {
  const { tool, command, ctx, events, theme, lifecycle } = setup("tui");
  try {
    const reviewCall = tool
      .renderCall({ review: { target: "baseBranch", branch: "main" } }, theme, {
        executionStarted: false,
        expanded: false,
        state: {},
      })
      .render(100)
      .join("\n");
    assert.match(reviewCall, /codex \[review: baseBranch\] \[read-only\]/);

    const reviewRes = await tool.execute(
      "rev-1",
      { review: { target: "uncommittedChanges" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(reviewRes.isError, undefined);
    assert.match(
      reviewRes.content[0].text,
      /target=uncommittedChanges\): Found 1 P1 issue\./,
    );

    // Trigger Enter steering while /codex is waiting on [wait-steer].
    const turnPromise = command.handler("[wait-steer] [with-plan] audit", ctx);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const componentEvent = [...events]
      .reverse()
      .find(([type]) => type === "custom:component");
    assert.ok(componentEvent);
    const liveLines = componentEvent[1].render(100).join("\n");
    assert.match(
      liveLines,
      /enter to steer · ctrl\+o to expand steps · esc to cancel/,
    );
    assert.match(liveLines, /✓ Inspect package\.json/);
    componentEvent[1].handleInput("\x0f");
    assert.match(
      componentEvent[1].render(100).join("\n"),
      /ctrl\+o to collapse steps/,
    );
    componentEvent[1].handleInput("\x0f");
    componentEvent[1].handleInput("\r");

    await turnPromise;
    assert.ok(events.some(([type]) => type === "input"));
    const sent = events.filter(([type]) => type === "message");
    assert.equal(sent.length, 1);
    assert.match(
      sent[0][1].details.responseText,
      /steered=focus on edge cases/,
    );
  } finally {
    await lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("message renderer shows the +ctx badge and a shared-context footer when Pi context was sent", () => {
  const { messageRenderer } = setup("tui");
  const message = {
    customType: CUSTOM_MESSAGE_TYPE,
    content: "context text",
    display: true,
    details: {
      delegated: true,
      task: "Fix cache key",
      status: "completed",
      contextMessages: 4,
      contextOmitted: 2,
      activities: [],
      responseText: "Done.",
    },
  };
  const render = (expanded) =>
    messageRenderer
      .renderer(
        message,
        { expanded, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
        createTheme(),
      )
      .render(120)
      .join("\n");

  assert.match(render(false), /Codex · \+ctx/);
  assert.doesNotMatch(render(false), /Shared Pi context/);
  assert.match(
    render(true),
    /Shared Pi context: 4 messages \(2 older omitted\)/,
  );
});

const questions = [
  {
    id: "db",
    header: "Database",
    question: "Which database?",
    isOther: true,
    isSecret: false,
    options: [
      { label: "SQLite (Recommended)", description: "Local file" },
      { label: "Postgres", description: "Server" },
    ],
  },
  {
    id: "name",
    header: "Name",
    question: "Project name?",
    isOther: false,
    isSecret: false,
    options: [],
  },
];

test("toAgentQuestion maps Codex questions onto the shared question shape", () => {
  assert.deepEqual(toAgentQuestion(questions[0]), {
    id: "db",
    question: "Which database?",
    header: "Database",
    options: [
      { label: "SQLite (Recommended)", description: "Local file" },
      { label: "Postgres", description: "Server" },
    ],
    allowOther: true,
    secret: false,
    warning: undefined,
  });
  const strict = toAgentQuestion({
    ...questions[0],
    isOther: false,
    isSecret: true,
  });
  assert.equal(strict.allowOther, false);
  assert.equal(strict.secret, true);
  assert.match(strict.warning, /visible on screen/);

  // Free-text secret questions use native masked input without a redundant warning.
  const secretText = toAgentQuestion({
    ...questions[1],
    isSecret: true,
  });
  assert.equal(secretText.secret, true);
  assert.equal(secretText.warning, undefined);
});

test("codex tool answers request_user_input from the shared TUI question panel", async () => {
  const { tool, ctx, events, lifecycle } = setup("tui");
  try {
    const running = tool.execute(
      "call-q-tui",
      { task: "[need-question] pick" },
      undefined,
      undefined,
      ctx,
    );
    const panelFor = async (pattern) => {
      for (let i = 0; i < 100; i++) {
        const found = [...events]
          .reverse()
          .find(
            ([type, component]) =>
              type === "custom:component" &&
              pattern.test(component.render(100).join("\n")),
          );
        if (found) return found[1];
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`panel matching ${pattern} never opened`);
    };
    const panel = await panelFor(/Which database\?/);
    assert.match(panel.render(100).join("\n"), /Codex asks/);
    panel.handleInput("\r"); // recommended SQLite
    // Q2 has no options, so it opens straight into the editor.
    for (const ch of "demo") panel.handleInput(ch);
    panel.handleInput("\r");
    const result = await running;
    assert.match(result.content[0].text, /db=SQLite name=demo/);
  } finally {
    await lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("codex tool answers request_user_input via fallback dialogs in RPC mode, even in read-only mode", async () => {
  const { tool, ctx, lifecycle } = setup("rpc");
  try {
    const asked = [];
    ctx.ui.select = async (title, options) => {
      asked.push([title, options]);
      // Q2 has no options: pick "Other" to type the name.
      return (
        options.find((option) => option.startsWith("Postgres")) ?? options[0]
      );
    };
    ctx.ui.input = async () => "demo";
    ctx.ui.editor = async () => "demo";
    const result = await tool.execute(
      "call-q",
      { task: "[need-question] pick", readOnly: true },
      undefined,
      undefined,
      ctx,
    );
    assert.match(result.content[0].text, /db=Postgres name=demo/);
    assert.equal(asked.length, 2);
    assert.deepEqual(asked[0][1], [
      "SQLite (recommended) — Local file",
      "Postgres — Server",
      "Type something.",
      "Skip (let Codex decide)",
      "Finish questions",
    ]);
  } finally {
    await lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});
