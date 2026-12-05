import { resolve, join } from "node:path";

const engine = resolve(import.meta.dirname, "..");
export const app = join(engine, ".cache", "desktop-app");
export const vendor = join(engine, ".cache", "desktop-vendor");
export const output = resolve(engine, "../release");
export const unpacked = join(output, "win-unpacked");
export const executable = join(unpacked, "WorldSplice.exe");
export const runtime = join(unpacked, "resources", "runtime");
