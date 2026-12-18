const { assertAttemptsAllowed, recordFailedAttempt, resetAttempts } = require("../services/authAttempts.service");
const { FRAUD_STATUSES, USER_ROLES, USER_STATUSES } = require("../constants/auth");
const { env } = require("../config/env");
const {
  createPortalUser,
  deletePortalUser,
  ensureAdminCanMutateTarget,
  getUserByUid,
  listPortalUsers,
  toPublicUser,
  updateOwnUser,
  updatePortalUser,
} = require("../services/user.service");
const { ApiError } = require("../utils/ApiError");
const { hashPassword, assertStrongPassword, verifyPasswordHash } = require("../utils/password");
const { assertAuthSetupReady } = require("../utils/setupGuard");
const { revokeTrustedDevicesForUser } = require("../services/trustedDevice.service");

function normalizePortalRole(role = "") {
  const value = typeof role === "string" ? role.trim().toLowerCase() : "";

  if (![USER_ROLES.ADMIN, USER_ROLES.STAFF].includes(value)) {
    throw new ApiError(400, "Role must be either admin or staff.");
  }

  return value;
}

function normalizeAccountStatus(status = "") {
  const value = typeof status === "string" ? status.trim().toLowerCase() : "";

  if (![USER_STATUSES.ACTIVE, USER_STATUSES.INACTIVE, USER_STATUSES.SUSPENDED].includes(value)) {
    throw new ApiError(400, "Account status must be active, inactive, or suspended.");
  }

  return value;
}

function normalizeFraudStatus(status = "") {
  const value = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (!Object.values(FRAUD_STATUSES).includes(value)) {
    throw new ApiError(400, "Fraud status must be normal, flagged, restricted, suspended, or banned.");
  }
  return value;
}

function logAdminUserRequest(req, action, details = {}) {
  if (env.nodeEnv === "production") {
    return;
  }

  console.info(`[admin-users] ${action} request received`, {
    actorUid: req.auth?.user?.uid || "",
    actorEmail: req.auth?.user?.email || "",
    ...details,
  });
}

async function listUsers(req, res) {
  assertAuthSetupReady();
  const shouldRepair = req.auth?.user?.role === USER_ROLES.ADMIN;
  logAdminUserRequest(req, "list", { repair: shouldRepair });
  const users = await listPortalUsers({ repair: shouldRepair });

  res.set("Cache-Control", "private, max-age=60");

  return res.status(200).json({
    success: true,
    users: users.map(toPublicUser),
  });
}

async function confirmAccountHolderPassword(req) {
  const uid = req.auth.user.uid;
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  if (!currentPassword) throw new ApiError(400, "Enter your current password to confirm this employee account change.");
  await assertAttemptsAllowed("account-confirmation", uid);
  const actor = await getUserByUid(uid);
  if (!actor || !verifyPasswordHash(currentPassword, actor.passwordHash)) {
    await recordFailedAttempt("account-confirmation", uid);
    throw new ApiError(403, "Your current password is incorrect. No employee changes were saved.");
  }
  await resetAttempts("account-confirmation", uid);
}

async function createUser(req, res) {
  assertAuthSetupReady();
  const fullName = typeof req.body?.fullName === "string" ? req.body.fullName.trim() : "";
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password.trim() : "";
  const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
  const role = normalizePortalRole(req.body?.role);
  const accountStatus = USER_STATUSES.ACTIVE;

  if (!fullName || !email || !password) {
    throw new ApiError(400, "Full name, email, password, and role are required.");
  }

  await confirmAccountHolderPassword(req);
  assertStrongPassword(password);
  logAdminUserRequest(req, "create", { email, role, accountStatus });

  const user = await createPortalUser({
    fullName,
    email,
    username: req.body?.username,
    password,
    passwordHash: hashPassword(password),
    phone,
    role,
    accountStatus,
  });

  return res.status(201).json({
    success: true,
    user: toPublicUser(user),
  });
}

