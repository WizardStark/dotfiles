import { execFile, spawn } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { release } from "node:os";
import { copyToClipboard as copyViaPi, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export type CopySuccess = { ok: true; backend: string; unconfirmed?: boolean };
type CopyResult = CopySuccess | { ok: false; error: string };

type ClipboardBackend = {
  name: string;
  command: string;
  args: string[];
  supported?: () => boolean;
};

const CLIPBOARD_COMMAND_TIMEOUT_MS = 5000;
function getWindowsClipboardBackends(): ClipboardBackend[] {
  return [
    {
      name: "powershell Set-Clipboard",
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-Command",
        "[Console]::InputEncoding=[System.Text.Encoding]::UTF8; $text=[Console]::In.ReadToEnd(); Set-Clipboard -Value $text",
      ],
    },
    { name: "clip", command: "clip", args: [] },
    { name: "clip.exe", command: "clip.exe", args: [] },
  ];
}

function isWsl(): boolean {
  return process.platform === "linux" && !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(release()));
}

function isWaylandSession(): boolean {
  return !!(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");
}

function isX11Session(): boolean {
  return !!(process.env.DISPLAY || process.env.XDG_SESSION_TYPE === "x11");
}

function getClipboardBackends(): ClipboardBackend[] {
  switch (process.platform) {
    case "darwin":
      return [{ name: "pbcopy", command: "pbcopy", args: [] }];
    case "win32":
      return getWindowsClipboardBackends();
    default:
      return [
        ...(isWsl() ? getWindowsClipboardBackends() : []),
        ...(process.env.TERMUX_VERSION ? [{ name: "termux-clipboard-set", command: "termux-clipboard-set", args: [] }] : []),
        {
          name: "wl-copy",
          command: "wl-copy",
          args: ["-t", "text/plain"],
          supported: isWaylandSession,
        },
        {
          name: "xclip",
          command: "xclip",
          args: ["-selection", "clipboard", "-in", "-silent"],
          supported: isX11Session,
        },
        {
          name: "xsel",
          command: "xsel",
          args: ["--clipboard", "--input"],
          supported: isX11Session,
        },
      ];
  }
}

function isSshSession(): boolean {
  return !!(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY || process.env.MOSH_CONNECTION);
}

function likelySupportsOsc52(): boolean {
  const term = (process.env.TERM ?? "").toLowerCase();
  const termProgram = (process.env.TERM_PROGRAM ?? "").toLowerCase();

  return !!(
    process.env.KITTY_WINDOW_ID ||
    process.env.WEZTERM_EXECUTABLE ||
    process.env.GHOSTTY_RESOURCES_DIR ||
    process.env.ITERM_SESSION_ID ||
    process.env.VSCODE_GIT_IPC_HANDLE ||
    term.includes("kitty") ||
    term.includes("wezterm") ||
    term.includes("ghostty") ||
    term.includes("foot") ||
    term.includes("alacritty") ||
    termProgram.includes("kitty") ||
    termProgram.includes("wezterm") ||
    termProgram.includes("ghostty") ||
    termProgram.includes("iterm") ||
    termProgram.includes("vscode")
  );
}

function encodeOsc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}

function encodeTmuxPassthrough(sequence: string): string {
  return `\u001bPtmux;${sequence.replace(/\u001b/g, "\u001b\u001b")}\u001b\\`;
}

