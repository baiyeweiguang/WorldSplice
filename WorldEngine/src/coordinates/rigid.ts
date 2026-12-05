/** Column-major, column vectors. aToB maps coordinates expressed in A into B.
 * Frames are right-handed and use the same units. Validate external matrices once.
 */
export type Vec3 = readonly [number, number, number];
export type Transform = readonly number[];

export function assertRigid(m: Transform): void {
  const fail = () => {
    throw Error("Expected a finite right-handed rigid transform");
  };
  if (m.length !== 16) fail();
  for (const x of m) if (!Number.isFinite(x)) fail();
  if ([3, 7, 11].some((i) => Math.abs(m[i]) > 1e-8) || Math.abs(m[15] - 1) > 1e-8) fail();
  for (const i of [0, 4, 8]) {
    for (const j of [0, 4, 8]) {
      const dot = m[i] * m[j] + m[i + 1] * m[j + 1] + m[i + 2] * m[j + 2];
      if (Math.abs(dot - Number(i === j)) > 1e-4) fail();
    }
  }
  if (dot(column(m, 0), cross(column(m, 4), column(m, 8))) <= 0) fail();
}

function column(m: Transform, i: number): Vec3 {
  return [m[i], m[i + 1], m[i + 2]];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: Vec3, b: Vec3) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function rigidFromRows(rows: readonly (readonly number[])[]): number[] {
  if (rows.length !== 4 || rows.some((row) => row.length !== 4))
    throw Error("Expected four rows of four elements");
  const m = Array.from({ length: 16 }, (_, i) => rows[i % 4][Math.floor(i / 4)]);
  assertRigid(m);
  return m;
}

export function transformDirection(m: Transform, [x, y, z]: Vec3): Vec3 {
  return [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z];
}

export function transformPoint(m: Transform, p: Vec3): Vec3 {
  const [x, y, z] = transformDirection(m, p);
  return [x + m[12], y + m[13], z + m[14]];
}

/** Matrix product bToC * aToB. */
export function composeRigid(bToC: Transform, aToB: Transform): number[] {
  assertRigid(bToC);
  assertRigid(aToB);
  return [
    ...transformDirection(bToC, column(aToB, 0)),
    0,
    ...transformDirection(bToC, column(aToB, 4)),
    0,
    ...transformDirection(bToC, column(aToB, 8)),
    0,
    ...transformPoint(bToC, column(aToB, 12)),
    1,
  ];
}

export function invertRigid(m: Transform): number[] {
  assertRigid(m);
  // Invert the measured basis exactly to preserve round trips with rounded rotations.
  const a = column(m, 0),
    b = column(m, 4),
    c = column(m, 8),
    t = column(m, 12);
  const u = cross(b, c),
    v = cross(c, a),
    w = cross(a, b),
    d = dot(a, u);
  return [
    u[0] / d,
    v[0] / d,
    w[0] / d,
    0,
    u[1] / d,
    v[1] / d,
    w[1] / d,
    0,
    u[2] / d,
    v[2] / d,
    w[2] / d,
    0,
    -dot(u, t) / d,
    -dot(v, t) / d,
    -dot(w, t) / d,
    1,
  ];
}

/** Express one frame relative to another given their poses in a common frame. */
export function betweenFrames(aToWorld: Transform, bToWorld: Transform): number[] {
  return composeRigid(invertRigid(bToWorld), aToWorld);
}
