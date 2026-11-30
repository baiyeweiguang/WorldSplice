import { z } from "zod";
import { gameId, vec3 } from "./world/game-contract.ts";

export const frameProjection = z.object({
  view: z.array(z.number()).length(16),
  projection: z.array(z.number()).length(16),
  viewport: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]),
  coordinates: z.literal("three-rh-y-up"),
});

// A world may expose poses and its own JSON observations. No gameplay fields are required.
export const frameState = z.object({
  bodies: z.array(z.object({id:gameId,position:vec3,rotation:z.tuple([z.number(),z.number(),z.number(),z.number()]),
    velocity:vec3.optional(),angularVelocity:vec3.optional()})).optional(),
  player:z.object({position:vec3,forward:vec3}).optional(),
  game:z.record(z.string(),z.json()).optional(),
}).catchall(z.json());
