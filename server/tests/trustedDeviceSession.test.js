const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

function loadAuthenticate(claims) {
  const user = { uid: "admin-1", email: "admin@example.test", role: "admin", accountStatus: "active", fraudStatus: "normal" };
  const dependencies = {
    "../config/env": { env: { auth: { jwtSecret: "test" } } },
    "../services/token.service": { verifyAccessToken: () => claims },
    "../services/sessionSecurity.service": { validateSessionSecurity: async () => {} },
    "../services/user.service": { getUserByUid: async () => user, getUserByAuthId: async () => user, toPublicUser: (value) => value },
    "../constants/auth": { FRAUD_STATUSES: { SUSPENDED: "suspended", BANNED: "banned" }, USER_STATUSES: { ACTIVE: "active" } },
    "../utils/ApiError": { ApiError: class ApiError extends Error { constructor(statusCode, message, details) { super(message); this.statusCode = statusCode; this.details = details; } } },
    "../services/supabaseAuth.service": { isSupabaseAccessToken: () => false },
    "../services/trustedDevice.service": { TRUSTED_DEVICE_TTL_MS: 14 * 24 * 60 * 60 * 1000 },
  };
  const filename = path.resolve(__dirname, "../src/middlewares/authenticate.js");
  const loaded = new Module(filename);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = (name) => name in dependencies ? dependencies[name] : originalRequire(name);
  loaded._compile(fs.readFileSync(filename, "utf8"), filename);
  return loaded.exports.authenticate;
}

async function authenticate(claims) {
  let nextError;
  let nextCalled = false;
  await loadAuthenticate(claims)({ headers: { authorization: "Bearer test" } }, {}, (error) => {
    nextError = error;
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  return nextError;
}

test("expired Admin auth cannot reach protected backend routes", async () => {
  const error = await authenticate({ sub: "admin-1", role: "admin", email: "admin@example.test", accountStatus: "active", iat: Math.floor((Date.now() - 14 * 86400000) / 1000) });
  assert.equal(error.statusCode, 401);
  assert.equal(error.details.code, "TRUSTED_DEVICE_EXPIRED");
});

test("recent Admin OTP session remains valid", async () => {
  const error = await authenticate({ sub: "admin-1", role: "admin", email: "admin@example.test", accountStatus: "active", iat: Math.floor(Date.now() / 1000) });
  assert.equal(error, undefined);
});
