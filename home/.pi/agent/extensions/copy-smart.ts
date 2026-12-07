/**
 * Copy helper extension for pi.
 *
 * Commands:
 * - /copy-smart        -> copy the only fenced block, or prompt, or fall back to the full assistant message
 * - /copy-block        -> copy a specific fenced block from the last assistant message
 * - /copy-block 2      -> copy block #2
 * - /copy-block bash   -> copy the first/selected bash block
 *
 * Shortcut:
 * - Ctrl+Alt+Y         -> run the smart copy flow
 *
 * Clipboard backends:
 * - tmux: tmux load-buffer -w, then OSC52 via tmux passthrough fallback
 * - OSC52: direct write to /dev/tty when outside tmux over SSH or in likely-compatible local terminals
 * - Pi's public clipboard helper, followed by legacy platform command fallbacks
 * - macOS: pbcopy
 * - Linux: wl-copy, xclip, xsel
 * - WSL: powershell.exe / clip.exe fallback to the Windows clipboard
 * - Windows: powershell.exe, clip
 */
import { createSessionWork, isCancelledWork } from "./lib/session-work.ts";
import { buildCopyDebugReport, copyToClipboard, type CopySuccess } from "./lib/clipboard-transport.ts";
import { type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";

type AssistantTextSource = {
  text: string;
  timestamp?: number;
};

type CodeBlock = {
  index: number;
  language?: string;
  code: string;
  preview: string;
  searchText: string;
  codeSearchText: string;
};

const BLOCK_PICKER_MAX_VISIBLE_ITEMS = 5;
const BLOCK_PICKER_OVERLAY_MAX_HEIGHT_RATIO = 0.85;

function extractAssistantText(messageContent: unknown): string {
  if (typeof messageContent === "string") {
    return messageContent;
  }

  if (!Array.isArray(messageContent)) {
    return "";
  }

  return messageContent
    .filter((part): part is { type: "text"; text: string } => {
      return !!part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string";
    })
    .map((part) => part.text)
    .join("");
}

function stripUpToIndent(line: string, indent: string): string {
  if (!indent) {
    return line;
  }

  let index = 0;
  let remaining = indent.length;
  while (index < line.length && remaining > 0) {
    const char = line[index];
    if (char !== " " && char !== "\t") {
      break;
    }
    index += 1;
    remaining -= 1;
  }

  return line.slice(index);
}

function getLastAssistantText(sessionManager: ExtensionContext["sessionManager"]): AssistantTextSource | undefined {
  const branch = sessionManager.getBranch();

  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") {
      continue;
    }

    const text = extractAssistantText(entry.message.content);
    if (!text.trim()) {
      continue;
    }

    return {
      text,
      timestamp: entry.message.timestamp,
    };
  }

  return undefined;
}

