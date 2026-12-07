import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component, type EditorComponent, type TUI } from "@earendil-works/pi-tui";
import { ManagedWidget } from "../lib/ui-widgets.ts";
import {
  createStatuslineItem,
  getStatuslineSessionKey,
  listStatuslineItems,
  renderStatuslineContent,
  subscribeStatusline,
  type StatuslineBackground,
  type StatuslineItem,
} from "./registry";

type StyledItem = StatuslineItem & {
  background: StatuslineBackground;
  rendered: string;
  compactRendered?: string;
};

const DEFAULT_BG_ANSI = "\x1b[49m";

const modelItem = createStatuslineItem({
  id: "statusline:model",
  side: "right",
  order: 10,
  importance: 100,
  background: "selectedBg",
});

const reasoningItem = createStatuslineItem({
  id: "statusline:reasoning",
  side: "right",
  order: 20,
  importance: 90,
  background: "customMessageBg",
});

const LEFT_BACKGROUNDS: StatuslineBackground[] = [
  "selectedBg",
  "customMessageBg",
  "userMessageBg",
  "toolPendingBg",
  "toolSuccessBg",
  "toolErrorBg",
];

const RIGHT_BACKGROUNDS: StatuslineBackground[] = ["selectedBg", "customMessageBg", "userMessageBg"];

const STATUSLINE_WIDGET = new ManagedWidget("statusline", { placement: "belowEditor" });

