import { openSandbox } from "@worldsplice/pi-sandbox";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runtimeDirectory, sandboxWorldIndex, worldPolicy } from "./policy.ts";

export const receiptName = "workspace-tools-v2.txt";
async function directory(path: string) {
	try { await mkdir(path, { mode: 0o700 }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	if (!(await lstat(path)).isDirectory()) throw Error("Invalid workspace directory: " + path);
}
export async function prepareWorldTools(project: string, resources: string, cwd: string, records: string, signal: AbortSignal) {
	const root = await realpath(cwd);
	const index = sandboxWorldIndex();
	await mkdir(index, { recursive: true });
	const key = createHash("sha256").update(process.platform === "win32" ? root.toLowerCase() : root).digest("hex");
	const registration = join(index, key);
	const staging = registration + "." + randomUUID();
	try { await writeFile(staging, root, { flag: "wx" }); await rename(staging, registration); }
	finally { await rm(staging, { force: true }); }
	await directory(join(root, "attachments"));
	const policy = worldPolicy(root, resources, project);
	for (const name of ["assets", "game", "output", ".world-env", ".world-env/tmp", ".world-env/cache", ".world-env/python"])
		await directory(join(policy.cwd, name));
	const bin = join(project, "harness-data/bin");
	if (process.platform === "win32") {
		const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
		const toolchain = join(resources, "WorldAgent/pi/packages/coding-agent/resources/toolchains/windows.ps1");
		const { stdout } = await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
			"-Command", ". $env:WS_TOOLCHAIN; Install-WorldToolchain $env:WS_DATA $env:WS_BIN"], {
			cwd: resources, signal, timeout: 180000, windowsHide: true, env: { ...process.env, PSModulePath: join(dirname(shell), "Modules"),
				WS_TOOLCHAIN: toolchain, WS_DATA: project, WS_BIN: bin, WS_NODE: process.execPath },
		});
		const key = stdout.trim();
		if (join(bin, "runtimes", key) !== runtimeDirectory(project)) throw Error("Unexpected toolchain version");
	}
	const sandbox = openSandbox(policy, () => worldPolicy(root, resources, project).denyRead);
	const script = process.platform === "win32"
		? "node --version\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\npython -c 'import PIL; print(PIL.__version__)'"
		: "set -eu\nif [ ! -x .world-env/venv/bin/python ]; then /usr/bin/python3 -m venv --system-site-packages .world-env/venv; fi\nnode --version\npython -c 'import PIL; print(PIL.__version__)'";
	const probe = await sandbox.run(script, { signal, timeout: 90 }).catch((error: Error) => {
		if (process.platform === "win32" && /windows-install|one.time install|not provisioned/i.test(error.message))
			throw Error("请先运行 WorldSplice.exe --setup-sandbox 配置 Windows 沙箱。", { cause: error });
		throw error;
	}).finally(() => sandbox.close());
	if (probe.exitCode !== 0) throw Error("Workspace runtime probe failed: " + probe.stderr);
	await mkdir(records, { recursive: true });
	const receipt = join(records, receiptName);
	const temp = receipt + "." + randomUUID();
	const text = "Verified workspace toolchain (" + (process.platform === "win32" ? "PowerShell / SRT" : "Bash / SRT") +
		"). Node and Pillow versions: " + probe.stdout.toString().trim().split(/\s+/).join(", ") + ". Use node and python for local scripts.";
	try { await writeFile(temp, text, { flag: "wx" }); await rename(temp, receipt); }
	finally { await rm(temp, { force: true }); }
	return text;
}
