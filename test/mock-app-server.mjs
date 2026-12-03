import { createInterface } from "node:readline";

let threadCounter = 0;
const threads = new Map();
let turnCount = 0;
let nextRequestId = 1000;
let activeTurnId = null;
let activeTurnThreadId = null;
let activeSlowTimer = null;
let activeSteerResolve = null;
let activeSteeredNotes = [];
let experimentalApiEnabled = false;
const compactedThreads = new Set();
const pendingServerRequests = new Map();

const page1Models = [
  {
    id: "gpt-5.4",
    model: "gpt-5.4",
    displayName: "GPT-5.4",
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast responses" },
      { reasoningEffort: "medium", description: "Balanced reasoning" },
      { reasoningEffort: "high", description: "Deep reasoning" },
      { reasoningEffort: "xhigh", description: "Maximum reasoning" },
    ],
  },
  {
    id: "hidden-internal",
    model: "hidden-internal",
    displayName: "Hidden Model",
    hidden: true,
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [],
  },
];

const page2Models = [
  {
    id: "gpt-5.4-mini",
    model: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast responses" },
      { reasoningEffort: "medium", description: "Balanced reasoning" },
    ],
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendServerRequest(method, params) {
  const id = nextRequestId++;
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function runMockTurn(threadId, turnId, params) {
  activeTurnId = turnId;
  activeTurnThreadId = threadId;
  activeSteeredNotes = [];
  const inputItems = Array.isArray(params?.input) ? params.input : [];
  const skillInput = inputItems.find((item) => item?.type === "skill");
  const textInput = inputItems.find((item) => item?.type === "text");
  const text = textInput?.text ?? "";
  const model = params?.model ?? "gpt-5.4";
  const effort = params?.effort ?? "medium";
  const sandboxType = params?.sandboxPolicy?.type ?? "unknown";
  const networkAccess = String(params?.sandboxPolicy?.networkAccess ?? "unset");
  const reviewer = params?.approvalsReviewer ?? "unset";
  const collabMode = params?.collaborationMode?.mode;

  // Live plan update
  if (text.includes("[with-plan]")) {
    send({
      jsonrpc: "2.0",
      method: "turn/plan/updated",
      params: {
        threadId,
        turnId,
        explanation: "Breaking task into steps",
        plan: [
          { step: "Inspect package.json", status: "completed" },
          { step: "Patch src/index.ts", status: "inProgress" },
          { step: "Run test suite", status: "pending" },
        ],
      },
    });
  }

  // 1. Reasoning with summary delta
  const reasoningId = `reason-${turnCount}`;
  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: { type: "reasoning", id: reasoningId, summary: [], content: [] },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "item/reasoning/summaryTextDelta",
    params: {
      threadId,
      turnId,
      itemId: reasoningId,
      delta: "**Inspecting repository files**\nChecking package.json",
    },
  });
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now() + 200,
      item: {
        type: "reasoning",
        id: reasoningId,
        summary: ["**Inspecting repository files**\nChecking package.json"],
        content: [],
      },
    },
  });

  // 2. Intermediate commentary agentMessage (unless legacy-phase test)
  if (!text.includes("[legacy-phase]")) {
    const commentaryId = `commentary-${turnCount}`;
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "agentMessage",
          id: commentaryId,
          text: "",
          phase: "commentary",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: {
        threadId,
        turnId,
        itemId: commentaryId,
        delta: "Checking package.json first...",
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage",
          id: commentaryId,
          text: "Checking package.json first...",
          phase: "commentary",
        },
      },
    });
  }

  // 3. Command execution item
  const cmdId = `cmd-${turnCount}`;
  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: {
        type: "commandExecution",
        id: cmdId,
        command: "cat package.json",
        cwd: process.cwd(),
        status: "inProgress",
      },
    },
  });

  let approvalSummary = "";

  if (text.includes("[need-cmd-approval]")) {
    const res = await sendServerRequest(
      "item/commandExecution/requestApproval",
      {
        kind: "command",
        threadId,
        turnId,
        itemId: cmdId,
        startedAtMs: Date.now(),
        command: "npm test",
        cwd: process.cwd(),
        reason: "Run test suite",
      },
    );
    approvalSummary += ` cmdApproval=${res?.decision ?? "unknown"}`;
  }

  if (text.includes("[need-file-approval]")) {
    const fileItemId = `file-${turnCount}`;
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "fileChange",
          id: fileItemId,
          status: "inProgress",
          changes: [
            {
              path: `${process.cwd()}/src/index.ts`,
              kind: "update",
              diff: "--- a/src/index.ts\n+++ b/src/index.ts\n+const ok = true;\n-const ok = false;\n",
            },
          ],
        },
      },
    });
    const res = await sendServerRequest("item/fileChange/requestApproval", {
      threadId,
      turnId,
      itemId: fileItemId,
      startedAtMs: Date.now(),
      reason: "Apply patch",
    });
    approvalSummary += ` fileApproval=${res?.decision ?? "unknown"}`;
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "fileChange",
          id: fileItemId,
          status: res?.decision === "decline" ? "declined" : "completed",
          changes: [
            {
              path: `${process.cwd()}/src/index.ts`,
              kind: "update",
              diff: "+const ok = true;\n-const ok = false;\n",
            },
          ],
        },
      },
    });
  }

  if (text.includes("[need-perm-approval]")) {
    const res = await sendServerRequest("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: `perm-${turnCount}`,
      environmentId: null,
      startedAtMs: Date.now(),
      cwd: process.cwd(),
      reason: "Need network access",
      permissions: { network: { enabled: true }, fileSystem: null },
    });
    approvalSummary += ` permScope=${res?.scope ?? "none"} permNet=${Boolean(res?.permissions?.network?.enabled)}`;
  }

  if (text.includes("[need-question]")) {
    const res = await sendServerRequest("item/tool/requestUserInput", {
      threadId,
      turnId,
      itemId: `q-${turnCount}`,
      questions: [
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
        { id: "name", header: "Name", question: "Project name?" },
      ],
      isBlocking: true,
      autoResolutionMs: null,
    });
    const db = res?.answers?.db?.answers?.join("|") ?? "none";
    const name = res?.answers?.name?.answers?.join("|") ?? "none";
    approvalSummary += ` db=${db} name=${name}`;
  }

  if (text.includes("[need-non-approval]")) {
    const elicit = await sendServerRequest("mcpServer/elicitation/request", {
      threadId,
      turnId,
      serverName: "docs-mcp",
      mode: "form",
      message: "Enter token",
      requestedSchema: {},
    });
    const userInput = await sendServerRequest("item/tool/requestUserInput", {
      threadId,
      turnId,
      itemId: `q-${turnCount}`,
      questions: [],
      isBlocking: true,
      autoResolutionMs: null,
    });
    approvalSummary += ` elicit=${elicit?.action ?? "none"} userInputKeys=${Object.keys(userInput?.answers ?? {}).length}`;
  }

  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: {
        type: "commandExecution",
        id: cmdId,
        command: "cat package.json",
        cwd: process.cwd(),
        status: "completed",
        exitCode: 0,
      },
    },
  });

  if (text.includes("[with-diff]")) {
    send({
      jsonrpc: "2.0",
      method: "turn/diff/updated",
      params: {
        threadId,
        turnId,
        diff: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1,2 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n",
      },
    });
  }

  if (text.includes("[wait-steer]")) {
    await new Promise((resolve) => {
      activeSteerResolve = resolve;
      activeSlowTimer = setTimeout(() => {
        activeSlowTimer = null;
        activeSteerResolve = null;
        resolve();
      }, 2_000);
    });
    if (activeTurnId !== turnId) return;
  }

  if (text.includes("[slow]")) {
    await new Promise((resolve) => {
      activeSlowTimer = setTimeout(() => {
        activeSlowTimer = null;
        resolve();
      }, 5_000);
    });
    if (activeTurnId !== turnId) {
      return;
    }
  }

  send({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: {
      threadId,
      turnId,
      tokenUsage: {
        last: {
          totalTokens: 14200,
          inputTokens: 10000,
          cachedInputTokens: 4000,
          cacheWriteInputTokens: 0,
          outputTokens: 3200,
          reasoningOutputTokens: 1000,
        },
        total: {
          totalTokens: 14200,
          inputTokens: 10000,
          cachedInputTokens: 4000,
          cacheWriteInputTokens: 0,
          outputTokens: 3200,
          reasoningOutputTokens: 1000,
        },
        modelContextWindow: 200000,
      },
    },
  });

  const steerSummary =
    activeSteeredNotes.length > 0
      ? ` steered=${activeSteeredNotes.join("|")}`
      : "";
  const collabSummary = collabMode ? ` collab=${collabMode}` : "";
  const skillSummary = skillInput
    ? ` skill=${skillInput.name}:${skillInput.path}`
    : "";
  const compactSummary = compactedThreads.has(threadId)
    ? " compacted=true"
    : "";
  const reply = `Turn ${turnCount} on ${threadId} (${model}/${effort} sandbox=${sandboxType} net=${networkAccess} reviewer=${reviewer})${collabSummary}${skillSummary}${compactSummary}${approvalSummary}${steerSummary}: ${text}`;
  const finalId = `final-${turnCount}`;
  const phase = text.includes("[legacy-phase]") ? null : "final_answer";

  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: { type: "agentMessage", id: finalId, text: "", phase },
    },
  });

  const mid = Math.ceil(reply.length / 2);
  for (const chunk of [reply.slice(0, mid), reply.slice(mid)]) {
    send({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId: finalId, delta: chunk },
    });
  }

  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: "agentMessage", id: finalId, text: reply, phase },
    },
  });

  activeTurnId = null;
  activeTurnThreadId = null;
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        error: null,
        durationMs: 120,
      },
    },
  });
}

