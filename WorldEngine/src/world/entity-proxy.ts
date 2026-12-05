import { z } from "zod";

const finiteFloat = z.number().refine(value => Number.isFinite(Math.fround(value)), "Expected finite float32");
const positiveFloat = finiteFloat.refine(value => Math.fround(value) > 0, "Expected positive float32");

export const semanticClassSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const entityBoxSchema = z.strictObject({
  center: z.tuple([finiteFloat, finiteFloat, finiteFloat]),
  halfSize: z.tuple([positiveFloat, positiveFloat, positiveFloat]),
});
export const entityProxySchema = z.strictObject({
  semanticClass: semanticClassSchema,
  bbox: entityBoxSchema.optional(),
});
