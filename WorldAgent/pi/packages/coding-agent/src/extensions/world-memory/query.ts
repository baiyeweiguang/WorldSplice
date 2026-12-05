import { loadWorldMemory, validateWorldMemory } from "./document.ts";
import { resolveSources, scanWorldSources, sourcePath } from "./sources.ts";

export const memoryViews = ["summary", "scan", "validate", "locate", "affected"] as const;
export type MemoryView = (typeof memoryViews)[number];

export async function queryWorldMemory(workspace: string, view: MemoryView, keys: string[] = []) {
	if (view === "scan") return scanWorldSources(workspace);
	const memory = await loadWorldMemory(workspace);
	switch (view) {
		case "summary":
			return {
				overview: memory.overview,
				entries: memory.entries.map(({ id, name, kind }) => ({ id, name, kind })),
				architecture: memory.architecture,
			};
		case "validate":
			return { entries: memory.entries.length, references: (await validateWorldMemory(workspace, memory)).size };
		case "locate": {
			if (!keys.length) throw Error("Provide an Entity or System ID");
			const entries = keys.map((id) => {
				const entry = memory.byId.get(id);
				if (!entry) throw Error(`Unknown World Memory ID: ${id}`);
				return entry;
			});
			const locations = await resolveSources(
				workspace,
				entries.flatMap((entry) => entry.sources),
			);
			return entries.map((entry) => ({
				...entry,
				sources: entry.sources.map((source) => ({
					...source,
					line: locations.get(source.symbol ? `${source.path}#${source.symbol}` : source.path),
				})),
			}));
		}
		case "affected":
			if (!keys.length) throw Error("Provide at least one changed source path");
			return keys.map((input) => {
				const path = sourcePath(input);
				return {
					path,
					entries: [...(memory.bySource.get(path) ?? [])],
					architecture: memory.architecture.some((ref) => ref.path === path),
				};
			});
	}
}
