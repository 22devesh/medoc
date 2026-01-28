const dayjs = require("dayjs");
const { createDoctor, createSlot, createToken, TokenStatus } = require("./engine/store");
const { TokenSource } = require("./engine/priorities");
const { rebuildDoctorIndex, requestToken, cancelToken, markNoShow, promoteAll, getDoctorSchedule } = require("./engine/allocator");

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function isoHour(date, hour) {
  // Use UTC for deterministic demo
  return dayjs(`${date}T${String(hour).padStart(2, "0")}:00:00.000Z`).toISOString();
}

function createDoctorWithSlots(store, { name, date, startHour, endHour, hardLimit }) {
  const doc = createDoctor({ name });
  store.doctors.set(doc.id, doc);

  const slots = [];
  for (let h = startHour; h < endHour; h++) {
    const slot = createSlot({
      doctorId: doc.id,
      startIso: isoHour(date, h),
      endIso: isoHour(date, h + 1),
      hardLimit
    });
    store.slots.set(slot.id, slot);
    slots.push(slot);
  }
  rebuildDoctorIndex(store, doc.id);
  return { doctor: doc, slots };
}

function runSimulation(store, { seed = 42 } = {}) {
  // NOTE: This mutates the passed store (in-memory). For a real service we'd isolate per simulation run.
  const rng = mulberry32(seed);
  const date = "2026-01-28";

  // 3 doctors, different capacities
  const d1 = createDoctorWithSlots(store, { name: "Dr. A (General)", date, startHour: 9, endHour: 13, hardLimit: 6 });
  const d2 = createDoctorWithSlots(store, { name: "Dr. B (Ortho)", date, startHour: 10, endHour: 14, hardLimit: 5 });
  const d3 = createDoctorWithSlots(store, { name: "Dr. C (Peds)", date, startHour: 9, endHour: 12, hardLimit: 4 });
  const doctors = [d1, d2, d3];

  const sources = [TokenSource.ONLINE, TokenSource.WALK_IN, TokenSource.FOLLOW_UP, TokenSource.PAID_PRIORITY];

  const createdTokenIds = [];
  const events = [];

  function createAndAllocate({ doctorId, patientName, source, desiredSlotId = null, flexible = false, note = null }) {
    const token = createToken({
      doctorId,
      patientName,
      source,
      requestedSlotId: desiredSlotId,
      assignedSlotId: null,
      flexible,
      note
    });
    store.tokens.set(token.id, token);
    const result = requestToken(store, { token, desiredSlotId, flexible });
    createdTokenIds.push(token.id);
    events.push({ type: "REQUEST", tokenId: token.id, doctorId, source, desiredSlotId, flexible, result });
    return token.id;
  }

  // Morning: online pre-booking burst
  for (let i = 0; i < 28; i++) {
    const doc = pick(rng, doctors);
    const desiredSlotId = rng() < 0.7 ? pick(rng, doc.slots).id : null;
    const source = rng() < 0.65 ? TokenSource.ONLINE : pick(rng, sources);
    createAndAllocate({
      doctorId: doc.doctor.id,
      patientName: `Patient_${i + 1}`,
      source,
      desiredSlotId,
      flexible: rng() < 0.35
    });
  }

  // Walk-ins throughout: some flexible, some want current slot
  for (let i = 0; i < 18; i++) {
    const doc = pick(rng, doctors);
    const desiredSlotId = rng() < 0.5 ? pick(rng, doc.slots).id : null;
    createAndAllocate({
      doctorId: doc.doctor.id,
      patientName: `WalkIn_${i + 1}`,
      source: TokenSource.WALK_IN,
      desiredSlotId,
      flexible: true
    });
  }

  // Priority paid patients: should bump lower-priority bookings when slots are full
  for (let i = 0; i < 6; i++) {
    const doc = pick(rng, doctors);
    const desiredSlotId = pick(rng, doc.slots).id;
    createAndAllocate({
      doctorId: doc.doctor.id,
      patientName: `VIP_${i + 1}`,
      source: TokenSource.PAID_PRIORITY,
      desiredSlotId,
      flexible: true
    });
  }

  // Emergency insertions: force bumping/relocation but still respect hard limit
  for (let i = 0; i < 3; i++) {
    const doc = pick(rng, doctors);
    const desiredSlotId = pick(rng, doc.slots).id;
    createAndAllocate({
      doctorId: doc.doctor.id,
      patientName: `ER_${i + 1}`,
      source: TokenSource.EMERGENCY,
      desiredSlotId,
      flexible: true,
      note: "Emergency insertion"
    });
  }

  // Cancellations + no-shows: free capacity -> promote from waitlists
  const cancellable = createdTokenIds.filter((id) => {
    const t = store.tokens.get(id);
    return t && (t.status === TokenStatus.BOOKED || t.status === TokenStatus.WAITLISTED);
  });
  for (let i = 0; i < 6 && cancellable.length; i++) {
    const id = pick(rng, cancellable);
    const t = store.tokens.get(id);
    if (!t) continue;
    const r = cancelToken(store, id, "Patient cancelled");
    events.push({ type: "CANCEL", tokenId: id, result: r });
  }

  const noshowPool = createdTokenIds.filter((id) => {
    const t = store.tokens.get(id);
    return t && t.status === TokenStatus.BOOKED && t.assignedSlotId;
  });
  for (let i = 0; i < 5 && noshowPool.length; i++) {
    const id = pick(rng, noshowPool);
    const r = markNoShow(store, id, "No-show");
    events.push({ type: "NO_SHOW", tokenId: id, result: r });
  }

  // Final reallocation pass
  const promotions = [];
  for (const d of doctors) promotions.push({ doctorId: d.doctor.id, promotions: promoteAll(store, d.doctor.id) });

  const schedules = doctors.map((d) => ({
    doctor: d.doctor,
    schedule: getDoctorSchedule(store, d.doctor.id)
  }));

  // Summaries
  const counts = {
    totalTokens: store.tokens.size,
    bookedOrActive: 0,
    waitlisted: 0,
    cancelled: 0,
    noShow: 0,
    completed: 0
  };
  for (const t of store.tokens.values()) {
    if (t.status === TokenStatus.WAITLISTED) counts.waitlisted++;
    else if (t.status === TokenStatus.CANCELLED) counts.cancelled++;
    else if (t.status === TokenStatus.NO_SHOW) counts.noShow++;
    else if (t.status === TokenStatus.COMPLETED) counts.completed++;
    else counts.bookedOrActive++;
  }

  return { seed, date, doctors: doctors.map((d) => d.doctor), counts, promotions, schedules, events: events.slice(0, 60) };
}

module.exports = { runSimulation };

