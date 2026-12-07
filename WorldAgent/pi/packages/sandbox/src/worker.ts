import { SandboxManager, VENDORED_SRT_WIN_EXE, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reply, Request, SandboxPolicy } from "./protocol.ts";
import { replacementGrant } from "./windows-grant.ts";

const windows = process.platform === "win32";
const literal = (path: string) => ({ path, literal: true as const });
function existing(paths: string[]) {
	return paths.filter(path => {
		try {
			const info = lstatSync(path);
			if (relative(realpathSync.native(path), path) !== "" || !(info.isDirectory() || (info.isFile() && info.nlink === 1)))
				throw Error("Invalid sandbox grant: " + path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}).map(literal);
}

let inputs: string | undefined;
let renewGrant: ReturnType<typeof replacementGrant>;
async function configure(policy: SandboxPolicy) {
	if (relative(realpathSync.native(policy.cwd), realpathSync.native(process.cwd())) !== "") throw Error("Unexpected workspace");
	const fsConfig = { denyRead: [] as ReturnType<typeof literal>[], allowRead: existing([...policy.read, ...policy.write]),
		allowWrite: existing(policy.write), denyWrite: [] as string[] };
	const config: SandboxRuntimeConfig = { filesystem: fsConfig, network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true } };
	if (windows) {
		inputs = await mkdtemp(join(tmpdir(), "worldsplice-srt-"));
		// The WFP self-test relaunches this executable as the sandbox account, including from a private extraction directory.
		fsConfig.allowRead.push(literal(inputs), literal(policy.cwd), ...existing([VENDORED_SRT_WIN_EXE]));
		config.windows = { backend: "srt-win", srtWin: { path: VENDORED_SRT_WIN_EXE } };
	} else {
		const helper = resolve(dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime"))), "../vendor/seccomp", process.arch, "apply-seccomp");
		accessSync(helper, constants.X_OK);
		config.bwrapPath = "/usr/bin/bwrap";
		config.socatPath = "/usr/bin/socat";
		config.ripgrep = { command: "/usr/bin/rg" };
		config.seccomp = { applyPath: helper };
		fsConfig.denyRead = [literal("/")];
		fsConfig.denyWrite = ["/tmp/claude"];
		for (const path of ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share/fonts", "/usr/share/locale", "/usr/share/nodejs",
			"/usr/share/python-wheels", "/etc/ld.so.cache", helper, process.execPath])
			if (existsSync(path)) fsConfig.allowRead.push(literal(realpathSync(path)));
	}
	await SandboxManager.initialize(config);
	if (windows) renewGrant = replacementGrant(policy, fsConfig.allowWrite.map(entry => entry.path));
	if (!windows) {
		const deps = SandboxManager.checkDependencies(config.ripgrep);
		if (deps.errors.length || deps.warnings.length) throw Error([...deps.errors, ...deps.warnings].join("\n"));
	}
}
const children = new Map<number, { signal: AbortController; child?: ChildProcess }>();
let ready: Promise<void> | undefined;
let policy: SandboxPolicy;
function send(reply: Reply) { if (process.connected) process.send!(reply); }
function abort(id: number) {
	const task = children.get(id);
	task?.signal.abort();
	const pid = task?.child?.pid;
	if (!pid) return;
	if (windows) execFile(join(process.env.SystemRoot!, "System32/taskkill.exe"), ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => task?.child?.kill());
	else { try { process.kill(-pid, "SIGKILL"); } catch {} }
}
async function run(id: number, script: string, denyRead: string[]) {
	const task = { signal: new AbortController(), child: undefined as ChildProcess | undefined };
	children.set(id, task);
	let input: string | undefined;
	try {
		if (!ready) throw Error("Missing sandbox policy");
		await ready;
		task.signal.signal.throwIfAborted();
		const env = Object.entries(policy.environment);
		const quote = (v: string) => "'" + v.replaceAll("'", windows ? "''" : "'\\''") + "'";
		// srt-win consumes stdin for its native runner protocol. Stage command text in a broker-owned read-only grant.
		if (windows) {
			input = join(inputs!, randomUUID() + ".ps1");
			await writeFile(input, script, { flag: "wx" });
		}
		const bootstrap = windows ? [
			"$ErrorActionPreference='Stop'", "[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
			// A native launch rejection and a user script may have identical stderr and exit codes.
			// Emit a private protocol byte before executing any part of the script. Never replay a started script.
			"[Console]::OpenStandardOutput().WriteByte(0)",
			...env.map(([k,v]) => "$env:" + k + "=" + quote(v)),
			"$ProgressPreference='SilentlyContinue'", "New-PSDrive -Name World -PSProvider FileSystem -Root ([Environment]::CurrentDirectory) | Out-Null", "Set-Location World:",
			"& ([scriptblock]::Create([IO.File]::ReadAllText(" + quote(input!) + ")))", "if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }",
		].join("; ") : ["exec /usr/bin/env -i", ...env.map(([k,v]) => quote(k + "=" + v)), "/bin/bash --noprofile --norc -s"].join(" ");
		const shell = windows ? { exe: join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"] } : "/bin/bash";
		const command = windows ? Buffer.from(bootstrap, "utf16le").toString("base64") : bootstrap;
		// Windows write roots persist between sessions. Foreign-world denies belong to this command only.
		const restrictions = windows ? { filesystem: { denyRead: denyRead.filter(existsSync).map(literal), denyWrite: [], allowWrite: [] } } : undefined;
		const { argv, env: outer } = await SandboxManager.wrapWithSandboxArgv(command, shell, restrictions, task.signal.signal, policy.cwd);
		for (let attempt = 0; ; attempt++) {
			task.signal.signal.throwIfAborted();
			const child = spawn(argv[0], argv.slice(1), { cwd: policy.cwd, env: outer, detached: !windows, windowsHide: true, stdio: "pipe" });
			task.child = child;
			let started = !windows;
			const earlyErrors: Buffer[] = [];
			function flushErrors() {
				for (const bytes of earlyErrors) send({ id, stream: "stderr", bytes });
				earlyErrors.length = 0;
			}
			child.stdout.on("data", (bytes: Buffer) => {
				if (!started) {
					started = true;
					flushErrors();
					if (bytes[0] === 0) bytes = bytes.subarray(1);
				}
				if (bytes.length) send({ id, stream: "stdout", bytes });
			});
			child.stderr.on("data", (bytes: Buffer) => {
				if (started) send({ id, stream: "stderr", bytes });
				else earlyErrors.push(bytes);
			});
			child.stdin.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") child.kill(); });
			child.stdin.end(windows ? undefined : script);
			const code = await new Promise<number>((res, rej) => { child.once("error", rej); child.once("close", c => res(c ?? 1)); });
			task.child = undefined;
			task.signal.signal.throwIfAborted();
			if (code && !started && attempt === 0 && await renewGrant?.(Buffer.concat(earlyErrors).toString())) continue;
			flushErrors();
			send({ id, exitCode: code });
			break;
		}
	} catch (error) { send({ id, exitCode: 1, error: error instanceof Error ? error.message : String(error) }); }
	finally { if (input) await rm(input, { force: true }); children.delete(id); if (!children.size) SandboxManager.cleanupAfterCommand(); }
}
process.on("message", (m: Request) => {
	if (m.type === "open") {
		if (ready) throw Error("Sandbox already initialized");
		policy = m.policy;
		ready = configure(policy);
		void ready.catch(() => {});
	} else if (m.type === "run") void run(m.id, m.script, m.denyRead);
	else abort(m.id);
});
process.once("disconnect", async () => {
	for (const id of children.keys()) abort(id);
	await ready?.catch(() => {});
	await SandboxManager.reset();
	if (inputs) await rm(inputs, { force: true, recursive: true });
	process.exit();
});
