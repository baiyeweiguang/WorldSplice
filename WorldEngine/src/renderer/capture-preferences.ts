import {z} from "zod";
import {CHANNELS} from "../capture-channels.ts";

export const capturePreferences=z.strictObject({
  profile:z.enum(["alaya","dlss5-input","all","custom"]),
  custom:z.array(z.enum(CHANNELS)).min(1).max(CHANNELS.length)
    .refine(names=>new Set(names).size===names.length,"重复的通道"),
});
export type CapturePreferences=z.infer<typeof capturePreferences>;