function bgAnsiToFgAnsi(ansi: string) {
  return ansi.replace(/\[48;/g, "[38;").replace(/\[48m/g, "[38m");
}

function renderSegment(
  theme: ExtensionContext["ui"]["theme"],
  content: string,
  background: StatuslineBackground,
) {
  return theme.bg(background, ` ${content} `);
}

function renderRightDivider(
  theme: ExtensionContext["ui"]["theme"],
  fromBackground: StatuslineBackground,
  toBackground?: StatuslineBackground,
) {
  const toBgAnsi = toBackground ? theme.getBgAnsi(toBackground) : DEFAULT_BG_ANSI;
  const fromFgAnsi = bgAnsiToFgAnsi(theme.getBgAnsi(fromBackground));
  return `${toBgAnsi}${fromFgAnsi}`;
}

function renderLeftDivider(
  theme: ExtensionContext["ui"]["theme"],
  fromBackground: StatuslineBackground | undefined,
  toBackground: StatuslineBackground,
) {
  const fromBgAnsi = fromBackground ? theme.getBgAnsi(fromBackground) : DEFAULT_BG_ANSI;
  const toFgAnsi = bgAnsiToFgAnsi(theme.getBgAnsi(toBackground));
  return `${fromBgAnsi}${toFgAnsi}`;
}

function renderInlineSeparator(
  theme: ExtensionContext["ui"]["theme"],
  background: StatuslineBackground,
  side: "left" | "right",
) {
  const glyph = side === "left" ? "" : "";
  return theme.bg(background, theme.fg("text", glyph));
}

function thinkingTone(level: ThinkingLevel | undefined) {
  switch (level) {
    case "minimal":
      return "thinkingMinimal" as const;
    case "low":
      return "thinkingLow" as const;
    case "medium":
      return "thinkingMedium" as const;
    case "high":
      return "thinkingHigh" as const;
    case "xhigh":
      return "thinkingXhigh" as const;
    case "max":
      return "thinkingMax" as const;
    default:
      return "thinkingOff" as const;
  }
}

function formatModel(ctx: ExtensionContext) {
  const provider = ctx.model?.provider ?? "no-provider";
  const id = ctx.model?.id ?? "no-model";
  return {
    full: `${provider}/${id}`,
    compact: id,
  };
}

function getGitBranch(cwd: string): string | null {
  const result = spawnSync("git", ["branch", "--show-current"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });

  if (result.error || result.status !== 0) {
    return null;
  }

  const branch = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return branch || null;
}

function renderBuiltinSegments(ctx: ExtensionContext) {
  if (!ctx.hasUI) return;
  const sessionKey = getStatuslineSessionKey(ctx);
  const model = formatModel(ctx);

  modelItem.set(
    {
      content: (theme) => `${theme.fg("accent", "M")}${theme.fg("text", ` ${model.full}`)}`,
      compactContent: (theme) => `${theme.fg("accent", "M")}${theme.fg("text", ` ${model.compact}`)}`,
    },
    sessionKey,
  );

  const level = ctx.thinkingLevel;
  const tone = thinkingTone(level);
  const label = level ?? "off";

  reasoningItem.set(
    {
      content: (theme) => `${theme.fg(tone, "R")}${theme.fg("dim", ` ${label}`)}`,
      compactContent: (theme) => `${theme.fg(tone, "R")}${theme.fg("dim", ` ${label}`)}`,
    },
    sessionKey,
  );
}

function compareItems(left: StatuslineItem, right: StatuslineItem) {
  const leftSide = left.side ?? "right";
  const rightSide = right.side ?? "right";
  if (leftSide !== rightSide) {
    return leftSide.localeCompare(rightSide);
  }

  const orderCompare = (left.order ?? 0) - (right.order ?? 0);
  if (orderCompare !== 0) {
    return orderCompare;
  }

  return left.id.localeCompare(right.id);
}

function buildBuiltinItems(
  ctx: ExtensionContext,
  theme: ExtensionContext["ui"]["theme"],
  branch: string | null,
): StatuslineItem[] {
  const items: StatuslineItem[] = [
    {
      id: "statusline:directory",
      side: "left",
      order: 0,
      importance: 100,
      background: "selectedBg",
      content: `${theme.fg("accent", "")}${theme.fg("text", ` ${basename(ctx.cwd) || ctx.cwd}`)}`,
      compactContent: `${theme.fg("accent", "")}${theme.fg("text", ` ${basename(ctx.cwd) || ctx.cwd}`)}`,
    },
  ];

  if (branch) {
    items.push({
      id: "statusline:branch",
      side: "left",
      order: 5,
      importance: 95,
      background: "customMessageBg",
      content: `${theme.fg("accent", "")}${theme.fg("text", ` ${branch}`)}`,
      compactContent: `${theme.fg("accent", "")}${theme.fg("text", ` ${branch}`)}`,
    });
  }

  return items;
}

function assignBackgrounds(
  theme: ExtensionContext["ui"]["theme"],
  items: StatuslineItem[],
  palette: StatuslineBackground[],
) {
  return items.map<StyledItem>((item, index) => {
    const background = item.background ?? palette[index % palette.length] ?? "selectedBg";
    return {
      ...item,
      background,
      rendered: renderSegment(theme, renderStatuslineContent(item.content, theme), background),
      compactRendered: item.compactContent ? renderSegment(theme, renderStatuslineContent(item.compactContent, theme), background) : undefined,
    };
  });
}

function toStyledItems(
  theme: ExtensionContext["ui"]["theme"],
  sessionKey: string,
  builtins: StatuslineItem[],
) {
  const combined = [...builtins, ...listStatuslineItems(sessionKey)].sort(compareItems);
  const left = combined.filter((item) => item.side === "left");
  const right = combined.filter((item) => item.side !== "left");
  return {
    left: assignBackgrounds(theme, left, LEFT_BACKGROUNDS),
    right: assignBackgrounds(theme, right, RIGHT_BACKGROUNDS),
  };
}

function renderLeftChain(theme: ExtensionContext["ui"]["theme"], items: StyledItem[]) {
  if (items.length === 0) {
    return "";
  }

  let rendered = "";
  for (let index = 0; index < items.length; index++) {
    const current = items[index]!;
    const next = items[index + 1];
    rendered += current.rendered;

    if (!next) {
      rendered += renderRightDivider(theme, current.background);
      continue;
    }

    // Context metrics and the turn timer form one activity readout.
    if (current.id === "token-throughput" && next.id === "turn-timer") continue;

    if (current.background === next.background) {
      rendered += renderInlineSeparator(theme, current.background, "right");
      continue;
    }

    rendered += renderRightDivider(theme, current.background, next.background);
  }
  return rendered;
}

function renderRightChain(theme: ExtensionContext["ui"]["theme"], items: StyledItem[]) {
  if (items.length === 0) {
    return "";
  }

  let rendered = "";
  for (let index = 0; index < items.length; index++) {
    const previous = items[index - 1];
    const current = items[index]!;

    if (!previous) {
      rendered += renderLeftDivider(theme, undefined, current.background);
    } else if (previous.background === current.background) {
      rendered += renderInlineSeparator(theme, current.background, "left");
    } else {
      rendered += renderLeftDivider(theme, previous.background, current.background);
    }

    rendered += current.rendered;
  }
  return rendered;
}

function measureWidth(theme: ExtensionContext["ui"]["theme"], left: StyledItem[], right: StyledItem[]) {
  const leftText = renderLeftChain(theme, left);
  const rightText = renderRightChain(theme, right);
  return visibleWidth(leftText) + visibleWidth(rightText) + (leftText && rightText ? 1 : 0);
}

function compressItems(
  theme: ExtensionContext["ui"]["theme"],
  left: StyledItem[],
  right: StyledItem[],
  maxWidth: number,
) {
  const compressedLeft = left.map((item) => ({ ...item }));
  const compressedRight = right.map((item) => ({ ...item }));

  const compactCandidates = [...compressedLeft, ...compressedRight]
    .filter((item) => item.compactRendered && item.compactRendered !== item.rendered)
    .sort((leftItem, rightItem) => {
      const importanceCompare = (leftItem.importance ?? 0) - (rightItem.importance ?? 0);
      if (importanceCompare !== 0) return importanceCompare;

      return visibleWidth(leftItem.rendered) - visibleWidth(rightItem.rendered);
    });

  for (const candidate of compactCandidates) {
    if (measureWidth(theme, compressedLeft, compressedRight) <= maxWidth) {
      break;
    }

    const collection = candidate.side === "left" ? compressedLeft : compressedRight;
    const current = collection.find((item) => item.id === candidate.id);
    if (current?.compactRendered) {
      current.rendered = current.compactRendered;
    }
  }

  const removable = [...compressedLeft, ...compressedRight].sort((leftItem, rightItem) => {
    const importanceCompare = (leftItem.importance ?? 0) - (rightItem.importance ?? 0);
    if (importanceCompare !== 0) return importanceCompare;

    return (rightItem.side === "left" ? 1 : 0) - (leftItem.side === "left" ? 1 : 0);
  });

  for (const candidate of removable) {
    if (measureWidth(theme, compressedLeft, compressedRight) <= maxWidth) {
      break;
    }

    const collection = candidate.side === "left" ? compressedLeft : compressedRight;
    const index = collection.findIndex((item) => item.id === candidate.id);
    if (index >= 0) {
      collection.splice(index, 1);
    }
  }

  return { left: compressedLeft, right: compressedRight };
}

function renderFooterLine(
  width: number,
  theme: ExtensionContext["ui"]["theme"],
  left: StyledItem[],
  right: StyledItem[],
) {
  if (left.length === 0 && right.length === 0) {
    return [""];
  }

  const compressed = compressItems(theme, left, right, width);
  const leftText = renderLeftChain(theme, compressed.left);
  const rightText = renderRightChain(theme, compressed.right);
  const leftWidth = visibleWidth(leftText);
  const rightWidth = visibleWidth(rightText);

  if (!leftText) {
    return [truncateToWidth(rightText, width)];
  }

  if (!rightText) {
    return [truncateToWidth(leftText, width)];
  }

  const gap = width - leftWidth - rightWidth;
  if (gap >= 1) {
    return [leftText + " ".repeat(gap) + rightText];
  }

  if (leftWidth >= width) {
    return [truncateToWidth(leftText, width)];
  }

  const availableRight = Math.max(0, width - leftWidth - 1);
  return [truncateToWidth(`${leftText} ${truncateToWidth(rightText, availableRight)}`, width)];
}

function renderRpcStatusline(ctx: ExtensionContext, sessionKey: string) {
  if (!ctx.hasUI) return;
  const theme = ctx.ui.theme;
  const builtins = buildBuiltinItems(ctx, theme, getGitBranch(ctx.cwd));
  const { left, right } = toStyledItems(theme, sessionKey, builtins);
  const leftText = renderLeftChain(theme, left);
  const rightText = renderRightChain(theme, right);
  const line = leftText && rightText ? `${leftText} ${rightText}` : leftText || rightText;
  STATUSLINE_WIDGET.set(ctx, [line || ""]);
}

function componentContains(root: Component, target: Component): boolean {
  if (root === target) {
    return true;
  }

  const children = (root as Component & { children?: Component[] }).children;
  return Array.isArray(children) && children.some((child) => componentContains(child, target));
}

function measureSiblingHeights(tui: TUI, width: number, target: Component) {
  const index = tui.children.findIndex((child) => componentContains(child, target));
  if (index < 0) {
    return { above: 0, below: 0 };
  }

  let above = 0;
  for (const child of tui.children.slice(0, index)) {
    above += child.render(width).length;
  }

  let below = 0;
  for (const child of tui.children.slice(index + 1)) {
    below += child.render(width).length;
  }

  return { above, below };
}

class AnchoredEditor implements EditorComponent {
  constructor(
    private readonly tui: TUI,
    private readonly base: EditorComponent,
  ) {
    // Keep this wrapper transparent to CustomEditor-specific members. Pi uses
    // runtime duck typing for its app-level handlers, and extensions may add
    // more editor capabilities over time.
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (Reflect.has(target, property)) {
          return Reflect.get(target, property, receiver);
        }
        const value = Reflect.get(target.base, property);
        for (let prototype = Object.getPrototypeOf(target.base); prototype; prototype = Object.getPrototypeOf(prototype)) {
          if (Object.getOwnPropertyDescriptor(prototype, property)?.value === value && typeof value === "function") {
            return value.bind(target.base);
          }
        }
        return value;
      },
      set: (target, property, value, receiver) => {
        if (Reflect.has(target, property)) {
          return Reflect.set(target, property, value, receiver);
        }
        return Reflect.set(target.base, property, value);
      },
      has: (target, property) => Reflect.has(target, property) || Reflect.has(target.base, property),
    });
  }

  get onSubmit() {
    return this.base.onSubmit;
  }

  set onSubmit(handler: EditorComponent["onSubmit"]) {
    this.base.onSubmit = handler;
  }

  get onChange() {
    return this.base.onChange;
  }

  set onChange(handler: EditorComponent["onChange"]) {
    this.base.onChange = handler;
  }

  get focused() {
    return (this.base as EditorComponent & { focused?: boolean }).focused;
  }

  set focused(value: boolean | undefined) {
    (this.base as EditorComponent & { focused?: boolean }).focused = value;
  }

  getText() {
    return this.base.getText();
  }

  setText(text: string) {
    this.base.setText(text);
  }

  handleInput(data: string) {
    this.base.handleInput(data);
  }

  invalidate() {
    this.base.invalidate();
  }

  render(width: number): readonly string[] {
    const lines = this.base.render(width);
    const terminalRows = this.tui.terminal.rows;
    if (terminalRows <= 0) {
      return lines;
    }

    const { above, below } = measureSiblingHeights(this.tui, width, this);
    const padding = terminalRows - above - below - lines.length;
    if (padding <= 0) {
      return lines;
    }

    return [...Array.from({ length: padding }, () => ""), ...lines];
  }
}

