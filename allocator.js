const { TokenStatus } = require("./store");
const { priorityScore, TokenSource } = require("./priorities");

function compareTokens(a, b) {
  // Higher priority first; older request first (FIFO within same priority)
  const pa = priorityScore(a.source);
  const pb = priorityScore(b.source);
  if (pa !== pb) return pb - pa;
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (ta !== tb) return ta - tb;
  return a.id.localeCompare(b.id);
}

function isMovable(token) {
  return (
    token.status === TokenStatus.BOOKED ||
    token.status === TokenStatus.WAITLISTED
  );
}

function isActiveForCapacity(token) {
  return (
    token.status === TokenStatus.BOOKED ||
    token.status === TokenStatus.CHECKED_IN ||
    token.status === TokenStatus.IN_SERVICE
  );
}

function slotAssignedTokens(store, slotId) {
  const out = [];
  for (const t of store.tokens.values()) {
    if (t.assignedSlotId === slotId && isActiveForCapacity(t)) out.push(t);
  }
  out.sort(compareTokens);
  return out;
}

function slotWaitlistTokens(store, doctorId, slotId) {
  const out = [];
  for (const t of store.tokens.values()) {
    if (
      t.doctorId === doctorId &&
      t.status === TokenStatus.WAITLISTED &&
      t.requestedSlotId === slotId
    ) {
      out.push(t);
    }
  }
  out.sort(compareTokens);
  return out;
}

function globalWaitlistTokens(store, doctorId) {
  const out = [];
  for (const t of store.tokens.values()) {
    if (
      t.doctorId === doctorId &&
      t.status === TokenStatus.WAITLISTED &&
      t.requestedSlotId == null
    ) {
      out.push(t);
    }
  }
  out.sort(compareTokens);
  return out;
}

function sortedSlotIdsForDoctor(store, doctorId) {
  const idx = store.dayIndexByDoctor.get(doctorId);
  if (!idx) return [];
  return idx.slotIds;
}

function ensureDoctorIndex(store, doctorId) {
  if (!store.dayIndexByDoctor.has(doctorId)) {
    store.dayIndexByDoctor.set(doctorId, { slotIds: [] });
  }
}

function rebuildDoctorIndex(store, doctorId) {
  const slotIds = [];
  for (const s of store.slots.values()) {
    if (s.doctorId === doctorId) slotIds.push(s.id);
  }
  slotIds.sort((a, b) => Date.parse(store.slots.get(a).startIso) - Date.parse(store.slots.get(b).startIso));
  store.dayIndexByDoctor.set(doctorId, { slotIds });
}

function findNextSlots(store, doctorId, afterSlotId) {
  const ids = sortedSlotIdsForDoctor(store, doctorId);
  const i = ids.indexOf(afterSlotId);
  if (i === -1) return [];
  return ids.slice(i + 1);
}

function slotLimit(slot) {
  const hard = slot.hardLimit;
  const eff = typeof slot.effectiveLimit === "number" ? slot.effectiveLimit : hard;
  return Math.max(0, Math.min(hard, eff));
}

function canAcceptInSlot(store, slotId) {
  const slot = store.slots.get(slotId);
  if (!slot) return { ok: false, reason: "SLOT_NOT_FOUND" };
  const assigned = slotAssignedTokens(store, slotId);
  if (assigned.length < slotLimit(slot)) return { ok: true };
  return { ok: false, reason: "SLOT_FULL" };
}

function assignTokenToSlot(store, token, slotId) {
  token.assignedSlotId = slotId;
  token.status = TokenStatus.BOOKED;
  token.updatedAt = new Date().toISOString();
}

function waitlistToken(store, token, requestedSlotId) {
  token.assignedSlotId = null;
  token.requestedSlotId = requestedSlotId ?? null;
  token.status = TokenStatus.WAITLISTED;
  token.updatedAt = new Date().toISOString();
}