async function runMockReview(threadId, turnId, params) {
  activeTurnId = turnId;
  activeTurnThreadId = threadId;
  const meta = threads.get(threadId) ?? {};
  const target = params?.target ?? { type: "uncommittedChanges" };

  send({
    jsonrpc: "2.0",
    method: "item/started",
    params: {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: {
        type: "enteredReviewMode",
        id: `rev-in-${turnCount}`,
        review: "",
      },
    },
  });

  const targetDesc =
    target.type === "baseBranch"
      ? `baseBranch:${target.branch}`
      : target.type === "commit"
        ? `commit:${target.sha}`
        : target.type === "custom"
          ? `custom:${target.instructions}`
          : "uncommittedChanges";

  const reviewBody = `Review on ${threadId} (sandbox=${meta.sandbox} model=${meta.model} effort=${meta.effort} target=${targetDesc}): Found 1 P1 issue.`;

  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: {
        type: "exitedReviewMode",
        id: `rev-out-${turnCount}`,
        review: reviewBody,
      },
    },
  });

  activeTurnId = null;
  activeTurnThreadId = null;
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        error: null,
        durationMs: 95,
      },
    },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (
    typeof msg.id === "number" &&
    ("result" in msg || "error" in msg) &&
    pendingServerRequests.has(msg.id)
  ) {
    const resolve = pendingServerRequests.get(msg.id);
    pendingServerRequests.delete(msg.id);
    resolve(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    experimentalApiEnabled = Boolean(msg.params?.capabilities?.experimentalApi);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "codex-mock/0.172.0" },
    });
    return;
  }

  if (msg.method === "skills/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            cwd: msg.params?.cwds?.[0] ?? process.cwd(),
            errors: [],
            skills: [
              {
                name: "deploy-staging",
                path: "/repo/.agents/skills/deploy-staging/SKILL.md",
                description: "Deploy current branch to staging",
                interface: { shortDescription: "Deploy branch to staging" },
                enabled: true,
                scope: "repo",
              },
              {
                name: "disabled-skill",
                path: "/repo/.agents/skills/disabled/SKILL.md",
                description: "Should not appear",
                enabled: false,
                scope: "repo",
              },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "collaborationMode/list") {
    if (process.argv.includes("--no-collab") || !experimentalApiEnabled) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            name: "Default",
            mode: "default",
            model: null,
            reasoning_effort: null,
          },
          { name: "Plan", mode: "plan", model: null, reasoning_effort: null },
        ],
      },
    });
    return;
  }

  if (msg.method === "thread/compact/start") {
    const tid = msg.params?.threadId;
    if (!tid || !threads.has(tid)) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Unknown thread" },
      });
      return;
    }
    compactedThreads.add(tid);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {},
    });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "model/list") {
    const cursor = msg.params?.cursor ?? null;
    if (!cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { data: page1Models, nextCursor: "page-2" },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { data: page2Models, nextCursor: null },
      });
    }
    return;
  }

  if (msg.method === "thread/start") {
    threadCounter += 1;
    const id = `mock-thread-${process.pid}-${threadCounter}`;
    const sandboxMode = msg.params?.sandbox ?? "workspace-write";
    const model = msg.params?.model ?? "gpt-5.4";
    const effort = msg.params?.config?.model_reasoning_effort ?? "medium";
    threads.set(id, { sandbox: sandboxMode, model, effort });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id },
        model,
        modelProvider: "openai",
        cwd: msg.params?.cwd ?? process.cwd(),
        approvalPolicy: msg.params?.approvalPolicy ?? "on-request",
        approvalsReviewer: msg.params?.approvalsReviewer ?? "user",
        sandbox:
          sandboxMode === "read-only"
            ? { type: "readOnly", networkAccess: false }
            : {
                type: "workspaceWrite",
                writableRoots: [msg.params?.cwd ?? process.cwd()],
                networkAccess: true,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              },
        reasoningEffort: effort,
      },
    });
    return;
  }

  if (msg.method === "turn/start") {
    turnCount += 1;
    const turnId = `turn-${turnCount}`;
    const targetThreadId = msg.params?.threadId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        turn: { id: turnId, status: "inProgress", error: null },
      },
    });
    void runMockTurn(targetThreadId, turnId, msg.params);
    return;
  }

  if (msg.method === "review/start") {
    turnCount += 1;
    const turnId = `review-turn-${turnCount}`;
    const targetThreadId = msg.params?.threadId;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        turn: { id: turnId, status: "inProgress", error: null },
        reviewThreadId: targetThreadId,
      },
    });
    void runMockReview(targetThreadId, turnId, msg.params);
    return;
  }

  if (msg.method === "turn/steer") {
    if (msg.params?.expectedTurnId !== activeTurnId) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "Active turn id mismatch" },
      });
      return;
    }
    const text = msg.params?.input?.[0]?.text ?? "";
    if (text) activeSteeredNotes.push(text);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { turnId: activeTurnId },
    });
    if (activeSteerResolve) {
      if (activeSlowTimer) {
        clearTimeout(activeSlowTimer);
        activeSlowTimer = null;
      }
      const resolve = activeSteerResolve;
      activeSteerResolve = null;
      resolve();
    }
    return;
  }

  if (msg.method === "turn/interrupt") {
    if (activeSlowTimer) {
      clearTimeout(activeSlowTimer);
      activeSlowTimer = null;
    }
    const interruptedId = msg.params?.turnId ?? activeTurnId;
    const targetThreadId = msg.params?.threadId ?? activeTurnThreadId;
    activeTurnId = null;
    activeTurnThreadId = null;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (interruptedId) {
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: targetThreadId,
          turn: {
            id: interruptedId,
            status: "interrupted",
            error: null,
            durationMs: 60,
          },
        },
      });
    }
  }
});
