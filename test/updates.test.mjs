import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "./server.mjs";

// mock-google.mjs asserts each patch body; a full-body update or a stray
// get-then-update fails there.
test("updates send only the changed fields", async () => {
  const { call, close } = await startServer({ mocks: ["./mock-google.mjs"] });
  try {
    assert.equal((await call("update-task", { tasklist: "list", task: "rename", title: "Renamed" })).title, "Renamed");
    assert.equal((await call("update-task", { tasklist: "list", task: "reopen", status: "needsAction" })).completed, null);
    assert.equal((await call("update-task", { tasklist: "list", task: "cleardue", due: null })).due, null);
    assert.equal((await call("complete-task", { tasklist: "list", task: "done" })).status, "completed");
    assert.equal((await call("update-tasklist", { tasklist: "list", title: "Renamed list" })).title, "Renamed list");
  } finally {
    await close();
  }
});
