import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getGitRepoRoot, readGitOutput } from "./git.ts";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { isSecretPath } from "./secret-paths.ts";

export type WorkingTreeSnapshot = {
  root: string;
  files: Map<string, string>;
};

export function normalizePath(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$|^\//g, "")
    .trim();
}

async function listGitFiles(
  root: string,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  const stdout = await readGitOutput(root, ["ls-files", "-co", "--exclude-standard"], signal, 20_000);
  if (stdout === undefined) return undefined;
  return stdout
    .split("\n")
    .map((line) => normalizePath(line))
    .filter(Boolean);
}

async function listFilesRecursive(
  root: string,
  current = root,
): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const absolutePath = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(root, absolutePath)));
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = normalizePath(relative(root, absolutePath));
    if (!relativePath) continue;
    files.push(relativePath);
  }
  return files.sort();
}

async function hashFile(filePath: string): Promise<string> {
  if (await isSecretPath(filePath)) return getSecretFileState(filePath);
  const content = await readFile(filePath);
  return createHash("sha1").update(content).digest("hex");
}

function getSecretIndexState(indexEntry: string | undefined): string {
  if (!indexEntry) return "index:absent";
  const [mode, , stage] = indexEntry.split(" ");
  return `index:present:mode:${mode || "unknown"}:stage:${stage || "unknown"}`;
}

async function getSecretFileState(absolutePath: string): Promise<string> {
  try {
    const file = await stat(absolutePath);
    return `secret:present:size:${file.size}:mtime:${file.mtimeMs}:ctime:${file.ctimeMs}`;
  } catch {
    return "secret:absent";
  }
}

type GitDirtyEntry = {
  path: string;
  status: string;
  marker?: string;
};

async function getGitDirtyEntries(
  root: string,
  signal?: AbortSignal,
): Promise<GitDirtyEntry[] | undefined> {
  const stdout = await readGitOutput(root, ["status", "--porcelain=v1", "-z", "-uall"], signal, 10_000);
  if (stdout === undefined) return undefined;

  const tokens = stdout.split("\0").filter(Boolean);
  const entries: GitDirtyEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const firstPath = normalizePath(token.slice(3));
    if (!firstPath) continue;

    const renamedOrCopied = /[RC]/.test(status);
    if (renamedOrCopied) {
      const secondPath = normalizePath(tokens[index + 1] ?? "");
      if (secondPath) {
        entries.push({
          path: secondPath,
          status,
          marker: `rename-old:${status}:${firstPath}`,
        });
        index += 1;
      }
      entries.push({
        path: firstPath,
        status,
        marker: `rename-new:${status}:${secondPath || "(unknown)"}`,
      });
      continue;
    }

    entries.push({
      path: firstPath,
      status,
    });
  }

  return entries;
}

async function getGitIndexEntries(
  root: string,
  signal?: AbortSignal,
): Promise<Map<string, string> | undefined> {
  const stdout = await readGitOutput(root, ["ls-files", "-s", "-z"], signal, 10_000);
  if (stdout === undefined) return undefined;

  const entries = new Map<string, string>();
  for (const token of stdout.split("\0")) {
    const tab = token.indexOf("\t");
    if (tab < 0) continue;
    const path = normalizePath(token.slice(tab + 1));
    if (!path) continue;
    entries.set(path, token.slice(0, tab));
  }
  return entries;
}

export async function getUserEditReminder(ctx: ExtensionContext): Promise<string> {
  try {
    const messages = ctx.sessionManager.buildSessionProjection().messages;
    const timestamp = messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.timestamp)
      .filter((value): value is number => typeof value === "number")
      .at(-1);
    if (timestamp === undefined) return "";

    const root = await getGitRepoRoot(ctx.cwd);
    if (!root) return "";
    const entries = await getGitDirtyEntries(root);
    if (!entries) return "";
    const qualifyingPaths: string[] = [];
    for (const entry of entries) {
      const path = normalizePath(entry.path);
      if (!path || qualifyingPaths.includes(path)) continue;
      try {
        const file = await stat(resolve(root, path));
        if (file.isFile() && file.mtimeMs > timestamp)
          qualifyingPaths.push(path);
      } catch {}
    }
    if (qualifyingPaths.length === 0) return "";
    const paths = qualifyingPaths.slice(0, 8);
    const additionalCount = qualifyingPaths.length - paths.length;
    const additional =
      additionalCount > 0
        ? `; ${additionalCount} additional qualifying file${additionalCount === 1 ? "" : "s"} are included in this instruction`
        : "";
    return `\n\n## User Edits\n\n- These may be intentional user edits. Before editing any detected file, state the modification you intend to make and ask the user whether they want it applied; use ask_user_question where available. Do not edit a detected file until the user confirms${additional}: ${paths.join(", ")}`;
  } catch {
    return "";
  }
}

