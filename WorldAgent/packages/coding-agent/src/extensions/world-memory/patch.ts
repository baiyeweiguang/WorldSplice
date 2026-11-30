import { z } from "zod";
import { maxMemoryBytes } from "./document.ts";

const patch = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("no_change") }),
	z.strictObject({
		status: z.literal("patch"),
		edits: z
			.array(z.strictObject({ before: z.string().min(1), after: z.string() }))
			.min(1)
			.max(32),
	}),
]);
export function applyMemoryPatch(document: string, reply: string) {
	const content = reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw Error("Memory Agent did not return valid JSON");
	}
	const result = patch.safeParse(parsed);
	if (!result.success) throw Error("Memory Agent returned an invalid patch");
	if (result.data.status === "no_change") return document;
	let next = document;
	const newline = document.includes("\r\n") ? "\r\n" : "\n";
	for (const edit of result.data.edits) {
		const before = next.includes(edit.before) ? edit.before : edit.before.replace(/\r?\n/g, newline);
		const after = edit.after.replace(/\r?\n/g, newline);
		const position = next.indexOf(before);
		if (position < 0 || position !== next.lastIndexOf(before) || before.trim() === next.trim()) {
			throw Error("Memory patch must match a unique part of the document");
		}
		next = next.slice(0, position) + after + next.slice(position + before.length);
		if (Buffer.byteLength(next) > maxMemoryBytes) throw Error("Memory patch exceeds 64 KiB");
	}
	return next;
}
