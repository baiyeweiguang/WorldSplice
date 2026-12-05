import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";

export const userHome = () => resolve(process.env.WORLDSPLICE_HOME || join(homedir(), ".worldsplice"));
export function piDirectory() {
  const path = join(userHome(), "pi");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}
export function modelEnvironment() {
  return { PI_CODING_AGENT_DIR: piDirectory(), WORLDSPLICE_GLOBAL_MODEL: "1" };
}
