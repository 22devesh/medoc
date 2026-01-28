const { z } = require("zod");
const { TokenSource } = require("./engine/priorities");

const createDoctorSchema = z.object({
  name: z.string().min(1)
});

const createSlotsSchema = z.object({
  slots: z
    .array(
      z.object({
        startIso: z.string().min(1),
        endIso: z.string().min(1),
        hardLimit: z.number().int().positive().max(500)
      })
    )
    .min(1)
});

const requestTokenSchema = z.object({
  doctorId: z.string().min(1),
  patientName: z.string().min(1),
  source: z.enum([
    TokenSource.ONLINE,
    TokenSource.WALK_IN,
    TokenSource.PAID_PRIORITY,
    TokenSource.FOLLOW_UP,
    TokenSource.EMERGENCY
  ]),
  desiredSlotId: z.string().min(1).optional(),
  flexible: z.boolean().optional(),
  note: z.string().optional()
});

const setEffectiveLimitSchema = z.object({
  effectiveLimit: z.number().int().min(0).max(500)
});

module.exports = {
  createDoctorSchema,
  createSlotsSchema,
  requestTokenSchema,
  setEffectiveLimitSchema
};

