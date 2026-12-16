const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

function createFixture() {
  const records = new Map([
    ["pets/pet-1", { id: "pet-1", customerId: "customer-1" }],
    ["appointments/pending-1", { id: "pending-1", petRecordId: "pet-1", status: "Pending", slotId: "slot-1" }],
    ["appointments/approved-1", { id: "approved-1", petRecordId: "pet-1", status: "Approved", slotId: "slot-2" }],
    ["appointments/completed-1", { id: "completed-1", petRecordId: "pet-1", status: "Completed", slotId: "slot-3" }],
    ["notifications/notice-1", { id: "notice-1", relatedAppointmentId: "pending-1", message: "Old booking notice" }],
  ]);
  const collection = (name) => ({
    doc: (id) => ({ key: `${name}/${id}`, id, type: "doc" }),
    where: (field, op, value) => ({ type: "query", collection: name, field, op, value }),
  });
  const db = {
    collection,
    async runTransaction(run) {
      const writes = [];
      const result = await run({
        get: async (ref) => {
          if (ref.type === "query") {
            const docs = [...records].filter(([key, value]) => key.startsWith(`${ref.collection}/`) && value?.[ref.field] === ref.value)
              .map(([key, data]) => ({ id: key.split("/")[1], ref: { key }, data: () => data }));
            return { docs };
          }
          return { exists: records.has(ref.key), data: () => records.get(ref.key) };
        },
        delete: (ref) => writes.push([ref.key, null]),
        set: (ref, value, options) => writes.push([ref.key, options?.merge ? { ...records.get(ref.key), ...value } : value]),
      });
      for (const [key, value] of writes) value === null ? records.delete(key) : records.set(key, value);
      return result;
    },
  };
  const filename = path.resolve(__dirname, "../src/controllers/pet.controller.js");
  const loaded = new Module(filename);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = (name) => name === "../config/postgresDatabase" ? { db }
    : name === "../utils/ApiError" ? { ApiError: class ApiError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; } } }
      : name === "sharp" ? (() => ({ metadata: async () => ({}), rotate: () => ({ resize: () => ({ toBuffer: async () => Buffer.alloc(1) }) }) }))
        : originalRequire(name);
  loaded._compile(fs.readFileSync(filename, "utf8"), filename);
  return { records, deletePet: loaded.exports.deletePet };
}

test("pet deletion preserves completed history and marks notifications for removed reserved bookings", async () => {
  const { records, deletePet } = createFixture();
  const response = { json(value) { this.body = value; } };
  await deletePet({ params: { id: "pet-1" }, auth: { user: { uid: "customer-1", role: "customer" } } }, response);
  assert.equal(records.has("pets/pet-1"), false);
  assert.equal(records.has("appointments/pending-1"), false);
  assert.equal(records.has("appointments/approved-1"), false);
  assert.equal(records.has("appointments/completed-1"), true);
  assert.deepEqual(response.body.deletedAppointmentIds.sort(), ["approved-1", "pending-1"]);
  assert.equal(records.get("notifications/notice-1").relatedRecordDeleted, "pet");
  assert.match(records.get("notifications/notice-1").message, /time slot released/);
});
