import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSources, type SourceRef, scanWorldSources, sourcePath } from "./sources.ts";

export const emptyMemory = "# World Memory\n\n## Overview\n\n## Entities\n\n## Systems\n\n## Architecture\n\n## Notes\n";

const headings = ["Overview", "Entities", "Systems", "Architecture", "Notes"] as const;
type Section = (typeof headings)[number];
const id = "[a-z0-9][a-z0-9_-]{0,63}";
const idLine = new RegExp(`^- ID: \`(${id})\`\\s*$`);
const relationItem = new RegExp(`^\`(${id})\`(?:\\s+[—-]\\s+(.+))?$`);
const symbolName = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200c|\u200d)*$/u;
const bulletRef = /^- +`([^`]+)`(?:\s+[—-]\s+(.+))?$/;
export const memoryFile = "state.md";
export const maxMemoryBytes = 64 * 1024;

type Entry = {
	id: string;
	name: string;
	kind: "entity" | "system";
	description: string;
	sources: SourceRef[];
	relations: { id: string; description?: string }[];
};

export function parseWorldMemory(markdown: string) {
	const lines = markdown
		.replace(/^\uFEFF/, "")
		.trim()
		.split(/\r?\n/);
	if (lines.shift()?.trim() !== "# World Memory") throw Error("Expected # World Memory");
	const sections = new Map<Section, string[]>();
	let body: string[] | undefined;
	for (const line of lines) {
		const name = /^##\s+(.+?)\s*$/.exec(line)?.[1];
		if (name) {
			const expected = headings[sections.size];
			if (name !== expected)
				throw Error(expected ? `Expected section ${expected}, got ${name}` : `Unexpected section ${name}`);
			body = [];
			sections.set(expected, body);
		} else if (body) body.push(line);
		else if (line.trim()) throw Error("Expected Overview after the title");
	}
	if (sections.size !== headings.length) throw Error(`Missing section ${headings[sections.size]}`);
	const overview = sections.get("Overview")!.join("\n").trim();
	if (!overview) throw Error("Overview must describe the implemented world");
	const architecture = sections
		.get("Architecture")!
		.filter((line) => line.trim())
		.map(parseSource);
	const entries = [
		...readEntries(sections.get("Entities")!, "entity"),
		...readEntries(sections.get("Systems")!, "system"),
	];
	const byId = new Map<string, Entry>();
	const bySource = new Map<string, Set<string>>();
	for (const entry of entries) {
		if (byId.has(entry.id)) throw Error(`Duplicate World Memory ID: ${entry.id}`);
		byId.set(entry.id, entry);
		for (const { path } of entry.sources) {
			const referring = bySource.get(path) ?? new Set<string>();
			referring.add(entry.id);
			bySource.set(path, referring);
		}
	}
	for (const entry of entries) {
		for (const relation of entry.relations) {
			if (!byId.has(relation.id)) throw Error(`${entry.id} refers to unknown ID ${relation.id}`);
		}
	}
	return { overview, entries, architecture, notes: sections.get("Notes")!.join("\n").trim(), byId, bySource };
}

export async function loadWorldMemory(workspace: string) {
	const contents = await readWorldMemoryFile(workspace);
	if (contents === undefined) throw Error("This workspace has no state.md yet");
	return parseWorldMemory(contents);
}

export async function readWorldMemoryFile(workspace: string) {
	const path = join(workspace, memoryFile);
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!info) return;
	if (!info.isFile() || info.size > maxMemoryBytes) throw Error("state.md must be a regular file up to 64 KiB");
	return readFile(path, "utf8");
}

export async function validateWorldMemory(workspace: string, memory: ReturnType<typeof parseWorldMemory>) {
	if (!memory.architecture.length && Object.keys((await scanWorldSources(workspace)).files).length) {
		throw Error("Architecture must name a source entry point");
	}
	return resolveSources(workspace, [...memory.architecture, ...memory.entries.flatMap((entry) => entry.sources)]);
}

function readEntries(lines: string[], kind: Entry["kind"]): Entry[] {
	const entries: Entry[] = [];
	let name: string | undefined;
	let block: string[] = [];
	for (const line of lines) {
		const match = /^###\s+(.+?)\s*$/.exec(line);
		if (match) {
			if (name) entries.push(readEntry(name, kind, block));
			name = match[1];
			block = [];
		} else if (name) block.push(line);
		else if (line.trim() && /^\s*-/.test(line)) throw Error("An entry needs a ### heading");
	}
	if (name) entries.push(readEntry(name, kind, block));
	return entries;
}

function readEntry(name: string, kind: Entry["kind"], lines: string[]): Entry {
	function field(label: string) {
		const start = lines.findIndex((line) => line.startsWith(`- ${label}:`));
		if (start < 0) return;
		const end = lines.findIndex((line, index) => index > start && line.startsWith("- "));
		return { first: lines[start], rest: lines.slice(start + 1, end < 0 ? undefined : end) };
	}
	const key = idLine.exec(field("ID")?.first ?? "")?.[1];
	if (!key) throw Error(`${name} requires a stable ID`);
	const details = field("Description");
	const description =
		details &&
		[details.first.slice("- Description:".length), ...details.rest]
			.map((line) => line.trim())
			.join(" ")
			.trim();
	if (!description) throw Error(`${name} requires a description`);
	const sources = field("Sources");
	if (!sources || sources.first.trim() !== "- Sources:") throw Error(`${name} requires a Sources list`);
	const refs = sources.rest.filter((line) => line.trim()).map(parseSource);
	if (!refs.length) throw Error(`${name} requires at least one source`);
	const relations = ["Relations", "Related Entities"].flatMap((label) => {
		const value = field(label);
		if (!value) return [];
		const inline = value.first.slice(label.length + 3).trim();
		const items = inline
			? inline.split(/,\s*/)
			: value.rest.filter((line) => line.trim()).map((line) => line.trim().replace(/^-\s+/, ""));
		return items.map((text) => {
			const match = relationItem.exec(text);
			if (!match) throw Error(`Invalid relation in ${name}: ${text}`);
			return { id: match[1], description: match[2] };
		});
	});
	return { id: key, name, kind, description, sources: refs, relations };
}

function parseSource(line: string): SourceRef {
	const match = bulletRef.exec(line.trim());
	if (!match) throw Error(`Invalid Sources or Architecture item: ${line.trim()}`);
	const [path, symbol, extra] = match[1].split("#");
	if (extra !== undefined || (symbol !== undefined && !symbolName.test(symbol)))
		throw Error(`Invalid source symbol: ${match[1]}`);
	return { path: sourcePath(path), symbol, description: match[2] };
}
