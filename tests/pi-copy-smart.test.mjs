import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importExtension, mockApi } from "./pi-test-helpers.mjs";

test("copy commands preserve selectors and smart defaults through Pi's clipboard", { skip: process.platform !== "linux" }, async (t) => {
  const api = mockApi();
  (await importExtension("copy-smart.ts")).default(api);
  const keys = ["TMUX", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY", "TERMUX_VERSION", "WSL_DISTRO_NAME", "WSL_INTEROP", "PI_CLIPBOARD_OSC52", "XDG_SESSION_TYPE", "MOSH_CONNECTION", "TERM", "TERM_PROGRAM", "KITTY_WINDOW_ID", "WEZTERM_EXECUTABLE", "GHOSTTY_RESOURCES_DIR", "ITERM_SESSION_ID", "VSCODE_GIT_IPC_HANDLE"];
  const previous = keys.map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];
  process.env.TERM = "dumb";
  const copies = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk, ...args) => {
    const match = /^\x1b\]52;c;([^\x07]*)\x07$/.exec(String(chunk));
    if (!match) return write(chunk, ...args);
    copies.push(Buffer.from(match[1], "base64").toString("utf8"));
    return true;
  });
  const notices = [];
  let text = "```js\none\n```\n```sh\ntwo\n```";
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } }] },
    ui: { notify: (...notice) => notices.push(notice), select: async (_title, options) => options[1] },
  };
  await api.commands.get("copy-block").handler("2", ctx);
  assert.deepEqual(copies, []);
  assert.equal(notices.at(-1)[1], "error");
  process.env.PI_CLIPBOARD_OSC52 = "1";
  await api.commands.get("copy-block").handler("2", ctx);
  assert.match(notices.at(-1)[0], /clipboard not verified/);
  await api.commands.get("copy-block").handler("js", ctx);
  await api.commands.get("copy-smart").handler("", ctx);
  text = "```js\nonly\n```";
  await api.commands.get("copy-smart").handler("", ctx);
  text = "No fenced code.";
  await api.commands.get("copy-smart").handler("", ctx);
  assert.deepEqual(copies, ["two", "one", "two", "only", text]);
});

test("an SSH tmux session still uses tmux's clipboard route first", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-copy-tmux-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.property(process, "env", { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMUX: "fixture", SSH_CONNECTION: "fixture", PI_CLIPBOARD_OSC52: "1", TEST_COPY_FILE: join(dir, "copied") });
  await writeFile(join(dir, "tmux"), '#!/bin/sh\n[ "$*" = "load-buffer -w -" ] || exit 1\ncat > "$TEST_COPY_FILE"\n', { mode: 0o700 });
  const api = mockApi();
  (await importExtension("copy-smart.ts")).default(api);
  await api.commands.get("copy-block").handler("sh", {
    mode: "tui",
    hasUI: true,
    sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: "```sh\nprintf test\n```" } }] },
    ui: { notify() {} },
  });
  assert.equal(await readFile(join(dir, "copied"), "utf8"), "printf test");
});

for (const [command, route] of [["copy-block", "tmux"], ["copy-debug", "tmux"], ["copy-block", "wayland"]]) {
  test(`${command} cancels a running ${route} clipboard subprocess`, { skip: process.platform === "win32" || (route === "wayland" && process.platform !== "linux") }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pi-copy-cancel-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const started = join(dir, "started");
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_STARTED: started };
    if (route === "wayland") {
      for (const key of ["TMUX", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH_CONNECTION", "WSL_DISTRO_NAME", "WSL_INTEROP"]) delete env[key];
      env.WAYLAND_DISPLAY = "fixture";
    } else {
      env.TMUX = "fixture";
    }
    t.mock.property(process, "env", env);
    await writeFile(join(dir, "wl-copy"), '#!/bin/sh\n[ "$*" = "-t text/plain" ] || exit 1\necho "$$" > "$TEST_STARTED"\nexec sleep 20\n', { mode: 0o700 });
    await writeFile(join(dir, "tmux"), '#!/bin/sh\nif [ "$1" = load-buffer ] || [ "$1" = -V ]; then echo "$$" > "$TEST_STARTED"; exec sleep 20; fi\n', { mode: 0o700 });
    const api = mockApi();
    (await importExtension("copy-smart.ts")).default(api);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const pending = api.commands.get(command).handler("sh", {
      mode: "tui", hasUI: true, signal: controller.signal,
      sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", content: "```sh\nprintf test\n```" } }] },
      ui: { notify: () => assert.fail("cancelled command must not notify") },
    });
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      pid = Number(await readFile(started, "utf8").catch(() => ""));
      if (!pid) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(pid, "clipboard subprocess started");
    controller.abort();
    await pending;
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); }
      catch (error) { assert.equal(error.code, "ESRCH"); return; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("cancelled clipboard subprocess survived");
  });
}