async function updateUser(req, res) {
  assertAuthSetupReady();
  await require("../utils/textModeration").assertAppropriateText(req.body || {}, { fraudReason: "Reason" });
  if (req.body?.accountStatus || req.body?.status || req.body?.password || req.body?.role || req.body?.fraudStatus) {
    await confirmAccountHolderPassword(req);
  }
  const targetUid = req.params.uid;
  if (req.body && Object.hasOwn(req.body, "role") && typeof req.body.role === "string"
    && ![USER_ROLES.ADMIN, USER_ROLES.STAFF].includes(req.body.role.trim().toLowerCase())) {
    throw new ApiError(400, "Employee roles must be admin or staff.");
  }
  const nextRole = req.body?.role ? normalizePortalRole(req.body.role) : "";
  const nextAccountStatus =
    req.body?.accountStatus || req.body?.status
      ? normalizeAccountStatus(req.body.accountStatus || req.body.status)
      : "";
  const nextPassword =
    typeof req.body?.password === "string" ? req.body.password.trim() : "";
  const nextFraudStatus = req.body?.fraudStatus
    ? normalizeFraudStatus(req.body.fraudStatus)
    : "";

  if (nextPassword) {
    assertStrongPassword(nextPassword);
  }

  logAdminUserRequest(req, "update", {
    targetUid,
    roleChanged: Boolean(nextRole),
    statusChanged: Boolean(nextAccountStatus),
    passwordChanged: Boolean(nextPassword),
    fraudStatusChanged: Boolean(nextFraudStatus),
  });

  await ensureAdminCanMutateTarget(
    req.auth.user,
    targetUid,
    nextRole,
    nextAccountStatus,
    false,
  );

  const user = await updatePortalUser(targetUid, {
    fullName: req.body?.fullName,
    email: req.body?.email,
    username: req.body?.username,
    password: nextPassword || undefined,
    passwordHash: nextPassword ? hashPassword(nextPassword) : undefined,
    phone: req.body?.phone,
    role: nextRole || undefined,
    accountStatus: nextAccountStatus || undefined,
    fraudStatus: nextFraudStatus || undefined,
    fraudReason: typeof req.body?.fraudReason === "string" ? req.body.fraudReason : undefined,
  });

  const isSecurityChange = Boolean(nextPassword || nextRole || nextFraudStatus
    || [USER_STATUSES.INACTIVE, USER_STATUSES.SUSPENDED].includes(nextAccountStatus)
    || [FRAUD_STATUSES.SUSPENDED, FRAUD_STATUSES.BANNED].includes(nextFraudStatus));
  if (isSecurityChange) {
    await revokeTrustedDevicesForUser(targetUid, nextPassword ? "password-change" : "account-security-change");
  }

  return res.status(200).json({
    success: true,
    user: toPublicUser(user),
  });
}

async function removeUser(req, res) {
  assertAuthSetupReady();
  await confirmAccountHolderPassword(req);
  const targetUid = req.params.uid;
  logAdminUserRequest(req, "delete", { targetUid });
  await ensureAdminCanMutateTarget(req.auth.user, targetUid, "", "", true);
  await revokeTrustedDevicesForUser(targetUid, "account-deleted");
  await deletePortalUser(targetUid);

  return res.status(200).json({
    success: true,
    message: "The employee account was deleted successfully.",
  });
}

async function updateMyProfile(req, res) {
  assertAuthSetupReady();
  const fullName = typeof req.body?.fullName === "string" ? req.body.fullName.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const phone = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";

  if (!fullName || !email) {
    throw new ApiError(400, "Full name and email are required.");
  }

  if (!currentPassword) {
    throw new ApiError(400, "Enter your current password before changing profile information.");
  }

  const existingUser = await getUserByUid(req.auth.user.uid);
  if (!existingUser || !verifyPasswordHash(currentPassword, existingUser.passwordHash)) {
    throw new ApiError(401, "The current password is incorrect.");
  }

  const user = await updateOwnUser(req.auth.user.uid, {
    fullName,
    username,
    email,
    phone,
  });

  return res.status(200).json({
    success: true,
    user: toPublicUser(user),
  });
}

module.exports = {
  createUser,
  listUsers,
  removeUser,
  updateMyProfile,
  updateUser,
};
