import { AssistantMessageComponent, getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  buildSubagentActivityLine,
  formatDelegationStatus,
  isTerminalDelegationPhase,
  normalizeDelegationPanelLine,
  MAX_SUBAGENT_ACTIVITY_LINES,
  type ActiveDelegation,
} from "./supervisor-activity.ts";

export const SUBAGENT_ACTIVITY_COMMAND = "subagents";
export const SUBAGENT_ACTIVITY_SHORTCUT = "ctrl+alt+o";
const MAX_SUBAGENT_DETAIL_LINES = 6;

function buildDetailPreviewLines(
  item: ActiveDelegation,
  width: number,
  seenLines: Set<string>,
): string[] {
  const text = item.detailText?.trim();
  if (!text) return [];
  const sourceLines = text
    .split(/\r?\n/g)
    .map((line) => line.trim())
    .filter((line) => {
      const normalized = normalizeDelegationPanelLine(line);
      if (!normalized || seenLines.has(normalized)) return false;
      seenLines.add(normalized);
      return true;
    })
    .slice(-MAX_SUBAGENT_DETAIL_LINES);
  return sourceLines
    .flatMap((line) => wrapTextWithAnsi(line, Math.max(12, width)))
    .slice(-MAX_SUBAGENT_DETAIL_LINES);
}

function buildRecentActivityLines(
  item: ActiveDelegation,
  width: number,
  seenLines: Set<string>,
): string[] {
  return (item.recentActivity ?? [])
    .slice(-MAX_SUBAGENT_ACTIVITY_LINES)
    .filter((line) => {
      const normalized = normalizeDelegationPanelLine(line);
      if (!normalized || seenLines.has(normalized)) return false;
      seenLines.add(normalized);
      return true;
    })
    .flatMap((line) => wrapTextWithAnsi(line, Math.max(12, width)));
}

function buildRecentToolEventLines(
  item: ActiveDelegation,
  width: number,
  seenLines: Set<string>,
): string[] {
  return (item.recentToolEvents ?? [])
    .slice(-MAX_SUBAGENT_ACTIVITY_LINES)
    .flatMap((event) => {
      const prefix =
        event.kind === "end" ? (event.isError ? "✗" : "✓") : "→";
      const body = event.result
        ? `${event.toolName} ${event.summary} ${event.result}`
        : `${event.toolName} ${event.summary}`;
      const line = `${prefix} ${body}`.trim();
      const activityLine =
        event.kind === "end"
          ? buildSubagentActivityLine(
              "end",
              event.toolName,
              undefined,
              event.result,
              event.isError,
            )
          : line;
      const normalizedLines = [line, activityLine]
        .map(normalizeDelegationPanelLine)
        .filter(Boolean);
      if (
        normalizedLines.length === 0 ||
        normalizedLines.some((normalized) => seenLines.has(normalized))
      ) {
        return [];
      }
      normalizedLines.forEach((normalized) => seenLines.add(normalized));
      return wrapTextWithAnsi(line, Math.max(12, width));
    });
}

