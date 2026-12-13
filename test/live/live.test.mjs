// Runs against the real Google Tasks API. Not part of `npm test`.
//
//   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... GOOGLE_REFRESH_TOKEN=... npm run test:live
//
// Creates a temporary task list, works in it, and deletes it at the end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../server.mjs";

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env;
const configured = GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REFRESH_TOKEN;

test("task tools against the real Google Tasks API", { skip: !configured && "set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN" }, async (t) => {
  const { call, callText, close } = await startServer({
    mocks: [], signedIn: false,
    env: { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN },
  });
  let tasklist;
  try {
    const list = await call("create-tasklist", { title: `mcp-googletasks live test ${new Date().toISOString()}` });
    tasklist = list.id;
    assert.ok(tasklist);

    const parent = await call("create-task", { tasklist, title: "Parent" });
    const child = await call("create-task", { tasklist, title: "Child", parent: parent.id });
    const sibling = await call("create-task", { tasklist, title: "Sibling", parent: parent.id, previous: child.id });

    await t.test("create places subtasks under the parent, after the sibling", async () => {
      assert.equal(child.parent, parent.id);
      assert.equal(sibling.parent, parent.id);
      assert.ok(sibling.position > child.position, `${sibling.position} should sort after ${child.position}`);
    });

    await t.test("list-tasks returns parent and position", async () => {
      const tasks = await call("list-tasks", { tasklist });
      const byId = Object.fromEntries(tasks.map((task) => [task.id, task]));
      assert.equal(byId[child.id].parent, parent.id);
      assert.equal(byId[parent.id].parent, undefined);
      assert.ok(byId[child.id].position);
    });

    await t.test("update-task renames and sets, then clears, the due date", async () => {
      const updated = await call("update-task", { tasklist, task: child.id, title: "Child renamed", due: "2030-01-15T00:00:00.000Z" });
      assert.equal(updated.title, "Child renamed");
      assert.equal(updated.due, "2030-01-15T00:00:00.000Z");
      assert.equal(updated.parent, parent.id, "patch must not drop the parent");

      await call("update-task", { tasklist, task: child.id, due: null });
      const fetched = await call("get-task", { tasklist, task: child.id });
      assert.equal(fetched.due, undefined);
      assert.equal(fetched.title, "Child renamed", "clearing due must not touch the title");
    });

    await t.test("complete-task then reopening via update-task", async () => {
      const completed = await call("complete-task", { tasklist, task: child.id });
      assert.equal(completed.status, "completed");
      assert.ok(completed.completed);

      await call("update-task", { tasklist, task: child.id, status: "needsAction" });
      const reopened = await call("get-task", { tasklist, task: child.id });
      assert.equal(reopened.status, "needsAction");
      assert.equal(reopened.completed, undefined);
    });

    await t.test("move-task with no parent moves to the top level", async () => {
      const moved = await call("move-task", { tasklist, task: child.id });
      assert.equal(moved.parent, undefined);
    });

    await t.test("update-tasklist renames the list", async () => {
      const renamed = await call("update-tasklist", { tasklist, title: "mcp-googletasks live test (renamed)" });
      assert.equal(renamed.title, "mcp-googletasks live test (renamed)");
    });
  } finally {
    if (tasklist) await callText("delete-tasklist", { tasklist });
    await close();
  }
});
