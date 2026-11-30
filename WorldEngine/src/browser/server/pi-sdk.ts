import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export async function piSdkUrl(path: string): Promise<string> {
  // Vite can reload its plugins without restarting Node. The SDK entry has a
  // stable filename, but references chunks named by their build hashes.
  const url = pathToFileURL(path);
  url.searchParams.set("build", createHash("sha256").update(await readFile(path)).digest("hex"));
  return url.href;
}
