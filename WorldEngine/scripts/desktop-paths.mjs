import { resolve, join } from "node:path";

const engine = resolve(import.meta.dirname, "..");
export const app = join(engine, ".cache", "desktop-app");
export const vendor = join(engine, ".cache", "desktop-vendor");
export const output = resolve(engine, "../release");
export const unpacked = join(output, process.platform === "win32" ? "win-unpacked" : "linux-unpacked");
const target = process.env.WORLDSPLICE_TEST_PACKAGE || unpacked;
export const executable = join(target, process.platform === "win32" ? "WorldSplice.exe" : "worldsplice");
export const runtime = join(target, "resources", "runtime");
