import { z } from "zod";

export const gameId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const vec3 = z.tuple([z.number(), z.number(), z.number()]);
export type Vec3 = z.infer<typeof vec3>;
export const tags = z.array(gameId).max(16);
export const playerBinding = z.object({ behavior: gameId, tags: tags.optional() });
const stateKey = z.string().min(1).max(128);
export const behaviorOptions = {
  initialState: z.record(z.string(), z.json()).optional(),
  sense: z.object({ tag: gameId, radius: z.number().positive().max(512) }).optional(),
  bar: z.object({
    anchor: z.enum(["screen", "entity"]), label: z.string().min(1).max(80),
    value: stateKey, maximum: stateKey, offsetY: z.number().optional(), visibleWhen: stateKey.optional(),
  }).optional(),
};
export const hitEvent = z.object({
  type: z.literal("hit"), id: z.int().positive(), source: gameId, target: gameId,
  point: vec3, tick: z.int().nonnegative(),
});
export const actionEvent = z.object({ type: z.literal("action"), action: z.string().min(1).max(80),
  phase: z.enum(["pressed", "released"]), tick: z.int().nonnegative() });
export const gameEvent = z.discriminatedUnion("type", [hitEvent, actionEvent]);
export type GameEvent = z.infer<typeof gameEvent>;
export const roundState = z.strictObject({
  phase: z.enum(["playing", "won", "lost"]),
  result: z.enum(["victory", "defeat"]).nullable(),
});
export type RoundState = z.infer<typeof roundState>;
export const actorPose = z.object({ position: vec3, forward: vec3,
  capsule:z.object({radius:z.number().positive(),height:z.number().positive()}).refine(c=>c.height>=2*c.radius).optional(),
  launchOffset:vec3.optional() });
export const projectile = z.object({ id: z.int().positive(), source: gameId, position: vec3, velocity: vec3,
  expires: z.int().nonnegative() });
export const playState = z.object({
  sequence: z.int().nonnegative(), projectiles: z.array(projectile).max(128),
  player: actorPose.optional(), hits: z.array(hitEvent).max(128),
  round: roundState.optional(),
}).refine(({ sequence, projectiles, hits }) => {
  const ids = [...projectiles, ...hits].map(record => record.id);
  return ids.every(id => id <= sequence) && new Set(ids).size === ids.length;
}, "Expected unique projectile IDs within the simulation sequence");
export type Projectile = z.infer<typeof projectile>;
export type Pose = z.infer<typeof actorPose>;
export type Contact = { id: string; position: Vec3; visible: boolean };
