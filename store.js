const { v4: uuidv4 } = require("uuid");

/**
 * In-memory data store for the assignment.
 * Trade-off: simple + fast for simulation; not durable; no cross-process sync.
 */
function createStore() {
  return {
    doctors: new Map(), // doctorId -> doctor
    slots: new Map(), // slotId -> slot
    tokens: new Map(), // tokenId -> token
    dayIndexByDoctor: new Map() // doctorId -> { slotIds: [slotId,...] sorted by start }
  };
}

function nowIso() {
  return new Date().toISOString();
}

function createDoctor({ name }) {
  return {
    id: uuidv4(),
    name,
    createdAt: nowIso()
  };
}

function createSlot({ doctorId, startIso, endIso, hardLimit }) {
  return {
    id: uuidv4(),
    doctorId,
    startIso,
    endIso,
    hardLimit,
    createdAt: nowIso()
  };
}

const TokenStatus = Object.freeze({
  BOOKED: "BOOKED", // assigned to a slot
  WAITLISTED: "WAITLISTED", // not currently assigned to a slot
  CHECKED_IN: "CHECKED_IN",
  IN_SERVICE: "IN_SERVICE",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
  NO_SHOW: "NO_SHOW"
});

function createToken({
  doctorId,
  patientName,
  source,
  requestedSlotId = null,
  assignedSlotId = null,
  flexible = false,
  note = null
}) {
  return {
    id: uuidv4(),
    doctorId,
    patientName,
    source,
    requestedSlotId,
    assignedSlotId,
    flexible,
    note,
    status: assignedSlotId ? TokenStatus.BOOKED : TokenStatus.WAITLISTED,
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
}

module.exports = {
  createStore,
  createDoctor,
  createSlot,
  createToken,
  TokenStatus
};

