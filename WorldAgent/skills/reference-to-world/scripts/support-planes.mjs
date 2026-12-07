const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
export function planeBasis(n) {
  let u = [n[1], -n[0], 0];
  if (Math.hypot(...u) < 1e-6) u = [-n[2], 0, n[0]];
  const len = Math.hypot(...u);
  u = u.map((v) => v / len);
  return [u, [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]];
}
export function supports(planes, center, low, high) {
  const p = [center[0], low[1], center[2]];
  return planes
    .filter((s) => Math.abs(s.normal[1]) > 0.8)
    .map((s) => {
      const [u, v] = s.basis ?? planeBasis(s.normal),
        d = p.map((x, i) => x - s.center[i]);
      const uv = [dot(d, u), dot(d, v)],
        bounds = [s.extent.u, s.extent.v];
      const outside = Math.hypot(...uv.map((x, i) => Math.max(bounds[i][0] - x, x - bounds[i][1], 0)));
      const verticalGap = dot(d, s.normal) / s.normal[1];
      return { id: s.id, outside, distance: Math.abs(verticalGap), verticalGap };
    })
    .filter(
      (s) =>
        s.outside <= Math.max(0.02, (high[0] - low[0]) * 0.25) &&
        s.verticalGap >= -0.02 &&
        s.distance <= Math.max(0.02, high[1] - low[1], high[0] - low[0], high[2] - low[2]),
    )
    .sort((a, b) => a.distance + a.outside - b.distance - b.outside)
    .slice(0, 3);
}
