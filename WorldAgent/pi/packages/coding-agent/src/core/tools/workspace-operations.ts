import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { BashOperations } from "./bash.ts";

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** 为网页会话提供工作区内的文件和 PowerShell 操作，由 Windows AppContainer 执行。 */
export function workspaceOperations() {
	const workspace = process.env.WORLDSPLICE_WORKSPACE;
	if (!workspace) return undefined;
	const runner = process.env.WORLDSPLICE_RUNNER;
	if (!runner) throw new Error("Windows workspace runner is unavailable");
	return createWorkspaceOperations(workspace, runner);
}

export function createWorkspaceOperations(workspace: string, runner: string) {
	if (process.platform !== "win32") throw new Error("Windows workspace runner is unavailable");
	// 与引擎的工作区初始化脚本使用同一套路径哈希，定位已授权的 AppContainer。
	const profile = createHash("sha256").update(workspace.toLowerCase()).digest("base64url");
	const windows = process.env.SystemRoot!;
	const powershell = join(windows, "System32/WindowsPowerShell/v1.0/powershell.exe");
	// 只传入执行工具所需的环境变量，避免把 Pi 会话配置传给子进程。
	const env: NodeJS.ProcessEnv = {};
	for (const key of ["WINDIR", "SystemRoot", "SystemDrive", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles"])
		env[key] = process.env[key];
	env.PATH = [join(windows, "System32"), join(dirname(runner), "tools")].join(";");
	env.HOME = workspace;
	env.NODE_OPTIONS = "--preserve-symlinks --preserve-symlinks-main";

	/** 通过标准输入传递脚本，Shell 调用流式接收输出，文件操作收集完整结果。 */
	function run(exe: string, script: string, opts?: Parameters<BashOperations["exec"]>[2]): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const child = spawn(runner!, ["run", profile, exe], {
				cwd: workspace!,
				windowsHide: true,
				env,
				signal: opts?.signal,
				timeout: opts?.timeout ? opts.timeout * 1000 : 120000,
				stdio: "pipe",
			});
			const stdout: Buffer[] = [];
			let stderr = "";
			child.on("error", reject);
			child.stdin.on("error", reject);
			child.stdout.on("data", (data: Buffer) => (opts ? opts.onData(data) : stdout.push(data)));
			child.stderr.on("data", (data: Buffer) => {
				stderr = (stderr + data.toString()).slice(-4096);
				opts?.onData(data);
			});
			child.on("close", (code) =>
				code === 0
					? resolve(Buffer.concat(stdout))
					: reject(new Error(stderr || `Workspace process failed (${code})`)),
			);
			child.stdin.end(script);
		});
	}
	/** 先检查路径是否位于当前工作区，再转换为 PowerShell 字面量。 */
	function within(root: string, file: string) {
		const rel = relative(root, file);
		return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
	}
	function workspaceFile(file: string, reading = false) {
		const skills = process.env.WORLDSPLICE_SKILLS;
		if (!within(workspace, file) && !(reading && skills && within(skills, file)))
			throw new Error("Outside the active workspace");
		return literal(file);
	}
	// 文件内容以 Base64 经标准流传输，保留原始字节并避开终端编码。
	const readFile = async (file: string) =>
		Buffer.from(
			(
				await run(
					powershell,
					`[Console]::Write([Convert]::ToBase64String([IO.File]::ReadAllBytes(${workspaceFile(file, true)})))`,
				)
			).toString(),
			"base64",
		);
	const writeFile = async (file: string, data: string) => {
		await run(
			powershell,
			"[IO.File]::WriteAllBytes(" +
				workspaceFile(file) +
				",[Convert]::FromBase64String('" +
				Buffer.from(data).toString("base64") +
				"'))",
		);
	};
	const access = async (file: string) => {
		await run(powershell, `[IO.File]::OpenRead(${workspaceFile(file, true)}).Dispose()`);
	};
	const mkdir = async (dir: string) => {
		await run(powershell, `[void][IO.Directory]::CreateDirectory(${workspaceFile(dir)})`);
	};
	const shell: BashOperations = {
		exec: async (command, _cwd, options) => {
			await run(powershell, command, options);
			return { exitCode: 0 };
		},
	};
	return { read: { readFile, access }, write: { writeFile, mkdir }, edit: { readFile, writeFile, access }, shell };
}
