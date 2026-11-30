import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
	type BindingName,
	isBindingElement,
	isClassDeclaration,
	isEnumDeclaration,
	isExportAssignment,
	isExportDeclaration,
	isFunctionDeclaration,
	isIdentifier,
	isInterfaceDeclaration,
	isModuleDeclaration,
	isNamedExports,
	isTypeAliasDeclaration,
	isVariableStatement,
	type Node,
	type SourceFile,
	SyntaxKind,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";

const ignoredDirectories = new Set(["node_modules", "output", "snapshots"]);
const ignoredFiles = new Set(["state.json", "state.init.json", "state.build.json"]);
const script = /\.[cm]?[jt]sx?$/i;
const indexable = /\.(?:[cm]?[jt]sx?|py|ps1|lua|json|toml|yaml|yml|gltf|glb|png|jpe?g|webp|ktx2|wasm)$/i;
export type SourceRef = { path: string; symbol?: string; description?: string };

export function sourcePath(path: string): string {
	if (!path || /[\\:\p{Cc}]/u.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
		throw Error(`Expected a workspace-relative source path: ${path}`);
	}
	return path;
}

/** Fingerprint the editable workspace independently of its published revision. */
export async function scanWorldSources(workspace: string) {
	const root = await realpath(workspace);
	const files = new Map<string, string>();
	async function visit(directory: string, prefix: string) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const absolute = join(directory, entry.name);
			const path = prefix + entry.name;
			if (entry.isDirectory() && !ignoredDirectories.has(entry.name.toLowerCase())) {
				await visit(absolute, `${path}/`);
			} else if (entry.isFile() && indexable.test(path) && !ignoredFiles.has(path.toLowerCase())) {
				const hash = createHash("sha256");
				for await (const chunk of createReadStream(absolute)) hash.update(chunk);
				files.set(path, hash.digest("hex"));
			}
		}
	}
	await visit(root, "");
	const ordered = Object.fromEntries([...files.keys()].sort().map((path) => [path, files.get(path)!]));
	return { fingerprint: createHash("sha256").update(JSON.stringify(ordered)).digest("hex"), files: ordered };
}

/** Resolve structured references against the current source files and their declarations. */
export async function resolveSources(workspace: string, references: SourceRef[]) {
	const root = await realpath(workspace);
	const files = new Map<string, string>();
	const locations = new Map<string, number | undefined>();
	const requestedSymbols = new Map<string, Set<string>>();
	for (const { path, symbol } of references) {
		if (!files.has(path)) {
			files.set(path, await workspaceSourceFile(root, path));
		}
		if (!symbol) {
			locations.set(path, undefined);
			continue;
		}
		if (!script.test(path))
			throw Error(`Symbol references require a TypeScript or JavaScript file: ${path}#${symbol}`);
		const names = requestedSymbols.get(path) ?? new Set<string>();
		names.add(symbol);
		requestedSymbols.set(path, names);
	}
	if (!requestedSymbols.size) return locations;
	const api = new API({ cwd: root });
	try {
		const snapshot = await api.updateSnapshot({
			openFiles: [...requestedSymbols.keys()].map((path) => files.get(path)!),
		});
		for (const [path, names] of requestedSymbols) {
			const file = files.get(path)!;
			const project = await snapshot.getDefaultProjectForFile(file);
			const source = await project?.program.getSourceFile(file);
			if (!source) throw Error(`Could not parse source: ${path}`);
			const symbols = declarations(source);
			for (const name of names) {
				const line = symbols.get(name);
				if (line === undefined) throw Error(`Missing source symbol: ${path}#${name}`);
				locations.set(`${path}#${name}`, line);
			}
		}
	} finally {
		await api.close();
	}
	return locations;
}

export async function workspaceSourceFile(root: string, path: string) {
	const actual = await realpath(join(root, sourcePath(path))).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		throw Error(`Missing source file: ${path}`);
	});
	const local = relative(root, actual);
	if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local) || !(await lstat(actual)).isFile()) {
		throw Error(`Source is not a file in the workspace: ${path}`);
	}
	if (local.split(sep).join("/") !== path) throw Error(`Use the original workspace path for ${path}`);
	return actual;
}

function declarations(source: SourceFile) {
	const symbols = new Map<string, number>();
	function record(name: string, node: Node) {
		if (!symbols.has(name)) symbols.set(name, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
	}
	function binding(name: BindingName | undefined) {
		if (!name) return;
		if (isIdentifier(name)) record(name.text, name);
		else for (const element of name.elements) if (isBindingElement(element)) binding(element.name);
	}
	for (const statement of source.statements) {
		if (isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) binding(declaration.name);
		} else if (
			isFunctionDeclaration(statement) ||
			isClassDeclaration(statement) ||
			isInterfaceDeclaration(statement) ||
			isTypeAliasDeclaration(statement) ||
			isEnumDeclaration(statement) ||
			isModuleDeclaration(statement)
		) {
			if (statement.name) record(statement.name.text, statement.name);
			if (statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.DefaultKeyword))
				record("default", statement);
		} else if (isExportDeclaration(statement) && statement.exportClause) {
			const clause = statement.exportClause;
			if (isNamedExports(clause)) {
				for (const element of clause.elements) record(element.name.text, element.name);
			} else record(clause.name.text, clause.name);
		} else if (isExportAssignment(statement) && !statement.isExportEquals) {
			record("default", statement);
		}
	}
	return symbols;
}