function copyViaTmuxPassthrough(text: string): CopyResult {
  let fd: number | undefined;

  try {
    fd = openSync("/dev/tty", "w");
    writeSync(fd, encodeTmuxPassthrough(encodeOsc52(text)));
    return { ok: true, backend: "tmux passthrough OSC52", unconfirmed: true };
  } catch (error) {
    return { ok: false, error: `tmux passthrough: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (typeof fd === "number") {
      closeSync(fd);
    }
  }
}

function copyViaOsc52(text: string): CopyResult {
  let fd: number | undefined;

  try {
    fd = openSync("/dev/tty", "w");
    writeSync(fd, encodeOsc52(text));
    return { ok: true, backend: "OSC52", unconfirmed: true };
  } catch (error) {
    return { ok: false, error: `OSC52: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (typeof fd === "number") {
      closeSync(fd);
    }
  }
}

function runCommand(command: string, args: string[], signal?: AbortSignal, input?: string): Promise<{ stdout: string; error?: string }> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      signal,
      timeout: CLIPBOARD_COMMAND_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      resolve({ stdout: stdout.trim(), error: error
        ? error.code === "ENOENT" ? "not installed" : stderr.trim() || (error.killed ? "timed out" : `exit ${error.code ?? error.signal ?? "unknown"}`)
        : undefined });
    });
    child.stdin?.on("error", () => { /* A failed command can close stdin early. */ });
    child.stdin?.end(input);
  });
}

function runClipboardWriter(backend: ClipboardBackend, text: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Clipboard owners can fork and keep inherited pipes open. Do not capture
    // their output or keep them in Pi's terminal process group.
    const child = spawn(backend.command, backend.args, {
      cwd: "/",
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    let settled = false;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else resolve(error);
    };
    const stop = () => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.unref();
      finish("timed out");
    };
    const timer = setTimeout(stop, CLIPBOARD_COMMAND_TIMEOUT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" ? "not installed" : error.message));
    child.on("close", (code, childSignal) => finish(code === 0 ? undefined : `exit ${code ?? childSignal ?? "unknown"}`));
    child.stdin.on("error", () => { /* A failed command can close stdin early. */ });
    child.stdin.end(text);
  });
}

function canUsePiOsc52(mode: ExtensionContext["mode"]): boolean {
  // Pi's headless Linux path emits OSC52 without checking terminal support.
  // Exclude WSL here: Pi may launch non-cancellable Windows interop helpers.
  return mode === "tui" && !process.env.TMUX && !isSshSession()
    && process.platform === "linux" && !isWsl() && !isWaylandSession() && !isX11Session()
    && !process.env.TERMUX_VERSION
    && (likelySupportsOsc52() || process.env.PI_CLIPBOARD_OSC52 === "1");
}

function canUseDirectLocalOsc52(): boolean {
  return !process.env.TMUX && !isSshSession() && likelySupportsOsc52();
}

