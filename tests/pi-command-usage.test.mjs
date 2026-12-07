import assert from "node:assert/strict";
import test from "node:test";
import { importExtension } from "./pi-test-helpers.mjs";

const { commandUsage } = await importExtension("lib/command-usage.ts");
const { createSessionWork } = await importExtension("lib/session-work.ts");
const source = {
  provider: "test-provider", model: "test-model",
  usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};

function setup() {
  const entries = [];
  const hooks = new Map();
  const pi = { appendUsage: (entry) => entries.push(entry), on: (event, fn) => hooks.set(event, fn) };
  return { entries, hooks, pi, session: createSessionWork(pi) };
}

for (const kind of ["btw", "review", "advisor"]) {
  test(`${kind} records complete usage once per invocation`, () => {
    const { entries, pi, session } = setup();
    for (let i = 0; i < 2; i++) {
      const work = session.start();
      const record = commandUsage(pi, kind, work);
      record(undefined);
      record({ usage: source.usage });
      record(source);
      record(source);
      work.dispose();
    }
    assert.deepEqual(entries, [{ kind, ...source }, { kind, ...source }]);
  });
}

test("does not append after cancellation or a session/branch change", () => {
  const { entries, hooks, pi, session } = setup();
  const cancelled = AbortSignal.abort();
  commandUsage(pi, "btw", session.start())(source, cancelled);
  commandUsage(pi, "review", session.start(cancelled))(source);
  for (const event of ["session_start", "session_tree", "session_shutdown"]) {
    const work = session.start();
    const record = commandUsage(pi, "advisor", work);
    hooks.get(event)();
    record(source);
  }
  assert.deepEqual(entries, []);
  commandUsage(pi, "advisor", session.start())(source);
  assert.deepEqual(entries, [{ kind: "advisor", ...source }]);
});
