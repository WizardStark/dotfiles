import assert from "node:assert/strict";
import test from "node:test";
import { importExtension } from "./pi-test-helpers.mjs";

const { createDelegationActivityRecorder } = await importExtension("lib/supervisor-activity.ts");
const { createSubagentActivityPanel } = await importExtension("lib/supervisor-activity-panel.ts");

const delegation = () => ({ id: "1", title: "Task", workerModel: "model", phase: "running", role: "worker" });

test("activity history is bounded and unchanged details do not refresh", () => {
  const item = delegation();
  let renders = 0;
  const recorder = createDelegationActivityRecorder(new Map([[item.id, item]]), () => renders++);
  recorder.recordDelegationDetail(item.id, `a${"b".repeat(1200)}`);
  recorder.recordDelegationDetail(item.id, ` ${"b".repeat(1200)} `);
  assert.equal(item.detailText, "b".repeat(1200));
  assert.equal(renders, 1);
  for (let i = 0; i < 10; i++) {
    recorder.recordDelegationActivity(item.id, {
      lastActivityLine: ` event ${i} `,
      toolEvent: { kind: "start", toolName: `tool${i}` },
    });
  }
  assert.deepEqual(item.recentActivity, Array.from({ length: 8 }, (_, i) => `event ${i + 2}`));
  assert.equal(item.recentToolEvents.length, 8);
  assert.equal(item.recentToolEvents[0].toolName, "tool2");
});

test("panel reads live items and stops refreshing after disposal", async () => {
  const items = [delegation()];
  const panel = createSubagentActivityPanel(() => items.slice());
  let component;
  let renders = 0;
  const showing = panel.show({ hasUI: true, mode: "tui", ui: {
    custom: (factory) => new Promise((resolve) => {
      component = factory({ requestRender: () => renders++ }, {
        fg: (_, text) => text, bold: (text) => text,
      }, { matches: () => false }, () => { component.dispose(); resolve(); });
    }),
  } });
  assert.match(component.render(80).join("\n"), /Task/);
  items.pop();
  panel.refresh();
  assert.equal(renders, 1);
  assert.match(component.render(80).join("\n"), /No active subagents/);
  component.handleInput("\x1b");
  await showing;
  panel.refresh();
  assert.equal(renders, 1);
});
