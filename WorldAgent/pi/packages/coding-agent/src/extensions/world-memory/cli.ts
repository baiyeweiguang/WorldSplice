import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type MemoryView, memoryViews, queryWorldMemory } from "./query.ts";

async function main() {
	const {
		positionals: [view, ...keys],
		values,
	} = parseArgs({
		allowPositionals: true,
		options: { world: { type: "string" }, help: { type: "boolean" } },
	});
	if (!view || values.help) {
		console.log(`Usage: npm run world-memory -- <command> --world <workspace>
  summary | scan | validate
  locate <entity-or-system-id> [...]
  affected <workspace-relative-source-path> [...]`);
		return;
	}
	if (!values.world) throw Error("Missing --world");
	if (!memoryViews.some((candidate) => candidate === view)) throw Error(`Unknown World Memory command: ${view}`);
	const result = await queryWorldMemory(resolve(values.world), view as MemoryView, keys);
	console.log(JSON.stringify(result, null, 2));
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
