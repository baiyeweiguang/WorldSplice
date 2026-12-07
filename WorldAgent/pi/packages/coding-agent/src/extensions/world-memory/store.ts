import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { memoryFile, readWorldMemoryFile } from "./document.ts";
import { scanWorldSources } from "./sources.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const metadataSchema = z.object({
	lastUpdatedAt: z.number().int().positive().optional(),
	checked: z.object({ fingerprint: hash, files: z.record(z.string(), hash), documentHash: hash }).optional(),
	failure: z.object({ fingerprint: hash, documentHash: hash, message: z.string() }).optional(),
});
export type MemoryMetadata = z.infer<typeof metadataSchema>;

const directory = (workspace: string) => join(workspace, ".pi", "world-memory");
const indexPath = (workspace: string) => join(directory(workspace), "index.json");

export const memoryHash = (contents: string) => createHash("sha256").update(contents).digest("hex");

export async function isWorldWorkspace(workspace: string) {
	const stat = (path: string) =>
		lstat(join(workspace, path)).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	if ((await stat("WORLD.md"))?.isFile() || (await stat(memoryFile))?.isFile()) return true;
	return !!((await stat(".worldsplice"))?.isDirectory() && (await stat("game/client.ts"))?.isFile());
}

export async function inspectMemory(workspace: string) {
	const [document, sources, metadata] = await Promise.all([
		readWorldMemoryFile(workspace),
		scanWorldSources(workspace),
		readFile(indexPath(workspace), "utf8").then(
			(text) => {
				try {
					return metadataSchema.parse(JSON.parse(text));
				} catch {
					return {};
				}
			},
			(error: NodeJS.ErrnoException): MemoryMetadata => {
				if (error.code !== "ENOENT") throw error;
				return {};
			},
		),
	]);
	const documentHash = memoryHash(document ?? "");
	const checked = metadata.checked;
	const fresh =
		document !== undefined && checked?.documentHash === documentHash && checked.fingerprint === sources.fingerprint;
	const previous = checked?.files ?? {};
	const changes = [...new Set([...Object.keys(previous), ...Object.keys(sources.files)])]
		.sort()
		.filter((path) => previous[path] !== sources.files[path])
		.map((path) => ({ path, change: previous[path] ? (sources.files[path] ? "modified" : "deleted") : "added" }));
	return { document, documentHash, sources, metadata, fresh, changes };
}

/** A single update owner per workspace, including separate Pi processes. */
export async function lockWorldMemory(workspace: string, onCompromised: (error: Error) => void) {
	const parent = join(workspace, ".pi");
	for (const path of [parent, directory(workspace)]) {
		await mkdir(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		if (!(await lstat(path)).isDirectory()) throw Error(`Invalid World Memory data directory: ${path}`);
	}
	return lockfile.lock(indexPath(workspace), {
		realpath: false,
		stale: 30_000,
		update: 5_000,
		retries: { retries: 50, factor: 1, minTimeout: 2_000, maxTimeout: 2_000 },
		onCompromised,
	});
}

export async function saveMemoryMetadata(workspace: string, data: MemoryMetadata) {
	await replaceMemoryFile(indexPath(workspace), `${JSON.stringify(data)}\n`);
}

export async function replaceMemoryFile(path: string, data: string, beforeRename?: (temporary: string) => Promise<void>) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, data, { flag: "wx", flush: true });
		await beforeRename?.(temporary);
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}
