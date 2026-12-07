import { spawn } from "node:child_process";

type ExecResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
};

export async function execCapture(
  command: string,
  args: string[],
  cwd: string,
  timeout = 30_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  signal?.throwIfAborted();
  return await new Promise<ExecResult>((resolvePromise) => {
    const proc = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let settled = false, timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      if (settled) return;
      proc.kill("SIGTERM");
      killTimer ??= setTimeout(() => proc.kill("SIGKILL"), 5000);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", terminate);
      resolvePromise({ stdout, stderr, code, timedOut });
    };
    if (timeout > 0) timer = setTimeout(() => { timedOut = true; terminate(); }, timeout);
    proc.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    proc.on("close", finish);
    proc.on("error", (error) => { stderr += `${error.message}\\n`; finish(1); });
    if (signal?.aborted) terminate();
    else signal?.addEventListener("abort", terminate, { once: true });
  });
}
