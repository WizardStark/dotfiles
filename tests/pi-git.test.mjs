import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importExtension } from "./pi-test-helpers.mjs";

const { getGitRepoRoot, readGitOutput } = await importExtension("lib/git.ts");
const { execCapture } = await importExtension("lib/process.ts");

test("shared Git helpers distinguish failure from empty output and preserve path delimiters", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, process.platform === "win32" ? "repo" : "repo ");
  const nested = join(root, "nested");
  await mkdir(nested, { recursive: true });
  assert.equal(await getGitRepoRoot(nested), undefined);
  execFileSync("git", ["init", "-q", root]);
  const canonicalRoot = await realpath(root);
  assert.equal(await realpath(await getGitRepoRoot(nested)), canonicalRoot);
  assert.equal(await readGitOutput(root, ["ls-files", "-z"]), "");
  await writeFile(join(nested, "space ü.txt"), "fixture\n");
  assert.equal(await readGitOutput(nested, ["ls-files", "--others", "-z"]), "space ü.txt\0");
  await assert.rejects(getGitRepoRoot(root, AbortSignal.abort()), { name: "AbortError" });
});

test("process capture reports a timeout and does not wait for the child to finish normally", async () => {
  const result = await execCapture(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], tmpdir(), 100);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.code, 0);
});
