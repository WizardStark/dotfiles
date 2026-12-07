import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const extension = (name) => readFile(new URL(`../home/.pi/agent/extensions/${name}.ts`, import.meta.url), "utf8");

test("rendering-only extensions do not replace execution; Pi owns bash", async () => {
  const badges = await extension("tool-badges");
  assert.match(badges, /registerToolRenderer/);
  assert.doesNotMatch(badges, /create(?:Read|Edit|Write|Bash)Tool|registerTool\(/);
  assert.match(badges, /parentToolCallId/);
  assert.match(badges, /durationMs: event\.durationMs/);
  await assert.rejects(extension("zsh-env"), { code: "ENOENT" });
  const settings = JSON.parse(await readFile(new URL("../home/.pi/agent/settings.json", import.meta.url), "utf8"));
  assert.equal(settings.shellPath, "~/.pi/agent/extensions/lib/login-zsh");
});

test("interactive and orchestration tools are model-only, while delegation retains its execution gate", async () => {
  for (const [file, names] of [
    ["ask-user-question", ["ask_user_question"]],
    ["three-tier-routing", ["advisor_design"]],
    ["reviewer-subagent", ["review_changes"]],
    ["supervisor-worker", ["load_delegation_tools", "delegate_scout", "delegate_scouts", "delegate_worker", "delegate_workers"]],
  ]) {
    const source = await extension(file);
    for (const name of names) {
      assert.match(source, new RegExp(`name: "${name}",\\s*exposure: "model-only"`), `${file}: ${name}`);
    }
  }
  const supervisor = await extension("supervisor-worker");
  assert.match(supervisor, /getWorkflowMode\(state\) !== "three-tier"\s*&&\s*isDelegationToolName\(event\.toolName\)/);
  assert.match(supervisor, /getWorkflowMode\(state\) === "plain" && event\.toolName === "advisor_design"/);
});