function summarizeCode(code: string): string {
  const firstMeaningfulLine = code
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  if (!firstMeaningfulLine) {
    return "(empty block)";
  }

  return firstMeaningfulLine.length > 60 ? `${firstMeaningfulLine.slice(0, 57)}...` : firstMeaningfulLine;
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function buildBlockSearchText(language: string | undefined, preview: string, code: string): string {
  return normalizeSearchText([language ?? "", preview, code].join("\n"));
}

function buildCodeSearchText(code: string): string {
  return normalizeSearchText(code);
}

function extractCodeBlocks(text: string): CodeBlock[] {
  const lines = text.split("\n");
  const blocks: CodeBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const openMatch = lines[i]?.match(/^([ \t]*)(`{3,}|~{3,})([^\n]*)$/);
    if (!openMatch) {
      continue;
    }

    const indent = openMatch[1] ?? "";
    const fence = openMatch[2] ?? "```";
    const fenceChar = fence[0] ?? "`";
    const minimumFenceLength = fence.length;
    const info = (openMatch[3] ?? "").trim();
    const closePattern = new RegExp(`^[ \\t]*${fenceChar}{${minimumFenceLength},}\\s*$`);
    const contentLines: string[] = [];

    let closeIndex = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (closePattern.test(lines[j] ?? "")) {
        closeIndex = j;
        break;
      }

      const line = lines[j] ?? "";
      contentLines.push(stripUpToIndent(line, indent));
    }

    if (closeIndex === -1) {
      continue;
    }

    const code = contentLines.join("\n");
    const language = info.split(/\s+/)[0] || undefined;
    const preview = summarizeCode(code);
    blocks.push({
      index: blocks.length + 1,
      language,
      code,
      preview,
      searchText: buildBlockSearchText(language, preview, code),
      codeSearchText: buildCodeSearchText(code),
    });
    i = closeIndex;
  }

  return blocks;
}

function getCodeLines(code: string): string[] {
  const normalized = code.replace(/\r\n?/g, "\n");
  const trimmed = normalized.replace(/\n+$/, "");

  if (trimmed === "") {
    return normalized === "" ? [] : [""];
  }

  return trimmed.split("\n");
}

function getBlockLineCount(block: CodeBlock): number {
  return getCodeLines(block.code).length;
}

function formatBlockLabel(block: CodeBlock): string {
  const language = block.language ?? "text";
  const lineCount = getBlockLineCount(block);
  const lineLabel = `${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
  return `${block.index}. ${language} — ${lineLabel} — ${block.preview}`;
}

function formatBlockMeta(block: CodeBlock): string {
  const language = block.language ?? "text";
  const lineCount = getBlockLineCount(block);
  const lineLabel = `${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
  const charLabel = `${block.code.length} ${block.code.length === 1 ? "char" : "chars"}`;
  return `Block ${block.index} • ${language} • ${lineLabel} • ${charLabel}`;
}

function getFuzzyMatchScore(normalizedQuery: string, normalizedText: string): number | undefined {
  if (!normalizedQuery) {
    return 0;
  }

  const exactIndex = normalizedText.indexOf(normalizedQuery);
  if (exactIndex >= 0) {
    return 1_000_000 + Math.max(0, normalizedText.length - exactIndex);
  }

  let score = 0;
  let firstIndex = -1;
  let lastIndex = -1;

  for (const char of normalizedQuery) {
    if (char === " ") {
      continue;
    }

    const index = normalizedText.indexOf(char, lastIndex + 1);
    if (index === -1) {
      return undefined;
    }

    if (firstIndex === -1) {
      firstIndex = index;
    }

    score += 10;
    if (index === lastIndex + 1) {
      score += 15;
    }

    const previousChar = index === 0 ? " " : normalizedText[index - 1] ?? " ";
    if (/\s|[([{\'"`_\-/:.]/.test(previousChar)) {
      score += 20;
    }

    lastIndex = index;
  }

  const span = Math.max(1, lastIndex - firstIndex + 1);
  return score - span - firstIndex;
}

function rankBlocks(blocks: CodeBlock[], query: string): CodeBlock[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [...blocks];
  }

  return blocks
    .map((block) => ({
      block,
      score: getFuzzyMatchScore(normalizedQuery, block.searchText),
    }))
    .filter((entry): entry is { block: CodeBlock; score: number } => entry.score !== undefined)
    .sort((left, right) => right.score - left.score || left.block.index - right.block.index)
    .map((entry) => entry.block);
}

function findExactMatchRange(text: string, query: string): { start: number; end: number } | undefined {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return undefined;
  }

  const normalizedChars: string[] = [];
  const rawIndices: number[] = [];
  let sawNonWhitespace = false;
  let pendingWhitespace = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (/\s/.test(char)) {
      pendingWhitespace = sawNonWhitespace;
      continue;
    }

    if (pendingWhitespace) {
      normalizedChars.push(" ");
      rawIndices.push(index);
      pendingWhitespace = false;
    }

    normalizedChars.push(char.toLowerCase());
    rawIndices.push(index);
    sawNonWhitespace = true;
  }

  const normalizedText = normalizedChars.join("");
  const exactIndex = normalizedText.indexOf(normalizedQuery);
  if (exactIndex === -1) {
    return undefined;
  }

  const start = rawIndices[exactIndex]!;
  const end = rawIndices[exactIndex + normalizedQuery.length - 1]! + 1;
  return { start, end };
}

function getMatchRanges(text: string, query: string): Array<{ start: number; end: number }> {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [];
  }

  const exactRange = findExactMatchRange(text, query);
  if (exactRange) {
    return [exactRange];
  }

  const lowerText = text.toLowerCase();
  const matchedIndices: number[] = [];
  let searchFrom = 0;

  for (const char of normalizedQuery) {
    if (char === " ") {
      continue;
    }

    const index = lowerText.indexOf(char, searchFrom);
    if (index === -1) {
      return [];
    }

    matchedIndices.push(index);
    searchFrom = index + 1;
  }

  if (matchedIndices.length === 0) {
    return [];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let rangeStart = matchedIndices[0]!;
  let previousIndex = matchedIndices[0]!;

  for (let i = 1; i < matchedIndices.length; i += 1) {
    const index = matchedIndices[i]!;
    if (index === previousIndex + 1) {
      previousIndex = index;
      continue;
    }

    ranges.push({ start: rangeStart, end: previousIndex + 1 });
    rangeStart = index;
    previousIndex = index;
  }

  ranges.push({ start: rangeStart, end: previousIndex + 1 });
  return ranges;
}

function getVisibleWindow(selectedIndex: number, total: number, limit: number): { start: number; end: number } {
  if (total <= limit) {
    return { start: 0, end: total };
  }

  const half = Math.floor(limit / 2);
  let start = Math.max(0, selectedIndex - half);
  let end = start + limit;

  if (end > total) {
    end = total;
    start = Math.max(0, end - limit);
  }

  return { start, end };
}

type CopyWork = { signal: AbortSignal; assertCurrent(): void };

class BlockPickerOverlay {
  private selectedIndex = 0;
  private query = "";
  private filteredBlocks: CodeBlock[];

  constructor(
    private readonly tui: TUI,
    private readonly getTheme: () => Theme,
    private readonly blocks: CodeBlock[],
    private readonly title: string,
    private readonly done: (result: CodeBlock | undefined) => void,
    private readonly signal?: AbortSignal,
  ) {
    this.filteredBlocks = [...blocks];
    signal?.addEventListener("abort", this.cancel, { once: true });
    if (signal?.aborted) this.cancel();
  }

  private get theme(): Theme { return this.getTheme(); }
  private readonly cancel = () => {
    this.signal?.removeEventListener("abort", this.cancel);
    this.done(undefined);
  };

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.done(undefined);
      return;
    }

    if (matchesKey(data, "up")) {
      this.moveSelection(-1);
      return;
    }

    if (matchesKey(data, "down")) {
      this.moveSelection(1);
      return;
    }

    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      const selectedBlock = this.filteredBlocks[this.selectedIndex];
      if (selectedBlock) {
        this.done(selectedBlock);
      }
      return;
    }

    if (matchesKey(data, "backspace") || data === "\u007f" || data === "\b") {
      if (this.query.length > 0) {
        this.updateQuery(this.query.slice(0, -1));
      }
      return;
    }

    if (data === "\u0015") {
      if (this.query.length > 0) {
        this.updateQuery("");
      }
      return;
    }

    if (data === "\u0017") {
      if (this.query.length > 0) {
        this.updateQuery(this.query.replace(/\s*\S+\s*$/, ""));
      }
      return;
    }

    const printableInput = this.getPrintableInput(data);
    if (printableInput) {
      this.updateQuery(this.query + printableInput);
    }
  }

  render(width: number): string[] {
    const innerWidth = Math.max(1, width - 2);
    const maxOverlayRows = Math.max(1, Math.floor(this.tui.terminal.rows * BLOCK_PICKER_OVERLAY_MAX_HEIGHT_RATIO));
    const showMeta = maxOverlayRows >= 7;
    const showBlocksHeader = maxOverlayRows >= 8;
    const showHelp = maxOverlayRows >= 9;
    const fixedRows = 2 + 2 + (showMeta ? 1 : 0) + (showBlocksHeader ? 1 : 0) + (showHelp ? 1 : 0);
    const availableBodyRows = Math.max(1, maxOverlayRows - fixedRows);
    const listRows = availableBodyRows === 1
      ? 1
      : Math.max(1, Math.min(BLOCK_PICKER_MAX_VISIBLE_ITEMS + 2, Math.floor(availableBodyRows / 2)));
    const previewRows = Math.max(0, availableBodyRows - listRows);
    const border = (text: string) => this.theme.fg("border", text);
    const row = (content = "") => border("│") + this.pad(content, innerWidth) + border("│");
    const selectedBlock = this.filteredBlocks[this.selectedIndex];
    const lines: string[] = [];
    const matchCount = this.filteredBlocks.length;
    const searchLabel = this.query
      ? this.theme.fg("accent", this.query)
      : this.theme.fg("dim", "type to search full block content");

    lines.push(border(`╭${"─".repeat(innerWidth)}╮`));
    lines.push(row(` ${this.theme.fg("accent", this.theme.bold(this.title))}`));
    lines.push(row(` Search: ${searchLabel}`));

    if (showMeta) {
      const meta = selectedBlock
        ? `${formatBlockMeta(selectedBlock)} • ${matchCount}/${this.blocks.length} matches`
        : `No matching blocks • 0/${this.blocks.length} matches`;
      lines.push(row(` ${this.theme.fg("dim", meta)}`));
    }

    for (const previewLine of this.renderPreview(selectedBlock, innerWidth, previewRows)) {
      lines.push(row(previewLine));
    }

    if (showBlocksHeader) {
      lines.push(row(` ${this.theme.fg("accent", "Matches")}`));
    }

    for (const optionLine of this.renderBlockList(listRows)) {
      lines.push(row(optionLine));
    }

    if (showHelp) {
      lines.push(row(` ${this.theme.fg("dim", "Type to filter • ↑↓ move • Enter copy • ⌫ delete • Esc cancel")}`));
    }

    lines.push(border(`╰${"─".repeat(innerWidth)}╯`));

    return lines.map((line) => truncateToWidth(line, width));
  }

  invalidate(): void {}

  dispose(): void { this.signal?.removeEventListener("abort", this.cancel); }

  private moveSelection(delta: number): void {
    if (this.filteredBlocks.length === 0) {
      return;
    }

    this.selectedIndex = Math.max(0, Math.min(this.filteredBlocks.length - 1, this.selectedIndex + delta));
    this.tui.requestRender();
  }

  private updateQuery(nextQuery: string): void {
    this.query = nextQuery;
    this.filteredBlocks = rankBlocks(this.blocks, this.query);
    this.selectedIndex = 0;
    this.tui.requestRender();
  }

  private getPrintableInput(data: string): string {
    return data
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      .replace(/\u001b[P^_][\s\S]*?\u001b\\/g, "")
      .replace(/\u001b\[200~/g, "")
      .replace(/\u001b\[201~/g, "")
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\u001b./g, "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  }

  private renderPreview(block: CodeBlock | undefined, innerWidth: number, maxRows: number): string[] {
    if (!block) {
      return [this.theme.fg("dim", " no matching blocks")].slice(0, maxRows);
    }

    const codeLines = getCodeLines(block.code);
    if (codeLines.length === 0) {
      return [this.theme.fg("dim", " (empty block)")].slice(0, maxRows);
    }

    const lineStarts: number[] = [];
    let blockOffset = 0;
    for (const line of codeLines) {
      lineStarts.push(blockOffset);
      blockOffset += line.length + 1;
    }

    const exactBlockMatch = this.query ? findExactMatchRange(block.code, this.query) : undefined;
    const previewWidth = Math.max(8, innerWidth - 1);
    const lineNumberWidth = String(codeLines.length).length;
    const visibleCodeLines = codeLines.length > maxRows && maxRows > 1 ? maxRows - 1 : maxRows;
    const matchLineIndex = exactBlockMatch
      ? this.getLineIndexForOffset(codeLines, exactBlockMatch.start)
      : this.findPreviewMatchLineIndex(codeLines);
    const { start, end } = matchLineIndex >= 0
      ? getVisibleWindow(matchLineIndex, codeLines.length, visibleCodeLines)
      : { start: 0, end: visibleCodeLines };
    const rendered = codeLines.slice(start, end).map((line, index) => {
      const absoluteIndex = start + index;
      const lineNumber = absoluteIndex + 1;
      const prefix = this.theme.fg("dim", `${String(lineNumber).padStart(lineNumberWidth, " ")} │ `);
      const available = Math.max(1, previewWidth - visibleWidth(prefix));
      const exactLineRanges = exactBlockMatch
        ? this.getExactLineMatchRanges(line, lineStarts[absoluteIndex]!, exactBlockMatch)
        : [];
      return ` ${prefix}${this.renderHighlightedExcerpt(line, available, exactLineRanges.length > 0 ? exactLineRanges : undefined)}`;
    });

    if ((start > 0 || end < codeLines.length) && rendered.length < maxRows) {
      const parts: string[] = [];
      if (start > 0) {
        parts.push(`${start} earlier line${start === 1 ? "" : "s"}`);
      }
      if (end < codeLines.length) {
        parts.push(`${codeLines.length - end} more line${codeLines.length - end === 1 ? "" : "s"}`);
      }
      rendered.push(this.theme.fg("dim", ` … ${parts.join(" • ")} not shown`));
    }

    return rendered.slice(0, maxRows);
  }

  private renderBlockList(maxRows: number): string[] {
    if (this.filteredBlocks.length === 0) {
      return [` ${this.theme.fg("dim", `No matches for “${this.query}”`)}`].slice(0, maxRows);
    }

    if (maxRows <= 1) {
      const selected = this.filteredBlocks[this.selectedIndex]!;
      return [` ${this.theme.fg("accent", "▶ ")}${this.highlightText(formatBlockLabel(selected), this.query, { selected: true })}`];
    }

    if (maxRows === 2) {
      const selected = this.filteredBlocks[this.selectedIndex]!;
      return [
        ` ${this.theme.fg("accent", "▶ ")}${this.highlightText(formatBlockLabel(selected), this.query, { selected: true })}`,
        this.theme.fg("dim", ` ${this.selectedIndex + 1} of ${this.filteredBlocks.length} matches`),
      ];
    }

    const { start, end } = getVisibleWindow(
      this.selectedIndex,
      this.filteredBlocks.length,
      Math.max(1, Math.min(BLOCK_PICKER_MAX_VISIBLE_ITEMS, maxRows - 2)),
    );
    const lines: string[] = [];

    if (start > 0) {
      lines.push(this.theme.fg("dim", ` … ${start} earlier match${start === 1 ? "" : "es"}`));
    }

    for (let index = start; index < end; index += 1) {
      const block = this.filteredBlocks[index]!;
      const isSelected = index === this.selectedIndex;
      const prefix = isSelected ? this.theme.fg("accent", "▶ ") : "  ";
      const label = this.highlightText(formatBlockLabel(block), this.query, { selected: isSelected });
      lines.push(` ${prefix}${label}`);
    }

    if (end < this.filteredBlocks.length) {
      const remaining = this.filteredBlocks.length - end;
      lines.push(this.theme.fg("dim", ` … ${remaining} more match${remaining === 1 ? "" : "es"}`));
    }

    return lines.slice(0, maxRows);
  }

  private findPreviewMatchLineIndex(codeLines: string[]): number {
    if (!normalizeSearchText(this.query)) {
      return -1;
    }

    const exactLineIndex = codeLines.findIndex((line) => !!findExactMatchRange(line, this.query));
    if (exactLineIndex >= 0) {
      return exactLineIndex;
    }

    return codeLines.findIndex((line) => getMatchRanges(line, this.query).length > 0);
  }

  private getLineIndexForOffset(codeLines: string[], offset: number): number {
    let lineStart = 0;

    for (let index = 0; index < codeLines.length; index += 1) {
      const line = codeLines[index]!;
      const lineEnd = lineStart + line.length;
      if (offset <= lineEnd || index === codeLines.length - 1) {
        return index;
      }
      lineStart = lineEnd + 1;
    }

    return 0;
  }

  private getExactLineMatchRanges(line: string, lineStart: number, exactMatch: { start: number; end: number }): Array<{ start: number; end: number }> {
    const lineEnd = lineStart + line.length;
    const start = Math.max(lineStart, exactMatch.start);
    const end = Math.min(lineEnd, exactMatch.end);

    if (start >= end) {
      return [];
    }

    return [{ start: start - lineStart, end: end - lineStart }];
  }

  private renderHighlightedExcerpt(text: string, width: number, rangesOverride?: Array<{ start: number; end: number }>): string {
    if (!this.query && !rangesOverride) {
      return truncateToWidth(text, width, "…", true);
    }

    const ranges = rangesOverride ?? getMatchRanges(text, this.query);
    if (ranges.length === 0) {
      return this.highlightText(truncateToWidth(text, width, "…", true), this.query);
    }

    const firstRange = ranges[0]!;
    const matchLength = Math.max(1, firstRange.end - firstRange.start);
    const targetStart = Math.max(0, firstRange.start - Math.max(0, Math.floor((width - matchLength) / 2)));
    const targetEnd = Math.min(text.length, Math.max(firstRange.end, targetStart + width));
    const start = Math.max(0, targetEnd - width);
    const end = Math.min(text.length, Math.max(firstRange.end, start + width));
    const leftEllipsis = start > 0;
    const rightEllipsis = end < text.length;
    const excerptBudget = Math.max(1, width - (leftEllipsis ? 1 : 0) - (rightEllipsis ? 1 : 0));
    const excerptEnd = Math.min(text.length, start + excerptBudget);
    const excerpt = text.slice(start, excerptEnd);
    const adjustedRanges = ranges
      .map((range) => ({
        start: Math.max(0, range.start - start) + (leftEllipsis ? 1 : 0),
        end: Math.min(excerpt.length, range.end - start) + (leftEllipsis ? 1 : 0),
      }))
      .filter((range) => range.end > range.start);
    const decorated = `${leftEllipsis ? "…" : ""}${excerpt}${rightEllipsis ? "…" : ""}`;

    return this.highlightText(decorated, this.query, undefined, adjustedRanges);
  }

  private highlightText(text: string, query: string, options?: { selected?: boolean }, rangesOverride?: Array<{ start: number; end: number }>): string {
    const ranges = rangesOverride ?? getMatchRanges(text, query);
    const base = (value: string) => (options?.selected ? this.theme.fg("accent", value) : value);
    const highlight = (value: string) => this.theme.fg("accent", this.theme.bold(value));

    if (ranges.length === 0) {
      return base(text);
    }

    let result = "";
    let cursor = 0;

    for (const range of ranges) {
      if (range.start > cursor) {
        result += base(text.slice(cursor, range.start));
      }

      result += highlight(text.slice(range.start, range.end));
      cursor = range.end;
    }

    if (cursor < text.length) {
      result += base(text.slice(cursor));
    }

    return result;
  }

  private pad(content: string, width: number): string {
    const truncated = truncateToWidth(content, width, "…", true);
    return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
  }
}

async function pickBlockWithPreview(ctx: ExtensionContext, blocks: CodeBlock[], title: string, signal?: AbortSignal): Promise<CodeBlock | undefined> {
  return ctx.ui.custom<CodeBlock | undefined>(
    (tui: TUI, _theme: Theme, _keybindings: unknown, done: (result: CodeBlock | undefined) => void) =>
      new BlockPickerOverlay(tui, () => ctx.ui.theme, blocks, title, done, signal),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "85%",
        minWidth: 60,
        maxHeight: "85%",
        margin: 1,
      },
    },
  );
}

async function pickBlockWithSelect(ctx: ExtensionContext, blocks: CodeBlock[], title: string, signal?: AbortSignal): Promise<CodeBlock | undefined> {
  const labels = blocks.map((block, index) => `${index + 1}. ${formatBlockLabel(block)}`);
  const selected = await ctx.ui.select(title, labels, { signal });
  if (!selected) {
    return undefined;
  }

  return blocks[labels.indexOf(selected)];
}

async function pickBlock(ctx: ExtensionContext, blocks: CodeBlock[], title: string, signal?: AbortSignal): Promise<CodeBlock | undefined> {
  if (blocks.length === 0) {
    return undefined;
  }

  if (blocks.length === 1 || !ctx.hasUI) {
    return blocks[0];
  }

  if (ctx.mode !== "tui") {
    return pickBlockWithSelect(ctx, blocks, title, signal);
  }

  try {
    const selected = await pickBlockWithPreview(ctx, blocks, title, signal);
    return selected;
  } catch (error) {
    signal?.throwIfAborted();
    console.warn("[copy-smart] preview picker failed, falling back to standard select", error);
    ctx.ui.notify?.("Preview picker unavailable, falling back to the standard block picker.", "warning");
    return pickBlockWithSelect(ctx, blocks, title, signal);
  }
}

async function resolveBlockSelection(ctx: ExtensionContext, blocks: CodeBlock[], selector: string, signal?: AbortSignal): Promise<CodeBlock | undefined> {
  const normalized = normalizeSearchText(selector);
  if (!normalized) {
    return pickBlock(ctx, blocks, "Copy which block?", signal);
  }

  if (/^\d+$/.test(normalized)) {
    return blocks[Number.parseInt(normalized, 10) - 1];
  }

  if (normalized === "last") {
    return blocks[blocks.length - 1];
  }

  const exactLanguageMatches = blocks.filter((block) => (block.language ?? "").toLowerCase() === normalized);
  if (exactLanguageMatches.length === 1) {
    return exactLanguageMatches[0];
  }
  if (exactLanguageMatches.length > 1) {
    return pickBlock(ctx, exactLanguageMatches, `Multiple ${normalized} blocks found`, signal);
  }

  const fuzzyMatches = blocks.filter((block) => block.codeSearchText.includes(normalized));

  if (fuzzyMatches.length === 1) {
    return fuzzyMatches[0];
  }
  if (fuzzyMatches.length > 1) {
    return pickBlock(ctx, fuzzyMatches, `Multiple matches for ${selector}`, signal);
  }

  return undefined;
}

function notifyCopied(ctx: ExtensionContext, label: string, result: CopySuccess) {
  ctx.ui.notify(result.unconfirmed
    ? `Sent ${label} via ${result.backend} (clipboard not verified)`
    : `Copied ${label} via ${result.backend}`, "info");
}

function notifyCopyError(ctx: ExtensionContext, message: string) {
  ctx.ui.notify(message, "error");
}

async function copySelectedBlock(ctx: ExtensionContext, work: CopyWork, selector?: string): Promise<boolean> {
  const lastAssistant = getLastAssistantText(ctx.sessionManager);
  if (!lastAssistant) {
    notifyCopyError(ctx, "No assistant message with text found.");
    return false;
  }

  const blocks = extractCodeBlocks(lastAssistant.text);
  if (blocks.length === 0) {
    notifyCopyError(ctx, "No fenced code blocks found in the last assistant message.");
    return false;
  }

  const block = await resolveBlockSelection(ctx, blocks, selector ?? "", work.signal);
  work.assertCurrent();
  work.signal.throwIfAborted();
  if (!block) {
    if (selector?.trim()) {
      notifyCopyError(ctx, `No code block matched '${selector.trim()}'.`);
    }
    return false;
  }

  work.assertCurrent();

  work.signal.throwIfAborted();

  const result = await copyToClipboard(block.code, ctx.mode, work.signal);

  work.assertCurrent();
  if (!result.ok) {
    notifyCopyError(ctx, `Copy failed: ${result.error}`);
    return false;
  }

  notifyCopied(ctx, `block ${block.index}${block.language ? ` (${block.language})` : ""}`, result);
  return true;
}

async function copySmart(ctx: ExtensionContext, work: CopyWork, selector?: string): Promise<boolean> {
  const lastAssistant = getLastAssistantText(ctx.sessionManager);
  if (!lastAssistant) {
    notifyCopyError(ctx, "No assistant message with text found.");
    return false;
  }

  const blocks = extractCodeBlocks(lastAssistant.text);
  if (selector?.trim()) {
    return copySelectedBlock(ctx, work, selector);
  }

  if (blocks.length === 1) {
    work.assertCurrent();
    work.signal.throwIfAborted();
    const result = await copyToClipboard(blocks[0].code, ctx.mode, work.signal);
    work.assertCurrent();
    if (!result.ok) {
      notifyCopyError(ctx, `Copy failed: ${result.error}`);
      return false;
    }

    notifyCopied(ctx, `block 1${blocks[0].language ? ` (${blocks[0].language})` : ""}`, result);
    return true;
  }

  if (blocks.length > 1) {
    return copySelectedBlock(ctx, work);
  }

  work.assertCurrent();

  work.signal.throwIfAborted();

  const result = await copyToClipboard(lastAssistant.text, ctx.mode, work.signal);

  work.assertCurrent();
  if (!result.ok) {
    notifyCopyError(ctx, `Copy failed: ${result.error}`);
    return false;
  }

  notifyCopied(ctx, "last assistant message", result);
  return true;
}

export default function (pi: ExtensionAPI) {
  const sessionWork = createSessionWork(pi);
  const runCopy = async (ctx: ExtensionContext, selector?: string, blockOnly = false) => {
    const work = sessionWork.start(ctx.signal);
    try {
      work.signal.throwIfAborted();
      if (blockOnly) await copySelectedBlock(ctx, work, selector);
      else await copySmart(ctx, work, selector);
    } catch (error) {
      if (work.isCurrent() && !isCancelledWork(error)) throw error;
    } finally {
      work.dispose();
    }
  };
  pi.registerCommand("copy-smart", {
    description: "Copy the last assistant code block when obvious, otherwise prompt or fall back to the full message",
    handler: async (args, ctx) => {
      await runCopy(ctx, args);
    },
  });

  pi.registerCommand("copy-block", {
    description: "Copy a fenced code block from the last assistant message by number, language, or picker",
    handler: async (args, ctx) => {
      await runCopy(ctx, args, true);
    },
  });

  pi.registerCommand("copy-debug", {
    description: "Show SSH/tmux clipboard diagnostics for copy-smart",
    handler: async (_args, ctx) => {
      const work = sessionWork.start(ctx.signal);
      try {
        const report = await buildCopyDebugReport(ctx.mode, work.signal);
        work.assertCurrent();
        pi.sendMessage({ customType: "copy-debug", content: report, display: true });
        ctx.ui.notify("Posted copy debug report", "info");
      } catch (error) {
        if (work.isCurrent() && !isCancelledWork(error)) throw error;
      } finally {
        work.dispose();
      }
    },
  });

  pi.registerShortcut("ctrl+alt+y", {
    description: "Copy the latest assistant code block or message",
    handler: async (ctx) => {
      await runCopy(ctx);
    },
  });
}
