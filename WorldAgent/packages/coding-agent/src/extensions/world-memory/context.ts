import { basename, dirname, join, relative } from "node:path";
import type { NormalizedBuildSystemPromptOptions } from "../../core/system-prompt.ts";
import { readDesign } from "./design.ts";
import { inspectMemory, isWorldWorkspace } from "./store.ts";

export async function loadWorldContext(
	options: NormalizedBuildSystemPromptOptions,
	cwd: string,
	contextWindow: number,
) {
	const cached = options.contextFiles.find(({ path }) => basename(path) === "WORLD.md");
	const root = cached ? dirname(cached.path) : cwd;
	if (!cached && !(await isWorldWorkspace(root))) return;
	options.contextFiles = options.contextFiles.filter(
		({ path }) => !["WORLD.md", "state.md"].includes(relative(root, path)),
	);
	const [design, state] = await Promise.allSettled([readDesign(root), inspectMemory(root)]);
	const notices: string[] = [];
	function include(name: string, text: string | undefined) {
		if (text === undefined) {
			notices.push(`${name} is unavailable.`);
			return;
		}
		const limit = Math.min(24_000, Math.max(2048, Math.floor(contextWindow / 4)));
		const content =
			text.length <= limit
				? text
				: `${text.slice(0, limit)}\n[Excerpt ends. Read ${name} for the remaining sections.]`;
		options.contextFiles.push({ path: join(root, name), content });
	}
	include("WORLD.md", design.status === "fulfilled" ? design.value : undefined);
	include("state.md", state.status === "fulfilled" ? state.value.document : undefined);
	if (state.status === "fulfilled" && !state.value.fresh)
		notices.push("state.md is awaiting synchronization. Verify implementation in the workspace source.");
	options.sections.world_memory = [
		"WORLD.md records design goals. state.md indexes the editable workspace. Query world_query for the active revision.",
		...notices,
	].join("\n");
	return root;
}
