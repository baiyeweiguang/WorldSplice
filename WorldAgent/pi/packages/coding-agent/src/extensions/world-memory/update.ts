import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type DesignProposal, refreshDesign } from "./design.ts";
import { emptyMemory, memoryFile, parseWorldMemory, validateWorldMemory } from "./document.ts";
import { applyMemoryPatch } from "./patch.ts";
import { inspectMemory, lockWorldMemory, memoryHash, replaceMemoryFile, saveMemoryMetadata } from "./store.ts";

export type MemoryEvidence = { requests: string[]; tools: string[] };
export type MemoryUpdate = {
	document: string;
	bootstrap: boolean;
	changes: { path: string; change: string }[];
	affected: string[];
	diff?: string;
	evidence: MemoryEvidence;
};
export type ProposeMemory = (update: MemoryUpdate, files: ReadonlySet<string>, signal: AbortSignal) => Promise<string>;
type Request = { design?: DesignProposal; propose: ProposeMemory; evidence: MemoryEvidence };
type Queue = { pending?: Request; done: Promise<void> };
const queues = new Map<string, Queue>();

function mergeRequests(previous: Request, latest: Request): Request {
	return {
		propose: latest.propose,
		design: latest.design ?? previous.design,
		evidence: {
			requests: [...previous.evidence.requests, ...latest.evidence.requests].slice(-6),
			tools: [...previous.evidence.tools, ...latest.evidence.tools].slice(-24),
		},
	};
}

/** Merge completed authoring runs while the current turn's Memory job is in flight. */
export function queueWorldMemory(workspace: string, request: Request) {
	const key = process.platform === "win32" ? workspace.toLowerCase() : workspace;
	const queued = queues.get(key);
	if (queued) {
		queued.pending = queued.pending ? mergeRequests(queued.pending, request) : request;
		return queued.done;
	}
	const job: Queue = { pending: request, done: Promise.resolve() };
	job.done = (async () => {
		try {
			while (job.pending) {
				const next = job.pending;
				job.pending = undefined;
				const state = await refreshMemory(workspace, next);
				if (
					state === "superseded" ||
					(next.design && (await refreshDesign(workspace, next.design, next.evidence)) === "superseded")
				) {
					job.pending = job.pending ? mergeRequests(next, job.pending) : next;
				}
			}
		} finally {
			queues.delete(key);
		}
	})();
	queues.set(key, job);
	return job.done;
}

async function refreshMemory(workspace: string, { propose, evidence }: Request) {
	const lock = new AbortController();
	const release = await lockWorldMemory(workspace, (error) => lock.abort(error));
	try {
		const previous = await inspectMemory(workspace);
		const paths = Object.keys(previous.sources.files);
		if (
			previous.fresh ||
			(!paths.length && previous.document === undefined && !previous.metadata.checked && !previous.metadata.failure)
		) {
			return;
		}
		const document = previous.document ?? emptyMemory;
		const original = tryParse(previous.document);
		try {
			const changes = previous.changes;
			if (!paths.length && !previous.metadata.checked && original) {
				const referenced = new Set([...original.bySource.keys(), ...original.architecture.map(({ path }) => path)]);
				for (const path of referenced) {
					const exists = await lstat(join(workspace, path)).then(
						(info) => info.isFile(),
						(error: NodeJS.ErrnoException) => {
							if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
							return false;
						},
					);
					if (!exists) changes.push({ path, change: "deleted" });
				}
			}
			const affected = new Set(changes.flatMap(({ path }) => [...(original?.bySource.get(path) ?? [])]));
			const diff = await recentDiff(
				workspace,
				changes.map(({ path }) => path),
			);
			const candidate = await propose(
				{
					document,
					bootstrap: previous.document === undefined,
					changes,
					affected: [...affected],
					evidence,
					diff,
				},
				new Set(paths),
				lock.signal,
			);
			const updated = applyMemoryPatch(document, candidate);
			const parsed = parseWorldMemory(updated);
			if (original) {
				const removed = original.entries.filter(({ id }) => !parsed.byId.has(id) && !affected.has(id));
				if (removed.length)
					throw Error(`Patch removes unaffected entries: ${removed.map(({ id }) => id).join(", ")}`);
			}
			await validateWorldMemory(workspace, parsed);
			const latest = await inspectMemory(workspace);
			lock.signal.throwIfAborted();
			if (
				latest.documentHash !== previous.documentHash ||
				latest.sources.fingerprint !== previous.sources.fingerprint
			) {
				return "superseded" as const;
			}
			if (updated !== previous.document) await replaceMemoryFile(join(workspace, memoryFile), updated);
			await saveMemoryMetadata(workspace, {
				lastUpdatedAt: updated !== document ? Date.now() : previous.metadata.lastUpdatedAt,
				checked: { ...previous.sources, documentHash: memoryHash(updated) },
			});
		} catch (error) {
			lock.signal.throwIfAborted();
			const latest = await inspectMemory(workspace);
			if (
				latest.documentHash !== previous.documentHash ||
				latest.sources.fingerprint !== previous.sources.fingerprint
			)
				return "superseded" as const;
			await saveMemoryMetadata(workspace, {
				lastUpdatedAt: previous.metadata.lastUpdatedAt,
				checked: previous.metadata.checked,
				failure: {
					fingerprint: previous.sources.fingerprint,
					documentHash: previous.documentHash,
					message: error instanceof Error ? error.message.slice(0, 400) : "Memory update failed",
				},
			});
		}
	} finally {
		await release().catch(() => undefined);
	}
}

function tryParse(document: string | undefined) {
	if (document === undefined) return;
	try {
		return parseWorldMemory(document);
	} catch {
		return;
	}
}

async function recentDiff(workspace: string, paths: string[]) {
	if (!paths.length) return;
	try {
		const { stdout } = await promisify(execFile)(
			"git",
			["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--color=never", "HEAD", "--", ...paths.slice(0, 24)],
			{
				cwd: workspace,
				windowsHide: true,
				timeout: 3_000,
				maxBuffer: 64 * 1024,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
			},
		);
		return stdout.slice(0, 8_000) || undefined;
	} catch {
		return;
	}
}
