export const APPOINTMENT_STATUSES = ["Pending", "Approved", "Completed", "Rejected", "Cancelled", "No Show"];

export const APPOINTMENT_COLORS = {
  Pending: { background: "#FFF4D6", text: "#8C5A08", border: "#E8B958" },
  Approved: { background: "#DDF5E6", text: "#187A4B", border: "#80C69C" },
  Completed: { background: "#165B3B", text: "#FFFFFF", border: "#165B3B" },
  Rejected: { background: "#FDE8EC", text: "#B32943", border: "#EAA0AE" },
  Cancelled: { background: "#FDE8EC", text: "#B32943", border: "#EAA0AE" },
  "No Show": { background: "#F1F3F5", text: "#5B636D", border: "#9CA3AF" },
};

export function appointmentStatusLabel(status) {
  const normalized = typeof status === "string" ? status.trim().toLowerCase().replace(/[\s_-]+/g, " ") : "";
  if (["expired", "no show"].includes(normalized)) return "No Show";
  if (["accepted", "confirmed", "approved"].includes(normalized)) return "Approved";
  if (["pending", "completed", "rejected", "cancelled", "canceled"].includes(normalized)) {
    if (normalized === "canceled") return "Cancelled";
    return normalized[0].toUpperCase() + normalized.slice(1);
  }
  return status || "Pending";
}

export function appointmentDateKey(appointment) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(appointment?.scheduleDate || "")) return appointment.scheduleDate;
  const date = new Date(appointment?.schedule);
  if (!Number.isFinite(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const value = (type) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function formatAppointmentNotificationSummary(notification = {}) {
  const petName = notification.petName || notification.subjectName || "Pet";
  const rawDate = typeof notification.appointmentDate === "string" ? notification.appointmentDate : "";
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? new Date(`${rawDate}T12:00:00`) : new Date(rawDate);
  const date = Number.isFinite(parsedDate.getTime())
    ? new Intl.DateTimeFormat("en-PH", { month: "short", day: "numeric", year: "numeric", timeZone: "Asia/Manila" }).format(parsedDate)
    : "Date unavailable";
  const rawTime = typeof notification.appointmentTime === "string" ? notification.appointmentTime : "";
  const match = /^(\d{1,2}):(\d{2})$/.exec(rawTime);
  const hour = match ? Number(match[1]) : NaN;
  const time = match && hour >= 0 && hour <= 23
    ? `${String(hour % 12 || 12).padStart(2, "0")}:${match[2]} ${hour >= 12 ? "PM" : "AM"}`
    : rawTime || "Time unavailable";
  return `${petName} | ${date} at ${time}`;
}

export function appointmentStart(appointment) {
  const date = appointmentDateKey(appointment);
  if (!date) return "";
  if (/^\d{2}:\d{2}/.test(appointment.scheduleTime || "")) {
    const start = `${date}T${appointment.scheduleTime.slice(0, 5)}:00`;
    return Number.isFinite(Date.parse(`${start}+08:00`)) ? start : "";
  }
  const parsed = new Date(appointment.schedule);
  if (!Number.isFinite(parsed.getTime())) return "";
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(parsed);
  return `${date}T${time}:00`;
}

export function compareAppointmentSchedule(left, right) {
  return (appointmentStart(left) || "9999").localeCompare(appointmentStart(right) || "9999") ||
    String(left.id || "").localeCompare(String(right.id || ""));
}

function appointmentCreationTime(appointment) {
  const value = appointment?.created_at ?? appointment?.createdAt;
  if (value && typeof value.toDate === "function") return value.toDate().getTime();
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (value && typeof value === "object" && Number.isFinite(value.seconds)) {
    return value.seconds * 1000 + Math.floor((Number(value.nanoseconds) || 0) / 1e6);
  }
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

export function compareAppointmentCreatedNewest(left, right) {
  const leftCreated = appointmentCreationTime(left);
  const rightCreated = appointmentCreationTime(right);
  if (leftCreated === null && rightCreated === null) return 0;
  if (leftCreated === null) return 1;
  if (rightCreated === null) return -1;
  return rightCreated - leftCreated;
}

export function getCustomerAppointmentStats(appointments = []) {
  const statuses = appointments.map((appointment) => appointmentStatusLabel(appointment?.status));
  return {
    total: appointments.length,
    pending: statuses.filter((status) => status === "Pending").length,
    confirmed: statuses.filter((status) => status === "Approved").length,
    completed: statuses.filter((status) => status === "Completed").length,
  };
}

export function findNearestUpcomingAppointment(appointments = [], now = Date.now()) {
  const nowTime = now instanceof Date ? now.getTime() : Number(now);
  return appointments
    .filter((appointment) => ["Pending", "Approved"].includes(appointmentStatusLabel(appointment?.status)))
    .map((appointment) => {
      const start = appointmentStart(appointment);
      const startsAt = start ? Date.parse(`${start}+08:00`) : NaN;
      return { appointment, startsAt };
    })
    .filter(({ startsAt }) => Number.isFinite(startsAt) && startsAt >= nowTime)
    .sort((left, right) => left.startsAt - right.startsAt)
    .map(({ appointment, startsAt }) => ({ appointment, startsAt: new Date(startsAt) }))[0] || null;
}

export function filterAppointmentList(appointments, status = "All", search = "") {
  const query = search.trim().toLowerCase();
  return appointments.filter((appointment) =>
    (status === "All" || appointmentStatusLabel(appointment.status) === status) &&
    (!query || [appointment.petName, appointment.service, appointment.ownerName, appointment.customerEmail,
      appointment.assignedStaff, appointmentStatusLabel(appointment.status), appointment.scheduleDate, appointment.scheduleTime]
      .some((value) => String(value || "").toLowerCase().includes(query))));
}

export function paginateAppointmentList(appointments, requestedPage, pageSize = 3) {
  const pageCount = Math.max(1, Math.ceil(appointments.length / pageSize));
  const page = Math.min(Math.max(0, requestedPage), pageCount - 1);
  return { page, pageCount, appointments: appointments.slice(page * pageSize, (page + 1) * pageSize) };
}

export function groupPendingAppointments(appointments) {
  const groups = new Map();
  appointments.slice().sort(compareAppointmentSchedule)
    .forEach((appointment) => {
      const date = appointmentDateKey(appointment);
      if (!groups.has(date)) groups.set(date, []);
      groups.get(date).push(appointment);
    });
  return [...groups].map(([date, records]) => ({ date, appointments: records }));
}