export async function copyToClipboard(text: string, mode: ExtensionContext["mode"], signal?: AbortSignal): Promise<CopyResult> {
  signal?.throwIfAborted();
  const attempts: string[] = [];

  if (process.env.TMUX) {
    const { error } = await runCommand("tmux", ["load-buffer", "-w", "-"], signal, text);
    signal?.throwIfAborted();
    if (!error) return { ok: true, backend: "tmux load-buffer -w", unconfirmed: true };
    attempts.push(`tmux load-buffer: ${error}`);
    const result = copyViaTmuxPassthrough(text);
    if (result.ok) return result;
    attempts.push(result.error);
  } else if (isSshSession()) {
    const result = copyViaOsc52(text);
    if (result.ok) return result;
    attempts.push(result.error);
  }

  for (const backend of getClipboardBackends()) {
    if (backend.supported && !backend.supported()) continue;
    const error = await runClipboardWriter(backend, text, signal);
    signal?.throwIfAborted();
    if (!error) return { ok: true, backend: backend.name };
    attempts.push(`${backend.name}: ${error}`);
  }

  if (canUsePiOsc52(mode)) {
    try {
      await copyViaPi(text);
      signal?.throwIfAborted();
      return { ok: true, backend: "Pi OSC52", unconfirmed: true };
    } catch (error) {
      signal?.throwIfAborted();
      attempts.push(`Pi OSC52: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (canUseDirectLocalOsc52()) {
    const result = copyViaOsc52(text);
    if (result.ok) return result;
    attempts.push(result.error);
  }

  return { ok: false, error: attempts.join("; ") || "no clipboard backend available" };
}

export async function buildCopyDebugReport(mode: ExtensionContext["mode"], signal?: AbortSignal): Promise<string> {
  const commandBackends = getClipboardBackends();
  const lines = [
    "copy-debug",
    `platform: ${process.platform}`,
    `kernel: ${release()}`,
    `term: ${process.env.TERM ?? "(unset)"}`,
    `term_program: ${process.env.TERM_PROGRAM ?? "(unset)"}`,
    `tmux env: ${process.env.TMUX ? "yes" : "no"}`,
    `ssh env: ${isSshSession() ? "yes" : "no"}`,
    `wsl: ${isWsl() ? "yes" : "no"}`,
    `wayland: ${isWaylandSession() ? "yes" : "no"}`,
    `x11: ${isX11Session() ? "yes" : "no"}`,
    `tty: ${process.env.TTY ?? process.env.SSH_TTY ?? "(unknown)"}`,
    `osc52 ssh path: ${!process.env.TMUX && isSshSession() ? "yes" : "no"}`,
    `osc52 local fallback: ${(canUsePiOsc52(mode) || canUseDirectLocalOsc52()) ? "yes" : "no"}`,
    "",
    "backend order:",
  ];

  if (process.env.TMUX) {
    lines.push("- tmux load-buffer -w");
    lines.push("- tmux passthrough OSC52");
  }
  if (!process.env.TMUX && isSshSession()) {
    lines.push("- direct OSC52");
  }
  for (const backend of commandBackends) {
    lines.push(`- ${backend.name}`);
  }
  if (canUsePiOsc52(mode)) lines.push("- Pi copyToClipboard (unverified OSC52)");
  if (canUseDirectLocalOsc52()) lines.push("- direct OSC52 (local fallback)");

  const availability = await Promise.all(["tmux", ...commandBackends.map(backend => backend.command)].map(async command => {
    const result = await runCommand(process.platform === "win32" ? "where" : "sh", process.platform === "win32"
      ? [command] : ["-c", 'command -v "$1"', "sh", command], signal);
    return !result.error;
  }));
  lines.push("", "command availability:");
  const tmuxAvailable = availability[0];
  if (process.env.TMUX || tmuxAvailable) lines.push(`- tmux: ${tmuxAvailable ? "yes" : "no"}`);
  commandBackends.forEach((backend, index) => lines.push(`- ${backend.name}: ${availability[index + 1] ? "yes" : "no"}`));

  if (process.env.TMUX || tmuxAvailable) {
    const probes = [
      ["version", ["-V"]],
      ["set-clipboard", ["show-options", "-sqv", "set-clipboard"]],
      ["allow-passthrough", ["show-options", "-wqv", "allow-passthrough"]],
      ["client termname", ["display-message", "-p", "#{client_termname}"]],
      ["client termfeatures", ["display-message", "-p", "#{client_termfeatures}"]],
      ["default-terminal", ["show-options", "-gqv", "default-terminal"]],
      ["terminal-features", ["show-options", "-gqv", "terminal-features"]],
    ] as const;
    const values = await Promise.all(probes.map(async ([label, args]) => {
      if (!process.env.TMUX && args[0] === "display-message") return `- ${label}: (not in tmux)`;
      const { error, stdout } = await runCommand("tmux", [...args], signal);
      return `- ${label}: ${error || stdout || "(empty)"}`;
    }));
    lines.push("", "tmux state:", ...values);
  }

  lines.push(
    "",
    "notes:",
    "- For kitty -> local tmux -> ssh -> remote tmux, the local tmux client must advertise clipboard support.",
    "- After tmux.conf changes, fully reattach local tmux if client_termfeatures still looks stale.",
    "- Successful /dev/tty writes do not prove the outer terminal accepted OSC52."
  );

  return lines.join("\n");
}

