import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Start the built server over stdio with the given mock modules preloaded.
// signedIn writes a credentials file first so tools skip the auth flow.
export async function startServer({ mocks, signedIn = true, env = {} }) {
  const home = await mkdtemp(join(tmpdir(), "google-tasks-mcp-test-"));
  const credentialsDir = join(home, ".config", "google-tasks-mcp");
  if (signedIn) {
    await mkdir(credentialsDir, { recursive: true });
    await writeFile(join(credentialsDir, "credentials.json"), JSON.stringify({
      access_token: "synthetic-test-token",
      expiry_date: Date.now() + 60 * 60 * 1000,
    }));
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...mocks.flatMap((mock) => ["--import", new URL(mock, import.meta.url).href]),
      fileURLToPath(new URL("../build/index.js", import.meta.url)),
    ],
    env: { HOME: home, USERPROFILE: home, GOOGLE_CLIENT_ID: "synthetic-client-id",
      GOOGLE_CLIENT_SECRET: "synthetic-secret", GOOGLE_REFRESH_TOKEN: "", ...env },
    cwd: home,
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);

  // Call a tool, assert it succeeded, and return its text.
  const callText = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.content[0].type, "text");
    return result.content[0].text;
  };
  // Same, parsing the JSON after any "Task updated successfully:" style prefix.
  const call = async (name, args) => {
    const text = await callText(name, args);
    return JSON.parse(text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : text);
  };
  const close = async () => {
    await client.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  };
  return { home, credentialsDir, call, callText, close };
}
