import { pendingDescription } from "../world-init/link-review.ts";
import { designGrantReceipt } from "../../core/world-workspace/policy.ts";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { z } from "zod";
import { applyMemoryPatch } from "./patch.ts";
import { inspectMemory, lockWorldMemory, memoryHash, replaceMemoryFile } from "./store.ts";
import type { MemoryEvidence } from "./update.ts";

const archive = z.object({
	revision: z.number().int().nonnegative(),
	modules: z.array(z.object({ id: z.string(), sources: z.record(z.string(), z.string()).optional() })).optional(),
});

async function optionalFile(path: string) {
	try {
		if (!(await lstat(path)).isFile()) throw Error(`Expected a regular file: ${path}`);
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function readDesign(workspace: string) {
	return optionalFile(join(workspace, "WORLD.md"));
}

async function recordDesignReplacement(workspace: string, temporary: string) {
	const identity = async (path: string) => {
		const { dev, ino } = await lstat(path, { bigint: true });
		return `${dev}:${ino}`;
	};
	const receipt = designGrantReceipt(workspace);
	const [next, current, previous] = await Promise.all([
		identity(temporary), identity(join(workspace, "WORLD.md")), optionalFile(receipt),
	]);
	// Keep the last committed identity valid if the upcoming rename fails or is interrupted.
	const identities = previous?.split("\n").includes(current) ? [next, current] : [next];
	await replaceMemoryFile(receipt, identities.join("\n"));
}

async function releaseEvidence(workspace: string, files: Record<string, string>) {
	const path = join(workspace, ".worldsplice", "revisions.json");
	const revisions = await optionalFile(path);
	if (revisions === undefined) return null;
	const { head } = z.object({ head: z.number().int().nonnegative() }).parse(JSON.parse(revisions));
	const release = join(workspace, ".worldsplice", "releases", `${head}.json`);
	if (relative(await realpath(workspace), await realpath(release)).startsWith(".."))
		throw Error("Invalid release path");
	const record = archive.parse(JSON.parse(await readFile(release, "utf8")));
	if (record.revision !== head) throw Error("Release revision mismatch");
	return {
		head,
		modules: (record.modules ?? []).map(({ id, sources }) => ({
			id,
			matchingSources: Object.keys(sources ?? {}).filter((path) => files[path] === sources?.[path]),
		})),
	};
}

export type DesignUpdate = {
	document: string;
	state: string | undefined;
	stateMatchesSource: boolean;
	published: Awaited<ReturnType<typeof releaseEvidence>>;
	evidence: MemoryEvidence;
};
export type DesignProposal = (update: DesignUpdate, files: ReadonlySet<string>, signal: AbortSignal) => Promise<string>;

/** Reconcile the design independently of state.md, including decisions without source edits. */
export async function refreshDesign(workspace: string, propose: DesignProposal, evidence: MemoryEvidence) {
	const abort = new AbortController();
	const unlock = await lockWorldMemory(workspace, (error) => abort.abort(error));
	try {
		const snapshot = async () => {
			const [document, memory] = await Promise.all([readDesign(workspace), inspectMemory(workspace)]);
			const published = await releaseEvidence(workspace, memory.sources.files);
			const fingerprint = (text: string | undefined) =>
				memoryHash(
					JSON.stringify([text, memory.documentHash, memory.fresh, memory.sources.fingerprint, published]),
				);
			return { document, memory, published, fingerprint };
		};
		const previous = await snapshot();
		const { document, memory, published, fingerprint } = previous;
		if (document === undefined || pendingDescription(document) !== undefined) return;
		const marker = join(workspace, ".pi", "world-memory", "design.hash");
		if (!evidence.requests.length && !evidence.tools.length && (await optionalFile(marker)) === fingerprint(document))
			return;
		const reply = await propose(
			{ document, state: memory.document, stateMatchesSource: memory.fresh, published, evidence },
			new Set(Object.keys(memory.sources.files)),
			abort.signal,
		);
		const updated = applyMemoryPatch(document, reply);
		const original = (text: string) =>
			text.match(/^## 用户原始描述[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m)?.[0].trimEnd();
		if (!updated.trim() || original(document) !== original(updated))
			throw Error("Invalid design edit or changed original user description");
		const latest = await snapshot();
		abort.signal.throwIfAborted();
		if (latest.fingerprint(latest.document) !== fingerprint(document)) return "superseded";
		if (updated !== document) {
			const beforeRename = process.platform === "win32" ? (temporary: string) => recordDesignReplacement(workspace, temporary) : undefined;
			await replaceMemoryFile(join(workspace, "WORLD.md"), updated, beforeRename);
		}
		await replaceMemoryFile(marker, fingerprint(updated));
	} finally {
		await unlock();
	}
}