function padPanelLine(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function renderSubagentActivityPanel(
  width: number,
  theme: ExtensionContext["ui"]["theme"],
  items: ActiveDelegation[],
  selectedIndex: number,
  expanded: boolean,
  hideThinkingBlocks: boolean,
): string[] {
  const innerWidth = Math.max(24, width - 2);
  const row = (content = "") => {
    const fitted = truncateToWidth(content, innerWidth, "");
    return `${theme.fg("border", "│")}${padPanelLine(fitted, innerWidth)}${theme.fg("border", "│")}`;
  };
  const lines = [
    theme.fg("border", `╭${"─".repeat(innerWidth)}╮`),
    row(` ${theme.fg("accent", theme.bold("Subagent Activity"))}`),
    row(
      ` ${theme.fg("dim", `${items.length} runs • ↑/↓ select • Enter expand • thinking toggle • ${SUBAGENT_ACTIVITY_SHORTCUT} or Esc closes`)}`,
    ),
    row(),
  ];

  if (items.length === 0) {
    lines.push(row(` ${theme.fg("dim", "No active subagents.")}`));
  } else {
    const selected =
      items[Math.min(selectedIndex, items.length - 1)] ?? items[0];
    items.forEach((item, index) => {
      const isSelected = item === selected;
      const status = formatDelegationStatus(item) || item.phase;
      const marker = isSelected
        ? theme.fg("accent", "▸")
        : theme.fg("dim", "•");
      lines.push(
        row(
          ` ${marker} ${theme.fg(isSelected ? "accent" : "text", theme.bold(`${item.role.toUpperCase()} · ${item.workerModel}`))}`,
        ),
      );
      for (const wrapped of wrapTextWithAnsi(
        item.title,
        Math.max(12, innerWidth - 4),
      )) {
        lines.push(
          row(`   ${theme.fg(isSelected ? "text" : "dim", wrapped)}`),
        );
      }
      lines.push(
        row(
          `   ${theme.fg("muted", status)}${isSelected ? theme.fg("accent", expanded ? "  [expanded]" : "  [focused]") : ""}`,
        ),
      );
      if (isSelected && expanded) {
        const seenOutputLines = new Set<string>([
          normalizeDelegationPanelLine(status),
          normalizeDelegationPanelLine(item.phase),
          normalizeDelegationPanelLine(item.currentTool ?? ""),
        ]);
        const toolLines = buildRecentToolEventLines(
          item,
          innerWidth - 4,
          seenOutputLines,
        );
        const activityLines = buildRecentActivityLines(
          item,
          innerWidth - 4,
          seenOutputLines,
        );
        const detailLines = buildDetailPreviewLines(
          item,
          innerWidth - 4,
          seenOutputLines,
        );
        if (toolLines.length > 0) {
          lines.push(row(`   ${theme.fg("dim", "Recent tool calls:")}`));
          for (const toolLine of toolLines)
            lines.push(row(`   ${theme.fg("dim", toolLine)}`));
        }
        if (activityLines.length > 0) {
          lines.push(row(`   ${theme.fg("dim", "Recent activity:")}`));
          for (const activityLine of activityLines)
            lines.push(row(`   ${theme.fg("dim", activityLine)}`));
        }
        if (detailLines.length > 0) {
          lines.push(row(`   ${theme.fg("dim", "Latest output:")}`));
          for (const detailLine of detailLines)
            lines.push(row(`   ${theme.fg("dim", detailLine)}`));
        }
        if ((item.assistantTurns?.size ?? 0) > 0) {
          lines.push(row(`   ${theme.fg("dim", "Transcript:")}`));
          const transcriptTurns = [...(item.assistantTurns ?? [])]
            .sort(([left], [right]) => left - right);
          for (const [, message] of transcriptTurns) {
            const transcript = new AssistantMessageComponent(
              message,
              hideThinkingBlocks,
              getMarkdownTheme(),
            );
            for (const transcriptLine of transcript.render(Math.max(12, innerWidth - 4))) {
              lines.push(row(`   ${truncateToWidth(transcriptLine, Math.max(12, innerWidth - 4), "")}`));
            }
          }
        }
        if (!isTerminalDelegationPhase(item.phase)) {
          lines.push(row(`   ${theme.fg("accent", "Working…")}`));
        }
      }
      if (index < items.length - 1) lines.push(row());
    });
  }

  lines.push(row());
  lines.push(
    row(
      ` ${theme.fg("dim", `Tip: run /${SUBAGENT_ACTIVITY_COMMAND} or press ${SUBAGENT_ACTIVITY_SHORTCUT}`)}`,
    ),
  );
  lines.push(theme.fg("border", `╰${"─".repeat(innerWidth)}╯`));
  return lines;
}

export function createSubagentActivityPanel(getItems: () => ActiveDelegation[]) {
  const subagentPanelRefreshers = new Set<() => void>();
  let subagentPanelOpen = false;

  function refreshSubagentPanels() {
    for (const refresh of subagentPanelRefreshers) {
      refresh();
    }
  }

  async function showSubagentActivityPanel(ctx: ExtensionContext) {
    if (!ctx.hasUI || ctx.mode !== "tui") {
      ctx.ui.notify(
        "Subagent activity panel is only available in TUI mode.",
        "warning",
      );
      return;
    }
    if (subagentPanelOpen) {
      ctx.ui.notify("Subagent activity panel is already open.", "info");
      return;
    }

    subagentPanelOpen = true;
    try {
      await ctx.ui.custom<void>(
        (tui, theme, keybindings, done) => {
          const refresh = () => tui.requestRender();
          subagentPanelRefreshers.add(refresh);
          let selectedIndex = 0;
          let expanded = true;
          let hideThinkingBlocks = true;
          const clampSelection = (items: ActiveDelegation[]) => {
            const count = items.length;
            selectedIndex =
              count === 0
                ? 0
                : Math.max(0, Math.min(selectedIndex, count - 1));
          };
          return {
            render: (panelWidth: number) => {
              const items = getItems();
              clampSelection(items);
              return renderSubagentActivityPanel(
                panelWidth,
                theme,
                items,
                selectedIndex,
                expanded,
                hideThinkingBlocks,
              );
            },
            handleInput: (data: string) => {
              if (
                matchesKey(data, "escape") ||
                matchesKey(data, SUBAGENT_ACTIVITY_SHORTCUT)
              ) {
                done(undefined);
                return;
              }
              if (matchesKey(data, "up") || matchesKey(data, "k")) {
                selectedIndex -= 1;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "down") || matchesKey(data, "j")) {
                selectedIndex += 1;
                tui.requestRender();
                return;
              }
              if (keybindings.matches(data, "app.thinking.toggle")) {
                hideThinkingBlocks = !hideThinkingBlocks;
                tui.requestRender();
                return;
              }
              if (matchesKey(data, "enter") || matchesKey(data, "space")) {
                expanded = !expanded;
                tui.requestRender();
              }
            },
            invalidate: () => {},
            dispose: () => {
              subagentPanelRefreshers.delete(refresh);
            },
          };
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "right-center",
            width: "48%",
            minWidth: 56,
            maxHeight: "84%",
            margin: 1,
            visible: (termWidth) => termWidth >= 80,
          },
        },
      );
    } finally {
      subagentPanelOpen = false;
    }
  }

  function reset() {
    subagentPanelRefreshers.clear();
    subagentPanelOpen = false;
  }

  return { show: showSubagentActivityPanel, refresh: refreshSubagentPanels, reset };
}