export default function statusline(pi: ExtensionAPI) {
  let currentSessionKey = "ephemeral";
  let previousEditorFactory: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
  let installedEditor = false;
  let unsubscribeRpcStatusline: (() => void) | undefined;
  let rpcStatuslineRefreshTimer: ReturnType<typeof setInterval> | undefined;

  pi.on("session_start", async (_event, ctx) => {
    unsubscribeRpcStatusline?.();
    unsubscribeRpcStatusline = undefined;
    if (rpcStatuslineRefreshTimer) {
      clearInterval(rpcStatuslineRefreshTimer);
      rpcStatuslineRefreshTimer = undefined;
    }

    currentSessionKey = getStatuslineSessionKey(ctx);
    renderBuiltinSegments(ctx);

    if (ctx.mode === "tui") {
      if (!installedEditor) {
        previousEditorFactory = ctx.ui.getEditorComponent();
        ctx.ui.setEditorComponent((tui, theme, kb) =>
          new AnchoredEditor(tui, previousEditorFactory?.(tui, theme, kb) ?? new CustomEditor(tui, theme, kb)),
        );
        installedEditor = true;
      }

      ctx.ui.setFooter((tui, _theme, footerData) => {
        const unsubscribeStatusline = subscribeStatusline(() => tui.requestRender());
        const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());

        return {
          dispose() {
            unsubscribeStatusline();
            unsubscribeBranch();
          },
          invalidate() {},
          render(width: number) {
            const activeTheme = ctx.ui.theme;
            const builtins = buildBuiltinItems(ctx, activeTheme, footerData.getGitBranch());
            const { left, right } = toStyledItems(activeTheme, currentSessionKey, builtins);
            return renderFooterLine(width, activeTheme, left, right);
          },
        };
      });
      return;
    }

    if (ctx.hasUI) {
      unsubscribeRpcStatusline = subscribeStatusline(() => renderRpcStatusline(ctx, currentSessionKey));
      renderRpcStatusline(ctx, currentSessionKey);
      rpcStatuslineRefreshTimer = setInterval(() => renderRpcStatusline(ctx, currentSessionKey), 10_000);
      rpcStatuslineRefreshTimer.unref?.();
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    renderBuiltinSegments(ctx);
    if (ctx.hasUI && ctx.mode !== "tui") {
      renderRpcStatusline(ctx, currentSessionKey);
    }
  });

  pi.on("thinking_level_select", async (_event, ctx) => {
    renderBuiltinSegments(ctx);
    if (ctx.hasUI && ctx.mode !== "tui") {
      renderRpcStatusline(ctx, currentSessionKey);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const sessionKey = getStatuslineSessionKey(ctx);
    modelItem.clear(sessionKey);
    reasoningItem.clear(sessionKey);
    unsubscribeRpcStatusline?.();
    unsubscribeRpcStatusline = undefined;
    if (rpcStatuslineRefreshTimer) {
      clearInterval(rpcStatuslineRefreshTimer);
      rpcStatuslineRefreshTimer = undefined;
    }
    if (ctx.hasUI && ctx.mode !== "tui") {
      STATUSLINE_WIDGET.clear(ctx);
      return;
    }
    if (installedEditor) {
      ctx.ui.setEditorComponent(previousEditorFactory);
      previousEditorFactory = undefined;
      installedEditor = false;
    }
    ctx.ui.setFooter(undefined);
  });
}
