const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { createStatusEmailWorker, TYPE } = require("../src/services/appointmentStatusEmail.service");

function fixture(status = "Pending") {
  const initial = { id: "booking", customerId: "customer", status, petName: "Milo", service: "Consultation", serviceId: "consultation", scheduleDate: "2030-02-01", scheduleTime: "09:00" };
  const records = new Map([["appointments/booking", initial]]);
  const makeQuery = (name, filters = [], count = Infinity) => ({
    doc: id => ({ key: `${name}/${id}`, id }),
    where: (field, op, value) => makeQuery(name, [...filters, { field, op, value }], count),
    orderBy: () => makeQuery(name, filters, count), limit: value => makeQuery(name, filters, value),
    get: async () => get({ name, filters, count }), name, filters, count,
  });
  const get = async ref => ref.key ? { exists: records.has(ref.key), data: () => records.get(ref.key) }
    : { docs: [...records].filter(([key, data]) => key.startsWith(`${ref.name}/`) && ref.filters.every(({field,op,value}) => op === "==" ? data[field] === value : op === "in" ? value.includes(data[field]) : data[field] <= value))
      .slice(0, ref.count).map(([key, data]) => ({ id: key.split("/")[1], ref: { key }, data: () => data })) };
  let tail = Promise.resolve();
  const db = { collection: name => makeQuery(name), runTransaction: action => {
    const pending = tail.then(async () => {
      const writes = [];
      const result = await action({ get, set: (ref, data, options) => writes.push([ref.key, options?.merge ? { ...records.get(ref.key), ...data } : data]) });
      if (db.failCommit) throw new Error("commit failed");
      writes.forEach(([key, data]) => records.set(key, data));
      return result;
    });
    tail = pending.catch(() => {}); return pending;
  } };
  const load = name => {
    const filename = path.resolve(__dirname, "../src/controllers", name);
    const controller = new Module(filename); controller.filename = filename; controller.paths = Module._nodeModulePaths(path.dirname(filename));
    const original = controller.require.bind(controller);
    controller.require = name => name === "../config/postgresDatabase" ? { db } : original(name);
    controller._compile(fs.readFileSync(filename, "utf8"), filename);
    return controller.exports;
  };
  const { saveAppointment } = load("appointment.controller.js");
  const { disableAvailabilitySlot } = load("schedule.controller.js");
  const jobs = () => [...records.values()].filter(data => data.notificationType === TYPE);
  const save = async (updates, role = "staff") => {
    let response;
    const uid = role === "customer" ? "customer" : "employee";
    const fullName = role === "admin" ? "Alex Administrator" : role === "staff" ? "Sam Staff" : "Casey Customer";
    await saveAppointment({ params: { id: "booking" }, body: { ...records.get("appointments/booking"), ...updates }, auth: { user: { uid, fullName, role } } }, { json: value => { response = value; } });
    return response;
  };
  return { db, records, initial, save, jobs, closeSlot: async () => {
    let response;
    await disableAvailabilitySlot({ params: { id: "slot" }, auth: { user: { uid: "employee", fullName: "Taylor Staff", role: "staff" } } }, { json: value => { response = value; } });
    return response;
  } };
}

