import { openSandbox } from "@worldsplice/pi-sandbox";
import { isAbsolute, relative, sep } from "node:path";
import { worldPolicy } from "../world-workspace/policy.ts";
import type { BashOperations } from "./bash.ts";

export { workspaceShell } from "../world-workspace/policy.ts";

export function workspaceOperations(cwd: string) {
	const workspace = process.env.WORLDSPLICE_WORKSPACE;
	if (!workspace) return undefined;
	const resources = process.env.WORLDSPLICE_RESOURCES;
	const project = process.env.WORLDSPLICE_DATA_HOME;
	if (!resources || !project || relative(workspace, cwd) !== "") throw Error("Missing or mismatched world session context");
	return createWorkspaceOperations(workspace, project, resources);
}
export function createWorkspaceOperations(workspace: string, project: string, resources: string) {
	const policy = worldPolicy(workspace, resources, project);
	const sandbox = openSandbox(policy, () => worldPolicy(workspace, resources, project).denyRead);
	const windows = process.platform === "win32";
	const quote = (value: string) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
	function file(path: string, read = false) {
		const roots = read ? [workspace, ...policy.read] : [workspace];
		if (!isAbsolute(path) || !roots.some(root => {
			const rel = relative(root, path);
			return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
		})) throw Error("Outside the active workspace");
		return quote(path);
	}
	async function checked(script: string) {
		const result = await sandbox.run(script);
		if (result.exitCode !== 0) throw Error(result.stderr || "Workspace command failed (" + result.exitCode + ")");
		return result.stdout;
	}
	const readFile = async (path: string) => {
		const name = file(path, true);
		return windows ? Buffer.from((await checked("[Console]::Write([Convert]::ToBase64String([IO.File]::ReadAllBytes(" + name + ")))")).toString(), "base64")
			: checked("/usr/bin/cat -- " + name);
	};
	const access = async (path: string) => {
		const name = file(path, true);
		await checked(windows ? "[IO.File]::OpenRead(" + name + ").Dispose()" : "/usr/bin/test -r " + name);
	};
	const writeFile = async (path: string, content: string) => {
		const name = file(path);
		const bytes = quote(Buffer.from(content).toString("base64"));
		await checked(windows ? "[IO.File]::WriteAllBytes(" + name + ",[Convert]::FromBase64String(" + bytes + "))"
			: "printf %s " + bytes + " | /usr/bin/base64 -d > " + name);
	};
	const mkdir = async (path: string) => {
		const name = file(path);
		await checked(windows ? "[void][IO.Directory]::CreateDirectory(" + name + ")" : "/usr/bin/mkdir -p -- " + name);
	};
	const shell: BashOperations = {
		exec: async (command, _cwd, options) => {
			const result = await sandbox.run(command, options);
			return { exitCode: result.exitCode };
		},
	};
	return { close: sandbox.close, read: { readFile, access }, edit: { readFile, writeFile, access }, write: { mkdir, writeFile }, shell };
}
