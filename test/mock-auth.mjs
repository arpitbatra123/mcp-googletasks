import assert from "node:assert/strict";
import { OAuth2Client } from "google-auth-library";

// Stand in for Google's token endpoint. Only "good-code" with a PKCE verifier works.
OAuth2Client.prototype.getToken = async function (options) {
  assert.equal(typeof options, "object", "getToken must be called with a code verifier");
  assert.match(options.codeVerifier, /^[A-Za-z0-9._~-]{43,128}$/);
  if (options.code !== "good-code") throw new Error("invalid_grant");
  return {
    tokens: { access_token: "synthetic-access", refresh_token: "synthetic-refresh",
      expiry_date: Date.now() + 60 * 60 * 1000 },
    res: null,
  };
};