export async function snapshotWorkingTree(
  cwd: string,
  signal?: AbortSignal,
): Promise<WorkingTreeSnapshot> {
  const repoRoot = await getGitRepoRoot(cwd, signal);
  const root = repoRoot ?? cwd;
  const dirtyEntries = repoRoot
    ? await getGitDirtyEntries(root, signal)
    : undefined;
  const indexEntries = repoRoot
    ? await getGitIndexEntries(root, signal)
    : undefined;
  const files = new Map<string, string>();

  if (dirtyEntries) {
    for (const entry of dirtyEntries) {
      if (!entry.path) continue;
      const relativePath = entry.path;
      if (await isSecretPath(relativePath, root)) {
        const indexState = indexEntries
          ? getSecretIndexState(indexEntries.get(relativePath))
          : "index:unknown";
        files.set(
          relativePath,
          `${entry.marker ?? entry.status}:${indexState}:${await getSecretFileState(resolve(root, relativePath))}`,
        );
        continue;
      }

      const indexState = indexEntries
        ? (indexEntries.get(relativePath) ?? "index:absent")
        : "index:unknown";
      const absolutePath = resolve(root, relativePath);
      try {
        files.set(
          relativePath,
          `${entry.marker ?? entry.status}:${indexState}:${await hashFile(absolutePath)}`,
        );
      } catch {
        files.set(
          relativePath,
          `${entry.marker ?? (entry.status.includes("D") ? `deleted:${entry.status}` : `missing:${entry.status}`)}:${indexState}`,
        );
      }
    }
    return { root, files };
  }

  const relativeFiles = repoRoot
    ? ((await listGitFiles(repoRoot, signal)) ??
      (await listFilesRecursive(root)))
    : await listFilesRecursive(root);

  for (const relativePath of relativeFiles) {
    const absolutePath = resolve(root, relativePath);
    try {
      if (await isSecretPath(relativePath, root)) {
        files.set(
          relativePath,
          `secret:clean:${await getSecretFileState(absolutePath)}`,
        );
        continue;
      }
      files.set(relativePath, await hashFile(absolutePath));
    } catch {
      files.set(relativePath, "missing");
    }
  }

  return { root, files };
}

export function diffSnapshots(
  before: WorkingTreeSnapshot,
  after: WorkingTreeSnapshot,
): string[] {
  const touched = new Set<string>();
  const allFiles = new Set([...before.files.keys(), ...after.files.keys()]);
  for (const file of allFiles) {
    if (before.files.get(file) !== after.files.get(file)) {
      touched.add(file);
    }
  }
  return [...touched].sort();
}

export function extractDiffRanges(
  diff: string,
): Array<{ startLine: number; endLine: number }> {
  const ranges: Array<{ startLine: number; endLine: number }> = [];
  let currentStart: number | undefined;
  let currentEnd: number | undefined;
  let sawChange = false;

  const flush = () => {
    if (sawChange && currentStart !== undefined && currentEnd !== undefined) {
      ranges.push({ startLine: currentStart, endLine: currentEnd });
    }
    currentStart = undefined;
    currentEnd = undefined;
    sawChange = false;
  };

  for (const rawLine of diff.split("\n")) {
    if (rawLine.includes("...")) {
      flush();
      continue;
    }
    const match = rawLine.match(/^([ +\-])\s*(\d+)(?:\s|$)/);
    if (!match) continue;
    if (match[1] !== "+" && match[1] !== "-") continue;
    const lineNumber = Number(match[2]);
    if (!Number.isFinite(lineNumber)) continue;
    currentStart =
      currentStart === undefined
        ? lineNumber
        : Math.min(currentStart, lineNumber);
    currentEnd =
      currentEnd === undefined ? lineNumber : Math.max(currentEnd, lineNumber);
    sawChange = true;
  }

  flush();
  return ranges;
}

export function workingTreeSignature(snapshot: WorkingTreeSnapshot): string {
  const hash = createHash("sha1");
  hash.update(`${snapshot.root}\n`);
  for (const [file, digest] of [...snapshot.files.entries()].sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    hash.update(`${file}:${digest}\n`);
  }
  return hash.digest("hex");
}
