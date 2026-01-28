const express = require("express");
const dayjs = require("dayjs");

const { createStore, createDoctor, createSlot, createToken } = require("./engine/store");
const { TokenSource } = require("./engine/priorities");
const {
  rebuildDoctorIndex,
  requestToken,
  cancelToken,
  markNoShow,
  checkIn,
  startService,
  complete,
  setSlotEffectiveLimit,
  promoteAll,
  getDoctorSchedule
} = require("./engine/allocator");

const { createDoctorSchema, createSlotsSchema, requestTokenSchema, setEffectiveLimitSchema } = require("./validation");

const app = express();
app.use(express.json({ limit: "1mb" }));

const store = createStore();

function ok(res, data) {
  res.json({ ok: true, ...data });
}
function badRequest(res, code, details) {
  res.status(400).json({ ok: false, code, details });
}
function notFound(res, code, details) {
  res.status(404).json({ ok: false, code, details });
}

app.get("/health", (req, res) => ok(res, { service: "opd-token-allocation-engine", time: new Date().toISOString() }));

app.post("/doctors", (req, res) => {
  const parsed = createDoctorSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, "VALIDATION_ERROR", parsed.error.flatten());
  const doc = createDoctor(parsed.data);
  store.doctors.set(doc.id, doc);
  ok(res, { doctor: doc });
});

app.get("/doctors", (req, res) => {
  ok(res, { doctors: [...store.doctors.values()] });
});

app.post("/doctors/:doctorId/slots", (req, res) => {
  const { doctorId } = req.params;
  if (!store.doctors.has(doctorId)) return notFound(res, "DOCTOR_NOT_FOUND");
  const parsed = createSlotsSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, "VALIDATION_ERROR", parsed.error.flatten());

  const created = [];
  for (const s of parsed.data.slots) {
    // light sanity: end after start
    if (Date.parse(s.endIso) <= Date.parse(s.startIso)) {
      return badRequest(res, "INVALID_SLOT_RANGE", { startIso: s.startIso, endIso: s.endIso });
    }
    const slot = createSlot({ doctorId, ...s });
    store.slots.set(slot.id, slot);
    created.push(slot);
  }
  rebuildDoctorIndex(store, doctorId);
  ok(res, { slots: created });
});

app.get("/doctors/:doctorId/schedule", (req, res) => {
  const { doctorId } = req.params;
  if (!store.doctors.has(doctorId)) return notFound(res, "DOCTOR_NOT_FOUND");
  ok(res, { schedule: getDoctorSchedule(store, doctorId) });
});

app.post("/tokens/request", (req, res) => {
  const parsed = requestTokenSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, "VALIDATION_ERROR", parsed.error.flatten());
  const { doctorId, patientName, source, desiredSlotId, flexible, note } = parsed.data;
  if (!store.doctors.has(doctorId)) return notFound(res, "DOCTOR_NOT_FOUND");
  if (desiredSlotId && !store.slots.has(desiredSlotId)) return notFound(res, "SLOT_NOT_FOUND");
  if (desiredSlotId && store.slots.get(desiredSlotId).doctorId !== doctorId) {
    return badRequest(res, "SLOT_DOCTOR_MISMATCH");
  }

  const token = createToken({
    doctorId,
    patientName,
    source,
    requestedSlotId: desiredSlotId ?? null,
    assignedSlotId: null,
    flexible: Boolean(flexible),
    note: note ?? null
  });
  store.tokens.set(token.id, token);

  const result = requestToken(store, { token, desiredSlotId: desiredSlotId ?? null, flexible: Boolean(flexible) });
  if (!result.ok) return badRequest(res, result.reason || "ALLOCATION_FAILED");
  ok(res, { token: store.tokens.get(token.id), allocation: result });
});

app.post("/tokens/:tokenId/cancel", (req, res) => {
  const { tokenId } = req.params;
  const { reason } = req.body || {};
  const r = cancelToken(store, tokenId, reason ?? null);
  if (!r.ok) return notFound(res, r.reason || "TOKEN_NOT_FOUND");
  ok(res, { result: r });
});

