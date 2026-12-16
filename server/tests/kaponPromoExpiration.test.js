const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

function loadService(records) {
  const db = {
    collection: (name) => ({ doc: (id) => ({ key: `${name}/${id}` }) }),
    async runTransaction(run) {
      const writes = [];
      const result = await run({
        get: async (ref) => ({ exists: records.has(ref.key), data: () => records.get(ref.key) }),
        set: (ref, value, options) => writes.push([ref.key, options?.merge ? { ...records.get(ref.key), ...value } : value]),
      });
      for (const [key, value] of writes) records.set(key, value);
      return result;
    },
  };
  const filename = path.resolve(__dirname, "../src/services/kaponPromoExpiration.service.js");
  const loaded = new Module(filename);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = (name) => name === "../config/postgresDatabase" ? { db } : originalRequire(name);
  loaded._compile(fs.readFileSync(filename, "utf8"), filename);
  return loaded.exports;
}

test("expired Kapon promotion is deactivated once with one deterministic notification", async () => {
  const now = Date.parse("2030-01-01T12:00:00Z");
  const records = new Map([
    ["lowCostKaponPromo/low-cost-kapon", { isActive: true, revision: 4, endsAt: "2030-01-01T11:59:00Z", startsAt: "2030-01-01T10:00:00Z" }],
    ["promotionDetails/low-cost-kapon", { title: "Low-Cost Kapon" }],
  ]);
  const { deactivateExpiredKaponPromo } = loadService(records);
  assert.equal(await deactivateExpiredKaponPromo(now), true);
  assert.equal(records.get("lowCostKaponPromo/low-cost-kapon").isActive, false);
  assert.equal(records.get("lowCostKaponPromo/low-cost-kapon").revision, 5);
  assert.equal(records.get("promotionDetails/low-cost-kapon").deactivationReason, "expired");
  assert.equal(records.get("notifications/low-cost-kapon-expired-5").targetRoles[0], "admin");
  assert.equal(await deactivateExpiredKaponPromo(now), false);
  assert.equal([...records.keys()].filter((key) => key.startsWith("notifications/")).length, 1);
});

test("active promotion remains unchanged before its end time", async () => {
  const now = Date.parse("2030-01-01T11:00:00Z");
  const records = new Map([["lowCostKaponPromo/low-cost-kapon", { isActive: true, revision: 2, endsAt: "2030-01-01T12:00:00Z" }]]);
  const { deactivateExpiredKaponPromo } = loadService(records);
  assert.equal(await deactivateExpiredKaponPromo(now), false);
  assert.equal(records.get("lowCostKaponPromo/low-cost-kapon").isActive, true);
  assert.equal(records.size, 1);
});
