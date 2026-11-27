import { createInterface } from "node:readline";

let threadId = null;
let turnCount = 0;
let nextRequestId = 1000;
let activeTurnId = null;
let activeSlowTimer = null;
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

async function runMockTurn(turnId, params) {
  activeTurnId = turnId;
  const text = params?.input?.[0]?.text ?? "";
  const model = params?.model ?? "gpt-5.4";
  const effort = params?.effort ?? "medium";
  const sandboxType = params?.sandboxPolicy?.type ?? "unknown";
  const networkAccess = String(params?.sandboxPolicy?.networkAccess ?? "unset");
  const reviewer = params?.approvalsReviewer ?? "unset";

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

  const reply = `Turn ${turnCount} on ${threadId} (${model}/${effort} sandbox=${sandboxType} net=${networkAccess} reviewer=${reviewer})${approvalSummary}: ${text}`;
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
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { userAgent: "codex-mock/0.172.0" },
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
    threadId = `mock-thread-${process.pid}`;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: { id: threadId },
        model: "gpt-5.4",
        modelProvider: "openai",
        cwd: msg.params?.cwd ?? process.cwd(),
        approvalPolicy: msg.params?.approvalPolicy ?? "on-request",
        approvalsReviewer: msg.params?.approvalsReviewer ?? "user",
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [msg.params?.cwd ?? process.cwd()],
          networkAccess: true,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        reasoningEffort: "medium",
      },
    });
    return;
  }

  if (msg.method === "turn/start") {
    turnCount += 1;
    const turnId = `turn-${turnCount}`;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        turn: { id: turnId, status: "inProgress", error: null },
      },
    });
    void runMockTurn(turnId, msg.params);
    return;
  }

  if (msg.method === "turn/interrupt") {
    if (activeSlowTimer) {
      clearTimeout(activeSlowTimer);
      activeSlowTimer = null;
    }
    const interruptedId = msg.params?.turnId ?? activeTurnId;
    activeTurnId = null;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    if (interruptedId) {
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId,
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
