import { getWindowsSandboxUserStatusAsync, grantWindowsAclPersistent, resolveSrtWin, VENDORED_SRT_WIN_EXE } from "@anthropic-ai/sandbox-runtime";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, relative, toNamespacedPath } from "node:path";
import type { SandboxPolicy } from "./protocol.ts";

/** Called only for a native rejection before the workspace script started. */
export function replacementGrant(policy: SandboxPolicy, writeRoots: string[]) {
	const file = policy.replacedFile;
	if (!file || !writeRoots.includes(file.path) || relative(dirname(file.path), policy.cwd) !== "") return;
	const canonical = toNamespacedPath(file.path).toLowerCase();
	const diagnostic = `write root '${canonical}' has no persistent grant recorded for it`;
	let pending: Promise<boolean> | undefined;

	async function renew(path: string, receipt: string) {
		for (const name of [receipt, path]) {
			const info = await lstat(name);
			if (!info.isFile() || info.nlink !== 1 || relative(await realpath(name), name) !== "") return false;
		}
		const expected = (await readFile(receipt, "utf8")).split("\n");
		const srtWin = resolveSrtWin({ path: VENDORED_SRT_WIN_EXE });
		const { sid } = await getWindowsSandboxUserStatusAsync({ srtWin });
		if (!sid) throw Error("Missing Windows sandbox identity");
		const info = await lstat(path, { bigint: true });
		if (!info.isFile() || info.nlink !== 1n || !expected.includes(`${info.dev}:${info.ino}`)) return false;
		await grantWindowsAclPersistent({ srtWin, sandboxUserSid: sid, read: [], write: [path], denyRead: [], denyWrite: [] });
		return true;
	}

	return (stderr: string) => {
		if (!stderr.toLowerCase().includes(diagnostic)) return false;
		pending ??= renew(file.path, file.receipt).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		}).finally(() => { pending = undefined; });
		return pending;
	};
}
