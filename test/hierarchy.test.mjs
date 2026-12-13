import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("task hierarchy over the actual MCP stdio entry point", async () => {
  const home = await mkdtemp(join(tmpdir(), "google-tasks-mcp-test-"));
  const dir = join(home, ".config", "google-tasks-mcp");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "credentials.json"), JSON.stringify({
    access_token: "synthetic-test-token",
    expiry_date: Date.now() + 60 * 60 * 1000,
  }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", new URL("./mock-google.mjs", import.meta.url).href,
      fileURLToPath(new URL("../build/index.js", import.meta.url))],
    env: { HOME: home, USERPROFILE: home, GOOGLE_CLIENT_ID: "synthetic-client-id",
      GOOGLE_CLIENT_SECRET: "synthetic-secret", GOOGLE_REFRESH_TOKEN: "" },
    cwd: home,
  });
  const client = new Client({ name: "hierarchy-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.equal(result.content[0].type, "text");
      const text = result.content[0].text;
      return JSON.parse(text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : text);
    };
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
    await client.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