function bumpCandidateInSlot(store, slotId, incomingToken) {
  // Find lowest-priority movable token in the slot to bump.
  const assigned = slotAssignedTokens(store, slotId);
  const movable = assigned.filter((t) => isMovable(t) && t.status === TokenStatus.BOOKED);
  if (movable.length === 0) return null;
  // assigned is already sorted high->low. Lowest is last.
  const lowest = movable[movable.length - 1];
  const cmp = compareTokens(incomingToken, lowest);
  // compareTokens is "sort order": negative means incoming should be ahead (higher priority / earlier).
  if (cmp >= 0) return null; // not strictly higher → no bump (also preserves FIFO for equals)
  return lowest;
}

function tryPlaceInSlotWithBump(store, token, slotId) {
  const slot = store.slots.get(slotId);
  if (!slot) return { ok: false, reason: "SLOT_NOT_FOUND" };

  const accept = canAcceptInSlot(store, slotId);
  if (accept.ok) {
    assignTokenToSlot(store, token, slotId);
    return { ok: true, action: "ASSIGNED" };
  }

  // Slot full: try bumping if token has higher priority
  const bump = bumpCandidateInSlot(store, slotId, token);
  if (!bump) return { ok: false, reason: "SLOT_FULL_NO_BUMP" };

  // Temporarily remove bump
  const fromSlotId = bump.assignedSlotId;
  waitlistToken(store, bump, fromSlotId); // keep requestedSlotId as original slot (wants this slot)

  // Assign incoming
  assignTokenToSlot(store, token, slotId);

  // Try to relocate bumped token forward (best-effort)
  const relocated = relocateWaitlistedTokenForward(store, bump.id, fromSlotId);
  return { ok: true, action: "BUMPED", bumpedTokenId: bump.id, relocated };
}

function relocateWaitlistedTokenForward(store, tokenId, fromSlotId) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  const doctorId = token.doctorId;
  const nextSlots = findNextSlots(store, doctorId, fromSlotId);

  for (const sid of nextSlots) {
    const accept = canAcceptInSlot(store, sid);
    if (accept.ok) {
      assignTokenToSlot(store, token, sid);
      token.requestedSlotId = null;
      token.updatedAt = new Date().toISOString();
      return { ok: true, movedToSlotId: sid, mode: "DIRECT_CAPACITY" };
    }

    // If full, try bumping someone lower than this token (chain bump)
    const bump = bumpCandidateInSlot(store, sid, token);
    if (!bump) continue;

    const bumpFrom = bump.assignedSlotId;
    waitlistToken(store, bump, bumpFrom);
    assignTokenToSlot(store, token, sid);
    token.requestedSlotId = null;
    token.updatedAt = new Date().toISOString();
    // Continue relocating the newly bumped token (tail recursion, but iterative)
    return {
      ok: true,
      movedToSlotId: sid,
      mode: "CHAIN_BUMP",
      bumpedTokenId: bump.id
    };
  }

  // Could not relocate -> stays waitlisted (requestedSlotId set by caller)
  return { ok: false, reason: "NO_FUTURE_SLOT_CAPACITY" };
}

function promoteFromWaitlists(store, doctorId, slotId) {
  const slot = store.slots.get(slotId);
  if (!slot) return { promoted: [] };

  const promoted = [];
  while (true) {
    const assigned = slotAssignedTokens(store, slotId);
    if (assigned.length >= slotLimit(slot)) break;

    const slotWL = slotWaitlistTokens(store, doctorId, slotId);
    const globalWL = globalWaitlistTokens(store, doctorId);
    const candidate = [...slotWL, ...globalWL].sort(compareTokens)[0];
    if (!candidate) break;

    assignTokenToSlot(store, candidate, slotId);
    candidate.requestedSlotId = null;
    candidate.updatedAt = new Date().toISOString();
    promoted.push(candidate.id);
  }
  return { promoted };
}

