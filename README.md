# OPD Token Allocation Engine (Node/Express)

Assignment implementation: an API-based token allocation engine for OPD that enforces **per-slot hard limits**, supports **dynamic reallocation** (promotions after cancellations/no-shows/completions), and **prioritizes token sources** with **emergency insertions** (implemented via bump + relocation).

## Running

### Windows (PowerShell)

Install dependencies:

```powershell
cd d:\medoc
npm install
```

Start the API server (keep this terminal running):

```powershell
npm run dev
```

Health check (run in a second terminal):

```powershell
Invoke-RestMethod http://localhost:3000/health
```

Run one-day simulation via API (server must be running):

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3000/simulate/day -ContentType "application/json" -Body '{"seed":42}'
```

### Any OS

```bash
npm install
npm run dev
```

- Service runs on `http://localhost:3000`
- Health: `GET /health`

Run standalone simulation (no HTTP):

```bash
npm run simulate
```

## Core model (in-memory)

- **Doctor**: `{ id, name }`
- **Slot**: `{ id, doctorId, startIso, endIso, hardLimit, effectiveLimit }`
- **Token**: `{ id, doctorId, patientName, source, status, requestedSlotId, assignedSlotId }`

Token statuses:
- `BOOKED`, `WAITLISTED`, `CHECKED_IN`, `IN_SERVICE`, `COMPLETED`, `CANCELLED`, `NO_SHOW`

## Prioritization logic

Priority is a strict ordering by token source (higher is served earlier / harder to bump):

1. `EMERGENCY` (100)
2. `PAID_PRIORITY` (80)
3. `FOLLOW_UP` (60)
4. `ONLINE` (40)
5. `WALK_IN` (20)

Tie-breakers:
- Earlier `createdAt` first (FIFO within same priority)
- Then `id` (stable ordering)

## Allocation algorithm (high level)

Key constraints and behaviors:
- **Hard limit**: each slot has `hardLimit` and the engine never exceeds it.
- **Dynamic reallocation**:
  - Cancellations/no-shows/completions free capacity → engine auto-promotes from waitlists.
  - A manual “reallocate/promote all” endpoint is also provided.
- **Elastic capacity (delay handling)**:
  - Each slot also has an `effectiveLimit` (\(\le\) `hardLimit`) that can be reduced temporarily (e.g., doctor running late).
  - If `effectiveLimit` drops below current assignments, the engine moves out the lowest-priority `BOOKED` tokens to later slots / waitlists.
- **Emergency insertions / paid priority**:
  - If a slot is full, a higher-priority incoming token can **bump** the lowest-priority *movable* token in that slot.
  - The bumped token is **relocated forward** to the next feasible slot, potentially causing a short **chain bump** (still respecting hard limits).
  - If no future slot can accept it, the bumped token ends on a **waitlist**.

Movability rule:
- Tokens are only bumped/relocated while they are `BOOKED` (not `CHECKED_IN`/`IN_SERVICE`).

Promotion rule:
- When capacity opens in a slot, promote **highest-priority** token from:
  1. That slot’s waitlist (requested that slot), then
  2. Doctor’s global waitlist (no specific requested slot)

## API design

### Doctors

Create doctor:

`POST /doctors`

Body:
```json
{ "name": "Dr. A" }
```

List doctors:

`GET /doctors`

### Slots

Create slots for a doctor (bulk):

`POST /doctors/:doctorId/slots`

Body:
```json
{
  "slots": [
    { "startIso": "2026-01-28T09:00:00.000Z", "endIso": "2026-01-28T10:00:00.000Z", "hardLimit": 6 },
    { "startIso": "2026-01-28T10:00:00.000Z", "endIso": "2026-01-28T11:00:00.000Z", "hardLimit": 6 }
  ]
}
```

Get schedule (slots + assigned + waitlists):

`GET /doctors/:doctorId/schedule`

Set a slot’s `effectiveLimit` (must be \(\le\) `hardLimit`):

`POST /slots/:slotId/effective-limit`

Body:
```json
{ "effectiveLimit": 3 }
```

### Tokens

Request/allocate token:

`POST /tokens/request`

Body:
```json
{
  "doctorId": "…",
  "patientName": "Ravi Kumar",
  "source": "ONLINE",
  "desiredSlotId": "…",
  "flexible": true,
  "note": "optional"
}
```

Notes:
- If `desiredSlotId` is full:
  - `flexible=false` → token is waitlisted for that slot
  - `flexible=true` → engine scans later slots; otherwise global waitlist
- If `source` is `EMERGENCY` or `PAID_PRIORITY`, it may **bump** lower-priority bookings.

Cancel token:

`POST /tokens/:tokenId/cancel`

Body:
```json
{ "reason": "Patient cancelled" }
```

Mark no-show (frees capacity + promotes):

`POST /tokens/:tokenId/noshow`

Check-in:

`POST /tokens/:tokenId/checkin`

Start service:

`POST /tokens/:tokenId/start`

Complete (frees capacity + promotes):

`POST /tokens/:tokenId/complete`

### Reallocation

Promote waitlisted tokens into free capacity for one doctor:

`POST /doctors/:doctorId/reallocate`

### Simulation

Run a one-day simulation with **3 doctors**:

`POST /simulate/day`

Body:
```json
{ "seed": 42 }
```

Returns:
- aggregated counts (booked/waitlisted/cancelled/no-show…)
- schedules for all 3 doctors
- sample of events

## Edge cases handled

- **Slot hard limit** is always enforced (even on emergency insertion) by bumping/relocating instead of overbooking.
- **Bump safety**: checked-in / in-service tokens are not moved (prevents “patient already present” surprises).
- **FIFO fairness within same priority**: equal priority does not bump equal priority.
- **Cancellations/no-shows/completions**: immediately trigger promotions from waitlists.
- **No capacity anywhere**: token stays waitlisted (slot-specific or global).
- **Slot/doctor mismatch**: prevented at API layer.

## Failure handling (practical)

- API validates inputs (Zod) → returns `400` with `VALIDATION_ERROR`.
- Missing doctor/slot → `404` with `DOCTOR_NOT_FOUND` / `SLOT_NOT_FOUND`.
- Invalid state transitions (e.g., check-in when waitlisted) → `400` with a clear code.

## Trade-offs (assignment scope)

- In-memory store only (no DB, no locking). Good for algorithm demonstration + simulation.
- Delay/throughput changes are modeled as **temporary slot capacity changes** (`effectiveLimit`), not as minute-by-minute ETA prediction.

