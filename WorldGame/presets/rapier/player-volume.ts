import type { Vec3 } from "./game-contract.ts";

export const PLAYER_RADIUS = 0.32;
export const PLAYER_HEIGHT = 1.75;
export const EYE_OFFSET = 0.63;

/** First contact on a segment with the upright player capsule, including a start inside it. */
export function playerContact(from: Vec3, to: Vec3, center: Vec3, radius = PLAYER_RADIUS, height = PLAYER_HEIGHT): number | undefined {
  const p: Vec3 = [from[0] - center[0], from[1] - center[1], from[2] - center[2]];
  const d: Vec3 = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const half = height / 2 - radius;
  const capY = Math.max(-half, Math.min(half, p[1]));
  if (p[0] * p[0] + (p[1] - capY) ** 2 + p[2] * p[2] <= radius ** 2) return 0;
  const length = Math.hypot(...d);
  if (!length) return;
  d[0] /= length;
  d[1] /= length;
  d[2] /= length;
  let nearest = Infinity;
  const a = d[0] * d[0] + d[2] * d[2];
  const b = p[0] * d[0] + p[2] * d[2];
  const discriminant = b * b - a * (p[0] * p[0] + p[2] * p[2] - radius ** 2);
  if (a > 1e-12 && discriminant >= 0) {
    const t = (-b - Math.sqrt(discriminant)) / a;
    if (t >= 0 && Math.abs(p[1] + t * d[1]) <= half) nearest = t;
  }
  for (const y of [-half, half]) {
    const delta: Vec3 = [p[0], p[1] - y, p[2]];
    const dot = delta[0] * d[0] + delta[1] * d[1] + delta[2] * d[2];
    const disc = dot * dot - (delta[0] ** 2 + delta[1] ** 2 + delta[2] ** 2) + radius ** 2;
    if (disc < 0) continue;
    const t = -dot - Math.sqrt(disc);
    if (t >= 0) nearest = Math.min(nearest, t);
  }
  return nearest <= length ? nearest : undefined;
}