app.post("/tokens/:tokenId/noshow", (req, res) => {
  const { tokenId } = req.params;
  const { note } = req.body || {};
  const r = markNoShow(store, tokenId, note ?? null);
  if (!r.ok) return badRequest(res, r.reason || "NO_SHOW_FAILED");
  ok(res, { result: r });
});

app.post("/tokens/:tokenId/checkin", (req, res) => {
  const { tokenId } = req.params;
  const r = checkIn(store, tokenId);
  if (!r.ok) return badRequest(res, r.reason || "CHECKIN_FAILED");
  ok(res, { result: r });
});

app.post("/tokens/:tokenId/start", (req, res) => {
  const { tokenId } = req.params;
  const r = startService(store, tokenId);
  if (!r.ok) return badRequest(res, r.reason || "START_FAILED");
  ok(res, { result: r });
});

app.post("/tokens/:tokenId/complete", (req, res) => {
  const { tokenId } = req.params;
  const r = complete(store, tokenId);
  if (!r.ok) return badRequest(res, r.reason || "COMPLETE_FAILED");
  ok(res, { result: r });
});

app.post("/doctors/:doctorId/reallocate", (req, res) => {
  const { doctorId } = req.params;
  if (!store.doctors.has(doctorId)) return notFound(res, "DOCTOR_NOT_FOUND");
  const result = promoteAll(store, doctorId);
  ok(res, { promotions: result });
});

// Capacity elasticity: reduce/increase effectiveLimit (<= hardLimit).
// Use-case: doctor delay → temporarily reduce capacity; cancellations/recovery → restore capacity.
app.post("/slots/:slotId/effective-limit", (req, res) => {
  const { slotId } = req.params;
  const slot = store.slots.get(slotId);
  if (!slot) return notFound(res, "SLOT_NOT_FOUND");

  const parsed = setEffectiveLimitSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, "VALIDATION_ERROR", parsed.error.flatten());

  const eff = parsed.data.effectiveLimit;
  if (eff > slot.hardLimit) return badRequest(res, "EFFECTIVE_LIMIT_GT_HARD_LIMIT", { hardLimit: slot.hardLimit });

  const result = setSlotEffectiveLimit(store, slotId, eff);
  if (!result.ok) return badRequest(res, result.reason || "EFFECTIVE_LIMIT_FAILED");
  ok(res, { result });
});

app.post("/bootstrap/day", (req, res) => {
  // Convenience endpoint for quick demo: creates 1 doctor + slots for a day.
  const { doctorName = "Dr. Demo", date = dayjs().format("YYYY-MM-DD"), startHour = 9, endHour = 12, hardLimit = 6 } =
    req.body || {};
  const doc = createDoctor({ name: doctorName });
  store.doctors.set(doc.id, doc);

  const slots = [];
  for (let h = startHour; h < endHour; h++) {
    const startIso = dayjs(`${date}T${String(h).padStart(2, "0")}:00:00.000Z`).toISOString();
    const endIso = dayjs(`${date}T${String(h + 1).padStart(2, "0")}:00:00.000Z`).toISOString();
    const slot = createSlot({ doctorId: doc.id, startIso, endIso, hardLimit });
    store.slots.set(slot.id, slot);
    slots.push(slot);
  }
  rebuildDoctorIndex(store, doc.id);
  ok(res, { doctor: doc, slots });
});

app.post("/simulate/day", (req, res) => {
  // Runs a deterministic-ish simulation in-memory and returns a summary.
  const { seed = 42 } = req.body || {};
  const summary = require("./simulateEngine").runSimulation(store, { seed });
  ok(res, { summary });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`OPD Token Allocation Engine listening on :${PORT}`);
});

server.on("error", (err) => {
  // eslint-disable-next-line no-console
  console.error("Server failed to start:", err);
});

// Keep-alive for environments that aggressively exit short-lived processes.
// (Has no functional impact on normal Node runtimes.)
setInterval(() => {}, 1 << 30);

