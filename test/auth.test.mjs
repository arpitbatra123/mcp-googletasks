import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "./server.mjs";

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

test("sign-in checks state, uses PKCE and finishes from the callback", async () => {
  const redirect = `http://127.0.0.1:${await freePort()}/oauth2callback`;
  const { credentialsDir, callText, close } = await startServer({
    mocks: ["./mock-auth.mjs"], signedIn: false, env: { GOOGLE_REDIRECT_URI: redirect },
  });
  try {
    const text = await callText("authenticate");
    const authUrl = new URL(text.match(/https:\/\/accounts\.google\.com\S+/)[0]);
    const state = authUrl.searchParams.get("state");
    assert.match(state, /^[0-9a-f]{64}$/);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.match(authUrl.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(authUrl.searchParams.get("redirect_uri"), redirect);

    assert.equal((await fetch(`${redirect}?code=good-code&state=wrong`)).status, 400);
    assert.equal((await fetch(`${redirect}?code=good-code`)).status, 400);
    assert.equal((await fetch(new URL("/elsewhere", redirect))).status, 404);
    assert.equal((await fetch(`${redirect}?error=access_denied&state=${state}`)).status, 400);

    const done = await fetch(`${redirect}?code=good-code&state=${state}`);
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Google Tasks is connected/);

    const saved = JSON.parse(await readFile(join(credentialsDir, "credentials.json"), "utf8"));
    assert.equal(saved.access_token, "synthetic-access");
    assert.equal(saved.refresh_token, "synthetic-refresh");

    // The code was already exchanged by the callback; pasting it too is harmless.
    assert.match(await callText("set-auth-code", { code: "good-code" }), /Already authenticated/);
  } finally {
    await close();
  }
});

test("set-auth-code still works when the callback page can't be reached", async () => {
  const redirect = `http://127.0.0.1:${await freePort()}/oauth2callback`;
  const { callText, close } = await startServer({
    mocks: ["./mock-auth.mjs"], signedIn: false, env: { GOOGLE_REDIRECT_URI: redirect },
  });
  try {
    await callText("authenticate");
    assert.match(await callText("set-auth-code", { code: "good-code" }), /Authentication successful/);
  } finally {
    await close();
  }
});