function enforceEffectiveLimit(store, slotId) {
  const slot = store.slots.get(slotId);
  if (!slot) return { ok: false, reason: "SLOT_NOT_FOUND" };

  const limit = slotLimit(slot);
  const movedOut = [];

  while (true) {
    const assigned = slotAssignedTokens(store, slotId);
    if (assigned.length <= limit) break;

    // Move out the lowest-priority BOOKED token (can't move checked-in/in-service).
    const booked = assigned.filter((t) => t.status === TokenStatus.BOOKED);
    if (booked.length === 0) break; // cannot shrink further without manual intervention

    const lowest = booked[booked.length - 1];
    waitlistToken(store, lowest, slotId);
    const relocated = relocateWaitlistedTokenForward(store, lowest.id, slotId);
    movedOut.push({ tokenId: lowest.id, relocated });
  }

  return { ok: true, movedOut };
}

function setSlotEffectiveLimit(store, slotId, effectiveLimit) {
  const slot = store.slots.get(slotId);
  if (!slot) return { ok: false, reason: "SLOT_NOT_FOUND" };
  slot.effectiveLimit = effectiveLimit;

  // If we lowered capacity, we must move people out to respect it.
  const enforced = enforceEffectiveLimit(store, slotId);

  // If we raised capacity, fill from waitlists.
  const promoted = promoteFromWaitlists(store, slot.doctorId, slotId);
  return { ok: true, slotId, effectiveLimit: slot.effectiveLimit, enforced, promoted };
}

function promoteAll(store, doctorId) {
  const slotIds = sortedSlotIdsForDoctor(store, doctorId);
  const result = [];
  for (const sid of slotIds) {
    const { promoted } = promoteFromWaitlists(store, doctorId, sid);
    if (promoted.length) result.push({ slotId: sid, promoted });
  }
  return result;
}

function requestToken(store, input) {
  const {
    token,
    desiredSlotId = null,
    flexible = false
  } = input;

  const doctorId = token.doctorId;
  const slotIds = sortedSlotIdsForDoctor(store, doctorId);
  if (slotIds.length === 0) return { ok: false, reason: "NO_SLOTS_FOR_DOCTOR" };

  if (desiredSlotId) {
    const placement = tryPlaceInSlotWithBump(store, token, desiredSlotId);
    if (placement.ok) return { ok: true, ...placement };

    if (!flexible) {
      waitlistToken(store, token, desiredSlotId);
      return { ok: true, action: "WAITLISTED", waitlistSlotId: desiredSlotId };
    }

    // Flexible: try later slots
    const desiredIdx = slotIds.indexOf(desiredSlotId);
    const scan = desiredIdx === -1 ? slotIds : slotIds.slice(desiredIdx + 1);
    for (const sid of scan) {
      const p = tryPlaceInSlotWithBump(store, token, sid);
      if (p.ok) return { ok: true, ...p };
    }
    waitlistToken(store, token, null);
    return { ok: true, action: "WAITLISTED_GLOBAL" };
  }

  // No desired slot: earliest available (or waitlist global)
  for (const sid of slotIds) {
    const p = tryPlaceInSlotWithBump(store, token, sid);
    if (p.ok) return { ok: true, ...p };
  }
  waitlistToken(store, token, null);
  return { ok: true, action: "WAITLISTED_GLOBAL" };
}

function cancelToken(store, tokenId, reason = null) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  if (
    token.status === TokenStatus.CANCELLED ||
    token.status === TokenStatus.COMPLETED
  ) {
    return { ok: false, reason: "TOKEN_NOT_CANCELLABLE" };
  }
  const slotId = token.assignedSlotId;
  token.status = TokenStatus.CANCELLED;
  token.note = reason ?? token.note;
  token.updatedAt = new Date().toISOString();
  token.assignedSlotId = null;
  token.requestedSlotId = null;

  if (slotId) {
    const promotions = promoteFromWaitlists(store, token.doctorId, slotId);
    return { ok: true, freedSlotId: slotId, ...promotions };
  }
  return { ok: true };
}

