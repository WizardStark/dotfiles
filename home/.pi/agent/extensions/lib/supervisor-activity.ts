import type { AssistantMessage } from "@earendil-works/pi-ai";

export interface DelegationToolEvent {
  kind: "start" | "end";
  toolName: string;
  summary?: string;
  result?: string;
  isError?: boolean;
  toolCallId?: string;
}

export interface ActiveDelegation {
  id: string;
  title: string;
  workerModel: string;
  phase: string;
  role: "worker" | "scout" | "advisor";
  startedAt?: number;
  turns?: number;
  assistantTurns?: Map<number, AssistantMessage>;
  currentTool?: string;
  detailText?: string;
  recentActivity?: string[];
  recentToolEvents?: DelegationToolEvent[];
}

export type SubagentProgress = {
  turns?: number;
  currentTool?: string;
  lastActivityLine?: string;
  toolEvent?: DelegationToolEvent;
};

const MAX_SUBAGENT_DETAIL_CHARS = 1_200;
export const MAX_SUBAGENT_ACTIVITY_LINES = 8;

function compactSubagentLine(text: string, maxChars = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function summarizeSubagentArgs(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  if (typeof args.command === "string") {
    return compactSubagentLine(args.command, toolName === "bash" ? 96 : 84);
  }
  if (typeof args.path === "string") {
    return compactSubagentLine(args.path, 84);
  }
  if (typeof args.url === "string") {
    return compactSubagentLine(args.url, 84);
  }
  if (typeof args.source === "string") {
    return compactSubagentLine(args.source, 84);
  }
  if (Array.isArray(args.commands)) {
    return `${args.commands.length} commands`;
  }
  if (Array.isArray(args.queries)) {
    return `${args.queries.length} queries`;
  }
  return undefined;
}

export function extractSubagentResultText(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  if (typeof record.error === "string") {
    return record.error;
  }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as Record<string, unknown>).type === "text" &&
        typeof (part as Record<string, unknown>).text === "string"
      ) {
        return (part as Record<string, unknown>).text as string;
      }
    }
  }
  return undefined;
}

export function buildSubagentActivityLine(
  phase: "start" | "end",
  toolName: string,
  args: Record<string, unknown> | undefined,
  result?: unknown,
  isError?: boolean,
): string {
  if (phase === "start") {
    const detail = summarizeSubagentArgs(toolName, args);
    return compactSubagentLine(
      detail ? `→ ${toolName} ${detail}` : `→ ${toolName}`,
    );
  }

  const detail = compactSubagentLine(
    extractSubagentResultText(result) ?? "",
    96,
  );
  if (isError) {
    return compactSubagentLine(
      detail ? `✗ ${toolName} ${detail}` : `✗ ${toolName}`,
    );
  }
  return compactSubagentLine(
    detail ? `✓ ${toolName} ${detail}` : `✓ ${toolName}`,
  );
}

export function formatDelegationStatus(
  item: Pick<ActiveDelegation, "phase" | "turns" | "currentTool">,
): string {
  return [
    item.phase,
    item.turns !== undefined && item.turns > 0 ? `${item.turns} turns` : "",
    item.currentTool ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function isTerminalDelegationPhase(phase: string): boolean {
  return ["completed", "blocked", "escalated"].includes(phase);
}

export function normalizeDelegationPanelLine(line: string): string {
  return line.replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

export function buildSingleDelegationProgressText(
  item: ActiveDelegation,
  detailText?: string,
): string | undefined {
  const header = formatDelegationStatus(item) || item.phase;
  const detail = detailText?.trim();
  if (!detail) return header;
  if (
    /^(working|running|in progress)(?:\s*(?:\.\.\.|…))?$/i.test(
      detail.replace(/\s+/g, " "),
    )
  ) {
    return header;
  }
  return `${header}\n${detail}`;
}

export function createDelegationActivityRecorder(
  activeDelegations: ReadonlyMap<string, ActiveDelegation>,
  refreshSubagentPanels: () => void,
) {
  function sanitizeDelegationDetail(
    detailText: string | undefined,
  ): string | undefined {
    const trimmed = detailText?.trim();
    if (!trimmed) return undefined;
    return trimmed.length > MAX_SUBAGENT_DETAIL_CHARS
      ? trimmed.slice(trimmed.length - MAX_SUBAGENT_DETAIL_CHARS)
      : trimmed;
  }

  function recordDelegationDetail(
    delegationKey: string,
    detailText: string | undefined,
  ): ActiveDelegation | undefined {
    const active = activeDelegations.get(delegationKey);
    if (!active) return undefined;
    const next = sanitizeDelegationDetail(detailText);
    if (active.detailText === next) {
      return active;
    }
    active.detailText = next;
    refreshSubagentPanels();
    return active;
  }

  function recordDelegationActivity(
    delegationKey: string,
    progress: SubagentProgress,
  ): ActiveDelegation | undefined {
    if (progress.toolEvent) recordDelegationToolEvent(delegationKey, progress.toolEvent);
    const active = activeDelegations.get(delegationKey);
    if (!active) return undefined;
    const next = progress.lastActivityLine?.trim();
    if (!next) return active;
    const recent = [...(active.recentActivity ?? [])];
    recent.push(next);
    active.recentActivity = recent.slice(-MAX_SUBAGENT_ACTIVITY_LINES);
    refreshSubagentPanels();
    return active;
  }

  function recordDelegationToolEvent(
    delegationKey: string,
    event: DelegationToolEvent,
  ): ActiveDelegation | undefined {
    const active = activeDelegations.get(delegationKey);
    if (!active) return undefined;
    const recent = [...(active.recentToolEvents ?? [])];
    recent.push(event);
    active.recentToolEvents = recent.slice(-MAX_SUBAGENT_ACTIVITY_LINES);
    refreshSubagentPanels();
    return active;
  }

  return { recordDelegationDetail, recordDelegationActivity };
}
