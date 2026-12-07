import { execCapture } from "./process.ts";

/** Keep stdout verbatim so callers can parse NUL-delimited paths or patch text. */
export async function readGitOutput(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  timeout = 15_000,
): Promise<string | undefined> {
  const result = await execCapture("git", args, cwd, timeout, signal);
  signal?.throwIfAborted();
  return result.code === 0 && !result.timedOut ? result.stdout : undefined;
}

export async function getGitRepoRoot(
  cwd: string,
  signal?: AbortSignal,
  timeout = 5_000,
): Promise<string | undefined> {
  const stdout = await readGitOutput(cwd, ["rev-parse", "--show-toplevel"], signal, timeout);
  return stdout?.replace(/\r?\n$/, "") || undefined;
}
