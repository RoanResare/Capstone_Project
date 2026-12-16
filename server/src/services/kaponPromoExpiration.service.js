const { db } = require("../config/postgresDatabase");

async function deactivateExpiredKaponPromo(now = Date.now()) {
  const promoRef = db.collection("lowCostKaponPromo").doc("low-cost-kapon");
  const detailsRef = db.collection("promotionDetails").doc("low-cost-kapon");
  return db.runTransaction(async (transaction) => {
    const promoSnapshot = await transaction.get(promoRef);
    const promo = promoSnapshot.data() || {};
    const endsAt = Date.parse(promo.endsAt || "");
    if (promo.isActive !== true || !Number.isFinite(endsAt) || endsAt > now) return false;

    const detailsSnapshot = await transaction.get(detailsRef);
    const revision = (Number(promo.revision) || 0) + 1;
    const expiredAt = new Date(now).toISOString();
    const noticeId = `low-cost-kapon-expired-${revision}`;
    const noticeRef = db.collection("notifications").doc(noticeId);
    const existingNotice = await transaction.get(noticeRef);
    transaction.set(promoRef, { ...promo, isActive: false, revision });
    transaction.set(detailsRef, {
      ...(detailsSnapshot.data() || promo), isActive: false, revision,
      updatedAt: expiredAt, deactivatedAt: expiredAt,
      deactivatedBy: { uid: "", name: "System", role: "system" },
      deactivationReason: "expired",
    }, { merge: true });
    if (!existingNotice.exists) transaction.set(noticeRef, {
      id: noticeId, title: "Low-Cost Kapon promotion expired",
      message: "The scheduled Low-Cost Kapon promotion has expired and is no longer available for new bookings.",
      targetRoles: ["admin", "staff"], targetType: "promotion", targetId: "low-cost-kapon",
      actorId: "", actorName: "System", actorRole: "system", actionLabel: "Promotion expired",
      level: "info", readBy: [], createdAt: expiredAt,
    });
    return true;
  });
}

function startKaponPromoExpiration(intervalMs = 60_000) {
  const run = () => deactivateExpiredKaponPromo().catch((error) => {
    console.error("Unable to deactivate expired Low-Cost Kapon promotion.", error);
  });
  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { deactivateExpiredKaponPromo, startKaponPromoExpiration };
