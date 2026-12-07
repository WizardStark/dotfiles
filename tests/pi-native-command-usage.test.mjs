import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { importExtension, packageDir, piSdk } from "./pi-test-helpers.mjs";

test("/review records native usage without adding a usage message to model context", async () => {
  const sdk = await piSdk();
  const ai = await import(pathToFileURL(join(packageDir, "../../@earendil-works/pi-ai/dist/index.js")));
  const { default: reviewer } = await importExtension("reviewer-subagent.ts");
  const cwd = await mkdtemp(join(tmpdir(), "pi-native-review-"));
  let session;
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    await writeFile(join(cwd, "change.txt"), "Offline review fixture\n");
    const faux = ai.fauxProvider({ provider: "offline-review", models: [{ id: "fixture" }], tokensPerSecond: 100000 });
    const report = "No findings in the offline fixture.";
    let nextContext;
    faux.setResponses([
      ai.fauxAssistantMessage(report),
      context => { nextContext = context.messages; return ai.fauxAssistantMessage("Acknowledged."); },
    ]);
    const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null,
      allowModelNetwork: false, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = sdk.SettingsManager.inMemory();
    const sessionManager = sdk.SessionManager.inMemory(cwd);
    const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [reviewer] });
    await resourceLoader.reload();
    ({ session } = await sdk.createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel(),
      resourceLoader, sessionManager, settingsManager, thinkingLevel: "off", tools: [] }));
    await session.bindExtensions({ mode: "print" });
    const before = session.getSessionStats();
    await session.prompt("/review final");
    assert.equal(faux.state.callCount, 1);
    const entries = sessionManager.getEntries().filter(entry => entry.type === "usage");
    assert.equal(entries.length, 1);
    const { kind, provider, model, usage } = entries[0];
    assert.deepEqual({ kind, provider, model }, { kind: "review", provider: "offline-review", model: "fixture" });
    const after = session.getSessionStats();
    assert.ok(usage.input > 0 && usage.output > 0);
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      assert.equal(after.tokens[key] - before.tokens[key], usage[key], key);
    }
    assert.equal(after.tokens.total - before.tokens.total, usage.totalTokens);
    assert.equal(after.cost - before.cost, usage.cost.total);

    const [reviewMessage] = sessionManager.buildSessionContext().messages;
    assert.deepEqual(sessionManager.buildSessionContext().messages.map(message => message.role), ["custom"]);
    assert.equal(reviewMessage.content, `## Reviewer report\n\n${report}`);

    const followUp = "Continue after the review.";
    await session.prompt(followUp);
    const conversation = nextContext.filter(message => message.role !== "system");
    assert.deepEqual(conversation.map(message => message.role), ["user", "user"]);
    assert.deepEqual(conversation[0].content, [{ type: "text", text: reviewMessage.content }]);
    assert.deepEqual(conversation[1].content, [{ type: "text", text: followUp }]);
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
