const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

test("self-service profile controller forwards the requested username", async () => {
  let savedUpdates;
  const modules = {
    "../services/authAttempts.service": { assertAttemptsAllowed() {}, recordFailedAttempt() {}, resetAttempts() {} },
    "../constants/auth": require("../src/constants/auth"),
    "../config/env": { env: {} },
    "../services/user.service": {
      createPortalUser() {}, deletePortalUser() {}, ensureAdminCanMutateTarget() {}, listPortalUsers() {},
      getUserByUid: async () => ({ uid: "customer", passwordHash: "stored-hash" }),
      toPublicUser: user => user,
      updateOwnUser: async (_uid, updates) => { savedUpdates = updates; return { uid: "customer", ...updates }; },
      updatePortalUser() {},
    },
    "../utils/ApiError": require("../src/utils/ApiError"),
    "../utils/password": { hashPassword() {}, assertStrongPassword() {}, verifyPasswordHash: (password, hash) => password === "correct-password" && hash === "stored-hash" },
    "../utils/setupGuard": { assertAuthSetupReady() {} },
    "../services/trustedDevice.service": { revokeTrustedDevicesForUser() {} },
  };
  const filename = path.resolve(__dirname, "../src/controllers/user.controller.js");
  const controller = new Module(filename, module);
  controller.filename = filename;
  controller.paths = module.paths;
  const realRequire = controller.require.bind(controller);
  controller.require = id => id in modules ? modules[id] : realRequire(id);
  controller._compile(fs.readFileSync(filename, "utf8"), filename);

  let response;
  await controller.exports.updateMyProfile({
    auth: { user: { uid: "customer", role: "customer" } },
    body: { fullName: "Test Customer", username: "test_customer2", email: "test@example.com", phone: "09123456789", currentPassword: "correct-password" },
  }, { status() { return this; }, json(value) { response = value; return value; } });

  assert.equal(savedUpdates.username, "test_customer2");
  assert.equal(response.user.username, "test_customer2");
});
