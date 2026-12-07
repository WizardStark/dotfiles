import { commandUsage } from "./lib/command-usage.ts";
import { resolveSubagentAuth, type SubagentAuth } from "./lib/subagent-auth.ts";
import { createSessionWork, isCancelledWork } from "./lib/session-work.ts";
import { domainRenderers } from "./lib/domain-tool-renderers.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { getStatuslineSessionKey } from "./statusline/registry.ts";
import {
  buildSubagentMetrics,
  extractFinalAssistantText,
  runSubagentProcess,
} from "./lib/subagent-runtime.ts";
import { getScopedThinkingLevel, getSelectableModels } from "./lib/model-ref.ts";
import { readWorkflowMode } from "./lib/workflow-mode.ts";

const ADVISOR_MESSAGE_TYPE = "advisor-task-packet";
const ASTRA_PROVIDER = "github-copilot";
const ASTRA_MODEL = "gpt-6.2-astra";
const PACKET_MARKER = "<!-- pi-advisor-task-packet -->";
const ADVISOR_CHILD_MARKER = "PI_THREE_TIER_ADVISOR_CHILD";

type AdvisorActivityEvent = {
  id: string;
  sessionKey: string;
  phase: "start" | "update" | "end";
  model: string;
  message?: unknown;
  turn?: number;
  error?: string;
};

const ADVISOR_SYSTEM_PROMPT = `You are Astra, a high-risk implementation advisor inside Pi.
Return only a concise structured task packet in Markdown with exactly these sections:
## Objective
## Invariants / Risks
## Scope / Non-goals
## Recommended Delegation Slices
## Validation
## Escalation / Review Triggers

You may use relevant Pi tools and inspect repository evidence to ground your advice. Do not edit files, delegate to other agents, read dotenv or other secret files, or cause external side effects. Never expose credentials. Preserve uncertainty as an escalation trigger.`;

