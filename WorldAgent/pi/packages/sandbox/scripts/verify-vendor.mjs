import { createHash } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";

const upstream = new URL("../vendor/sandbox-runtime/", import.meta.url);
const { nativeArtifacts } = JSON.parse(await readFile(new URL("UPSTREAM.json", upstream), "utf8"));
for (const [name, expected] of Object.entries(nativeArtifacts.sha256)) {
  const file = new URL("vendor/" + name, upstream);
  const digest = createHash("sha256").update(await readFile(file)).digest("hex");
  if (digest !== expected) throw new Error("SRT artifact checksum mismatch for " + name);
  if (process.platform === "linux" && name.endsWith("/apply-seccomp")) await chmod(file, 0o755);
}
