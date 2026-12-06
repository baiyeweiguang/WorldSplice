import { fork, type ChildProcess } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reply, SandboxPolicy } from "./protocol.ts";
export type { SandboxPolicy } from "./protocol.ts";

interface RunOptions {
	onData?: (chunk: Buffer) => void;
	timeout?: number;
	signal?: AbortSignal;
}
type Result = { stdout: Buffer; stderr: string; exitCode: number };
export function openSandbox(policy: SandboxPolicy, currentDenials = () => policy.denyRead) {
	if (!["win32", "linux"].includes(process.platform)) throw Error("Unsupported workspace platform");
	if (![policy.cwd, ...policy.read, ...policy.write, ...policy.denyRead].every(isAbsolute)) throw Error("Expected absolute sandbox paths");
	let owner: ChildProcess | undefined;
	let next = 0;
	let closed = false;
	let ended: Promise<void> | undefined;
	const requests = new Map<number, (reply: Reply) => void>();
	function start() {
		if (closed) throw Error("Sandbox session closed");
		if (owner) return owner;
		const env: NodeJS.ProcessEnv = {};
		// The broker needs its own OS identity. The model provider and Engine tokens stay in Pi.
		for (const name of ["SystemRoot","WINDIR","USERPROFILE","LOCALAPPDATA","APPDATA","ProgramData","ProgramFiles","TEMP","TMP","HOME"])
			if (process.env[name]) env[name] = process.env[name];
		env.PATH = process.platform === "win32" ? process.env.SystemRoot + "\\System32" : "/usr/bin:/bin";
		const child = fork(fileURLToPath(new URL("./worker.js", import.meta.url)), [], {
			cwd: policy.cwd, execArgv: [], env, serialization: "advanced", stdio: ["ignore","ignore","pipe","ipc"],
		});
		ended = new Promise<void>(resolve => child.once("exit", () => resolve()).once("error", () => resolve()));
		let diagnostic = "";
		child.stderr!.on("data", data => { diagnostic = (diagnostic + data.toString()).slice(-4096); });
		child.on("message", message => { const r = message as Reply; requests.get(r.id)?.(r); });
		const failed = (error: Error) => {
			if (owner !== child) return;
			closed = true;
			for (const [id, finish] of requests) finish({ id, exitCode: 1, error: error.message });
		};
		child.on("error", failed);
		child.on("exit", code => failed(Error(diagnostic || "SRT worker exited (" + code + ")")));
		owner = child;
		child.send({ type: "open", policy });
		return child;
	}
	function close() {
		closed = true;
		if (owner?.connected) owner.disconnect();
		return ended ?? Promise.resolve();
	}
	return { close, async run(script: string, options: RunOptions = {}): Promise<Result> {
		options.signal?.throwIfAborted();
		const denyRead = process.platform === "win32" ? currentDenials() : [];
		if (!denyRead.every(isAbsolute)) throw Error("Expected absolute denied paths");
		const worker = start();
		const id = ++next;
		return new Promise((resolve, reject) => {
			const buffers: Buffer[] = [];
			let stderr = "";
			const abort = () => { if (worker.connected) worker.send({ type: "abort", id }); };
			const timer = setTimeout(abort, (options.timeout ?? 120) * 1000);
			options.signal?.addEventListener("abort", abort, { once: true });
			requests.set(id, reply => {
				if ("stream" in reply) {
					if (reply.stream === "stderr") stderr = (stderr + reply.bytes.toString()).slice(-8192);
					else if (!options.onData) buffers.push(reply.bytes);
					options.onData?.(reply.bytes);
					return;
				}
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", abort);
				requests.delete(id);
				if (reply.error) reject(Error(reply.error));
				else resolve({ stdout: Buffer.concat(buffers), stderr, exitCode: reply.exitCode });
			});
			worker.send({ type: "run", id, script, denyRead });
		});
	}};
}
