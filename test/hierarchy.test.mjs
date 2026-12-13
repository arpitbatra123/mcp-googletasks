import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "./server.mjs";

test("task hierarchy over the actual MCP stdio entry point", async () => {
  const { call, close } = await startServer({ mocks: ["./mock-google.mjs"] });
  try {
    const tasks = await call("list-tasks", { tasklist: "list" });
    assert.deepEqual(tasks.map(({ id, parent, position }) => ({ id, parent, position })), [
      { id: "root", parent: undefined, position: "0001" },
      { id: "child", parent: "root", position: "0002" },
    ]);
    const child = await call("get-task", { tasklist: "list", task: "child" });
    assert.equal(child.parent, "root");
    assert.equal(child.position, "0002");

    const created = await call("create-task", { tasklist: "list", title: "New child",
      parent: "root", previous: "child" });
    assert.equal(created.parent, "root");
    assert.equal(created.position, "0003");
    const root = await call("create-task", { tasklist: "list", title: "New root" });
    assert.equal(root.parent, undefined);
    assert.equal(root.position, "0000");

    const moved = await call("move-task", { tasklist: "list", task: "child",
      parent: "newroot", previous: "newsibling" });
    assert.equal(moved.parent, "newroot");
    assert.equal(moved.position, "0003");
    const unparented = await call("move-task", { tasklist: "list", task: "child" });
    assert.equal(unparented.parent, undefined);
    assert.equal(unparented.position, "0000");
  } finally {
    await close();
  }
});