function redactCredentials(prompt: string): string {
  return prompt
    .replace(/(bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password|credential)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function modelArg(model: { provider: string; id: string }, thinkingLevel = "high"): string {
  return thinkingLevel === "off"
    ? `${model.provider}/${model.id}`
    : `${model.provider}/${model.id}:${thinkingLevel}`;
}

async function runAdvisor(
  ctx: ExtensionContext,
  task: string,
  signal?: AbortSignal,
  activitySessionKey?: string,
  onActivity?: (event: AdvisorActivityEvent) => void,
): Promise<{ packet: string; model: string; isError?: boolean; metrics?: ReturnType<typeof buildSubagentMetrics> }> {
  const selectableModels = getSelectableModels(ctx);
  const active = ctx.model && selectableModels.find(
    (model) => model.provider === ctx.model!.provider && model.id === ctx.model!.id,
  );
  const astra = selectableModels.find(
    (model) => model.provider === ASTRA_PROVIDER && model.id === ASTRA_MODEL,
  );
  const candidates = [astra, active].filter(
    (model, index, all): model is NonNullable<typeof model> => Boolean(model) && all.indexOf(model) === index,
  );
  let advisor: NonNullable<typeof active> | undefined;
  let auth: SubagentAuth = {};
  let authError = "No Astra or active model is available for advisor_design.";
  for (const candidate of candidates) {
    try {
      auth = await resolveSubagentAuth(ctx, candidate);
      advisor = candidate;
      break;
    } catch (error) {
      authError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!advisor) throw new Error(authError);

  const model = `${advisor.provider}/${advisor.id}`;
  const activity = {
    id: `advisor-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sessionKey: activitySessionKey ?? "ephemeral",
    model,
  };
  onActivity?.({ ...activity, phase: "start" });

  try {
    const run = await runSubagentProcess({
    cwd: ctx.cwd,
    prompt: `Prepare the task packet for this request:\n\n${task.trim()}`,
    modelArg: modelArg(advisor, getScopedThinkingLevel(ctx, advisor) ?? "high"),
    providerName: advisor.provider,
    apiKey: auth.apiKey,
    authHeaders: auth.headers,
    authBaseUrl: auth.baseUrl,
    authEnv: auth.env,
    systemPrompt: `${ADVISOR_SYSTEM_PROMPT}\n\nParent system prompt (reference context only; credentials redacted):\n${redactCredentials(ctx.getSystemPrompt())}`,
    env: { [ADVISOR_CHILD_MARKER]: "1" },
    signal,
    onEvent: (() => {
      let assistantTurn = 0;
      return (event: unknown) => {
      if (!event || typeof event !== "object") return;
      const record = event as {
        type?: unknown;
        turnIndex?: unknown;
        message?: unknown;
        assistantMessageEvent?: { partial?: unknown };
      };
      if (record.type === "turn_start") {
        assistantTurn = typeof record.turnIndex === "number" ? record.turnIndex + 1 : assistantTurn + 1;
        return;
      }
      const message = record.type === "message_update"
        ? record.assistantMessageEvent?.partial
        : record.type === "message_end"
          ? record.message
          : undefined;
      if (message && typeof message === "object" && (message as { role?: unknown }).role === "assistant") {
        // A child turn has one assistant response; subsequent stream snapshots replace it.
        if (assistantTurn === 0) assistantTurn = 1;
        onActivity?.({ ...activity, phase: "update", message, turn: assistantTurn });
      }
    };
    })(),
  });
  const final = extractFinalAssistantText(
    [
      ...run.messages,
      ...(run.turnEndMessage ? [run.turnEndMessage] : []),
      ...(run.agentEndMessage ? [run.agentEndMessage] : []),
    ],
    run.streamedText,
  );
    const isError = !final.text || run.stopReason !== "stop" || run.exitCode !== 0;
    const packet = isError ? `Advisor failed: ${run.errorMessage ?? "No completed task packet was returned."}` : final.text.trim();
    onActivity?.({ ...activity, phase: "end", error: isError ? packet : undefined });
    return { packet, model, isError, metrics: buildSubagentMetrics(run) };
  } catch (error) {
    onActivity?.({
      ...activity,
      phase: "end",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

function packetContent(packet: string): string {
  return `${PACKET_MARKER}\n\n## Astra advisor task packet\n\n${packet}`;
}

function packetDetails(result: Awaited<ReturnType<typeof runAdvisor>>, source: "tool" | "command", id: string = randomUUID()) {
  return {
    id,
    source,
    advisor: result.model,
    generatedAt: Date.now(),
    subagentMetrics: result.metrics,
  };
}

function emitAdvisorMetrics(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  details: ReturnType<typeof packetDetails>,
): void {
  pi.events.emit("subagent:metrics", {
    id: details.id,
    generatedAt: details.generatedAt,
    sessionKey: getStatuslineSessionKey(ctx),
    subagentMetrics: details.subagentMetrics,
  });
}

export default function threeTierRouting(pi: ExtensionAPI) {
  // The advisor subprocess loads extensions too; don't give it a way to call itself.
  if (process.env[ADVISOR_CHILD_MARKER] === "1") return;
  const sessionWork = createSessionWork(pi);
  let sessionGeneration = 0;
  let activeSessionGeneration: number | undefined;
  let activeSessionKey: string | undefined;

  pi.on("session_start", async (_event, ctx) => {
    activeSessionGeneration = ++sessionGeneration;
    activeSessionKey = getStatuslineSessionKey(ctx);
  });

  pi.on("session_shutdown", () => {
    activeSessionGeneration = undefined;
    activeSessionKey = undefined;
  });

  pi.on("session_tree", (_event, ctx) => {
    activeSessionGeneration = ++sessionGeneration;
    activeSessionKey = getStatuslineSessionKey(ctx);
  });

  const runAdvisorWithActivity = (
    ctx: ExtensionContext,
    task: string,
    signal?: AbortSignal,
  ) => {
    const generation = activeSessionGeneration;
    const sessionKey = activeSessionKey;
    const work = sessionWork.start(signal);
    return runAdvisor(ctx, task, work.signal, sessionKey, (activity) => {
      // A child may finish after its parent session is replaced. Do not let its
      // late events appear in the new session's activity panel.
      if (
        generation !== undefined &&
        generation === activeSessionGeneration &&
        sessionKey === activeSessionKey
      ) {
        pi.events.emit("subagent:activity", activity);
      }
    }).then((result) => {
      work.assertCurrent();
      return result;
    }).catch((error) => {
      work.assertCurrent();
      throw error;
    }).finally(() => work.dispose());
  };

  pi.registerTool({
    name: "advisor_design",
    exposure: "model-only",
    label: "Astra advisor design",
    ...domainRenderers("advisor", "Astra advisor"),
    description: "Consult Astra for independent advice on a concrete, consequential design or implementation decision.",
    promptGuidelines: [
      "Use advisor_design when the user asks for Astra, or when an independent assessment of a specific unresolved risk or trade-off could materially change the approach. Skip routine work and do not call it just because /skill:grill-me was invoked.",
      "For advisor_design, provide a focused question, relevant findings, and constraints rather than forwarding the entire user prompt. Treat the packet as advice; do not repeat a consultation already available for the same decision.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "A focused decision or risk to assess, with relevant findings and constraints." }),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (await readWorkflowMode() === "plain") {
        throw new Error("Consulting the advisor is disabled in plain mode.");
      }
      onUpdate?.({ content: [{ type: "text", text: "Preparing Astra task packet…" }], details: { phase: "advising" } });
      const result = await runAdvisorWithActivity(ctx, params.task, signal);
      const details = packetDetails(result, "tool", _toolCallId);
      emitAdvisorMetrics(pi, ctx, details);
      return {
        usage: result.metrics?.usage,
        isError: result.isError,
        content: [{ type: "text", text: packetContent(result.packet) }],
        details,
      };
    },
  });

  pi.registerCommand("advisor", {
    description: "Run Astra advisor and inject a task packet. Usage: /advisor [task]",
    handler: async (args, ctx) => {
      const task = args.trim();
      if (!task) {
        ctx.ui.notify("Usage: /advisor [task]", "error");
        return;
      }
      const work = sessionWork.start(ctx.signal);
      const recordUsage = commandUsage(pi, "advisor", work);
      try {
        if (await readWorkflowMode() === "plain") {
          ctx.ui.notify("Consulting the advisor is disabled in plain mode.", "warning");
          return;
        }
        work.assertCurrent();
        work.signal.throwIfAborted();
        const result = await runAdvisorWithActivity(ctx, task, work.signal);
        work.assertCurrent();
        work.signal.throwIfAborted();
        recordUsage(result.metrics);
        const details = packetDetails(result, "command");
        emitAdvisorMetrics(pi, ctx, details);
        if (result.isError) {
          pi.appendEntry("subagent-usage", details);
          ctx.ui.notify(result.packet, "error");
          return;
        }
        pi.sendMessage({
          customType: ADVISOR_MESSAGE_TYPE,
          content: packetContent(result.packet),
          display: true,
          details,
        });
      } catch (error) {
        if (!work.isCurrent() || isCancelledWork(error)) return;
        ctx.ui.notify(`Astra advisor failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        work.dispose();
      }
    },
  });
}