for (const role of ["admin", "staff"]) {
  test(`${role} approval and duplicate requests create exactly one committed event`, async () => {
    const app = fixture();
    const first = await app.save({ status: "Approved", actorName: "Forged Frontend Name", lifecycleEvents: [
      { status: "Approved", action: "Forged", actorId: "forged-id", actorName: "Forged Frontend Name", actorRole: "admin" },
    ] }, role);
    assert.equal(first.emailNotification.state, "pending");
    const audit = app.records.get("appointments/booking").lifecycleEvents[0];
    assert.equal(audit.action, "Appointment approved");
    assert.equal(audit.actorId, "employee");
    assert.equal(audit.actorName, role === "admin" ? "Alex Administrator" : "Sam Staff");
    assert.equal(audit.actorRole, role);
    assert.equal(app.jobs().length, 1);
    await app.save({ status: "Approved" }, role); await app.save({ status: "Approved", notes: "internal only" }, role);
    const events = app.records.get("appointments/booking").lifecycleEvents;
    assert.equal(events.length, 2, "a repeated unchanged request adds no duplicate audit record");
    assert.equal(events[1].action, "Appointment details updated");
    assert.equal(events[1].actorName, role === "admin" ? "Alex Administrator" : "Sam Staff");
    assert.equal(app.jobs().length, 1); assert.equal(app.jobs()[0].details.notes, undefined);
  });
}
test("approval creates one customer notice and customer cancellation creates one admin notice", async () => {
  const approved = fixture();
  await approved.save({ status: "Approved" }, "admin");
  const approvalNotice = approved.records.get("notifications/appointment-booking-approved");
  assert.equal(approvalNotice.title, "Appointment approved");
  assert.equal(approvalNotice.targetUserId, "customer");
  assert.equal(approvalNotice.relatedAppointmentId, "booking");
  assert.match(approvalNotice.message, /Milo.*Consultation.*2030-02-01.*09:00.*approved/i);
  assert.equal(approvalNotice.readBy.length, 0);
  await approved.save({ status: "Approved" }, "admin");
  assert.equal([...approved.records.keys()].filter(key => key === "notifications/appointment-booking-approved").length, 1);

  const cancelled = fixture("Approved");
  await cancelled.save({ status: "Cancelled" }, "customer");
  const cancellationNotice = cancelled.records.get("notifications/appointment-booking-customer-cancelled");
  assert.equal(cancellationNotice.title, "Appointment cancelled by customer");
  assert.deepEqual(cancellationNotice.targetRoles, ["admin"]);
  assert.equal(cancellationNotice.actorRole, "customer");
  assert.equal(cancellationNotice.relatedAppointmentId, "booking");
  assert.match(cancellationNotice.message, /Milo.*Consultation.*2030-02-01.*09:00/);
  await cancelled.save({ status: "Cancelled" }, "customer");
  assert.equal([...cancelled.records.keys()].filter(key => key === "notifications/appointment-booking-customer-cancelled").length, 1);
});
test("concurrent approval retries serialize with the appointment and create one event", async () => {
  const app = fixture();
  await Promise.all([app.save({ status: "Approved" }), app.save({ status: "Approved" })]);
  assert.equal(app.jobs().length, 1);
});
for (const [previous, status] of [["Pending", "Rejected"], ["Approved", "Cancelled"]]) {
  test(`${previous} -> ${status} uses the existing authorized decision reason`, async () => {
    const app = fixture(previous);
    await app.save({ status, decision: { category: "C", reason: "Clinic staffing is unavailable." } });
    assert.equal(app.jobs().length, 1); assert.equal(app.jobs()[0].details.reason, "Clinic staffing is unavailable.");
    assert.equal(app.records.get("appointments/booking").status, status);
    await assert.rejects(app.save({ status: "Approved" })); assert.equal(app.jobs().length, 1);
  });
}
test("invalid decisions, failed commits, and customer approvals cannot create email work", async () => {
  const app = fixture();
  await assert.rejects(app.save({ status: "Approved" }, "customer"));
  await assert.rejects(app.save({ status: "Rejected" }));
  assert.equal(app.jobs().length, 0);
  app.db.failCommit = true; await assert.rejects(app.save({ status: "Approved" }), /commit failed/);
  assert.equal(app.jobs().length, 0); assert.equal(app.records.get("appointments/booking").status, "Pending");
});
test("API rejects inappropriate appointment notes and staff explanations before saving", async () => {
  const app = fixture();
  await assert.rejects(app.save({ notes: "gago ka" }), error => error.statusCode === 400 && error.details?.code === "INVALID_TEXT");
  await assert.rejects(app.save({ status: "Rejected", decision: { category: "C", reason: "Please stop, gago ka now." } }),
    error => error.statusCode === 400 && error.details?.code === "INVALID_TEXT");
  await assert.rejects(app.save({ status: "Approved", cancellationReason: "gago ka" }),
    error => error.statusCode === 400 && error.details?.code === "INVALID_TEXT");
  assert.equal(app.records.get("appointments/booking").status, "Pending");
  assert.equal(app.jobs().length, 0);
});
test("customer cancellation and unchanged reads/assignment edits never enqueue staff decision mail", async () => {
  const app = fixture("Approved"); await app.save({ notes: "internal only" });
  assert.equal(app.jobs().length, 0);
  await app.save({ status: "Cancelled" }, "customer"); assert.equal(app.jobs().length, 0);
});
test("rescheduling and detail updates create authenticated audit events while assignment remains historical", async () => {
  const app = fixture();
  await app.save({ scheduleDate: "2030-02-02" }, "staff");
  let events = app.records.get("appointments/booking").lifecycleEvents;
  assert.equal(events.length, 1);
  assert.equal(events[0].action, "Appointment rescheduled");
  assert.ok(events[0].changedFields.includes("scheduleDate"));
  await app.save({ scheduleDate: "2030-02-02" }, "staff");
  assert.equal(app.records.get("appointments/booking").lifecycleEvents.length, 1);
  await app.save({ assignedStaff: "Taylor Staff", actorName: "Spoofed Name" }, "staff");
  events = app.records.get("appointments/booking").lifecycleEvents;
  assert.equal(events.length, 1, "assignment payloads cannot change or create an assignment audit event");
  assert.equal(app.records.get("appointments/booking").assignedStaff, undefined);
  await app.save({ notes: "Updated by clinic" }, "staff");
  events = app.records.get("appointments/booking").lifecycleEvents;
  assert.equal(events[1].action, "Appointment details updated");
  assert.equal(events[1].actorName, "Sam Staff");
});
test("email failure leaves the committed staff decision intact", async () => {
  const app = fixture(); await app.save({ status: "Approved", customerEmail: "wrong@example.invalid", customerId: "request-supplied-account" });
  const worker = createStatusEmailWorker({ db: app.db, pause: async () => {}, resolveRecipient: async id => { assert.equal(id, "customer"); return "correct@example.invalid"; }, makeEnvelope: (_job, to) => ({ to }), send: async () => { throw new Error("simulated outage"); } });
  await worker.run();
  assert.equal(app.records.get("appointments/booking").status, "Approved");
  assert.equal(app.jobs()[0].deliveryState, "pending"); assert.equal(app.jobs()[0].attempts, 1);
});
test("closing a slot atomically queues each actual cancellation and a repeated closure queues nothing", async () => {
  const app = fixture("Approved");
  app.records.set("availabilitySlots/slot", { id: "slot", date: "2030-02-01", time: "09:00", isOpen: true });
  app.records.get("appointments/booking").slotId = "slot";
  await app.closeSlot();
  assert.equal(app.records.get("appointments/booking").status, "Cancelled");
  const event = app.records.get("appointments/booking").lifecycleEvents[0];
  assert.equal(event.actorId, "employee"); assert.equal(event.actorName, "Taylor Staff"); assert.equal(event.actorRole, "staff");
  assert.equal(event.action, "Appointment cancelled due to schedule closure");
  assert.equal(app.jobs().length, 1); assert.match(app.jobs()[0].details.reason, /closed this date/);
  await app.closeSlot(); assert.equal(app.jobs().length, 1);
});