function markNoShow(store, tokenId, note = null) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  if (!token.assignedSlotId) return { ok: false, reason: "TOKEN_NOT_ASSIGNED" };
  if (token.status === TokenStatus.COMPLETED) return { ok: false, reason: "TOKEN_ALREADY_COMPLETED" };
  const slotId = token.assignedSlotId;
  token.status = TokenStatus.NO_SHOW;
  token.note = note ?? token.note;
  token.updatedAt = new Date().toISOString();
  token.assignedSlotId = null;
  token.requestedSlotId = null;
  const promotions = promoteFromWaitlists(store, token.doctorId, slotId);
  return { ok: true, freedSlotId: slotId, ...promotions };
}

function checkIn(store, tokenId) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  if (!token.assignedSlotId) return { ok: false, reason: "TOKEN_NOT_ASSIGNED" };
  if (token.status !== TokenStatus.BOOKED) return { ok: false, reason: "TOKEN_NOT_CHECKIN_ELIGIBLE" };
  token.status = TokenStatus.CHECKED_IN;
  token.updatedAt = new Date().toISOString();
  return { ok: true };
}

function startService(store, tokenId) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  if (token.status !== TokenStatus.CHECKED_IN) return { ok: false, reason: "TOKEN_NOT_READY" };
  token.status = TokenStatus.IN_SERVICE;
  token.updatedAt = new Date().toISOString();
  return { ok: true };
}

function complete(store, tokenId) {
  const token = store.tokens.get(tokenId);
  if (!token) return { ok: false, reason: "TOKEN_NOT_FOUND" };
  if (token.status !== TokenStatus.IN_SERVICE && token.status !== TokenStatus.CHECKED_IN) {
    return { ok: false, reason: "TOKEN_NOT_COMPLETABLE" };
  }
  const slotId = token.assignedSlotId;
  token.status = TokenStatus.COMPLETED;
  token.updatedAt = new Date().toISOString();
  token.assignedSlotId = null;
  token.requestedSlotId = null;
  if (slotId) {
    const promotions = promoteFromWaitlists(store, token.doctorId, slotId);
    return { ok: true, freedSlotId: slotId, ...promotions };
  }
  return { ok: true };
}

function describeTokenForApi(store, token) {
  return {
    id: token.id,
    doctorId: token.doctorId,
    patientName: token.patientName,
    source: token.source,
    status: token.status,
    requestedSlotId: token.requestedSlotId,
    assignedSlotId: token.assignedSlotId,
    createdAt: token.createdAt,
    updatedAt: token.updatedAt,
    note: token.note
  };
}

function getDoctorSchedule(store, doctorId) {
  const slots = sortedSlotIdsForDoctor(store, doctorId).map((sid) => {
    const slot = store.slots.get(sid);
    const assigned = slotAssignedTokens(store, sid).map((t) => describeTokenForApi(store, t));
    const waitlisted = slotWaitlistTokens(store, doctorId, sid).map((t) => describeTokenForApi(store, t));
    return {
      ...slot,
      limitInUse: slotLimit(slot),
      assignedCount: assigned.length,
      waitlistCount: waitlisted.length,
      assigned,
      waitlisted
    };
  });

  const globalWL = globalWaitlistTokens(store, doctorId).map((t) => describeTokenForApi(store, t));
  return { doctorId, slots, globalWaitlist: globalWL };
}

function validateEmergencySource(source) {
  // convenience: accept "EMERGENCY" only via API; otherwise treat as normal
  return source === TokenSource.EMERGENCY;
}

module.exports = {
  compareTokens,
  rebuildDoctorIndex,
  requestToken,
  cancelToken,
  markNoShow,
  checkIn,
  startService,
  complete,
  setSlotEffectiveLimit,
  promoteAll,
  getDoctorSchedule,
  validateEmergencySource
};

