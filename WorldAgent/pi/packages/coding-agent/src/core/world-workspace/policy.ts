import { type SandboxPolicy } from "@worldsplice/pi-sandbox";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";

const writable = ["game", "assets", "output", "WORLD.md", "AGENTS.md", ".world-env", "scripts", "generators", "snapshots", "node_modules"];
export const workspaceShell = process.platform === "linux" ? "bash" : "powershell";
export function runtimeDirectory(project: string) {
	return join(project, "harness-data/bin/runtimes", "node-" + process.versions.node + "-python-3.13.12-pillow-12.2.0-v1");
}
const profile = () => process.env.WORLDSPLICE_HOME || join(homedir(), ".worldsplice");
export const sandboxWorldIndex = () => join(profile(), "harness-data/sandbox-worlds");

export function worldPolicy(cwd: string, resources: string, project: string): SandboxPolicy {
	const local = join(cwd, ".world-env");
	const skills = join(resources, "WorldAgent/skills");
	const windows = process.platform === "win32";
	const runtime = runtimeDirectory(project);
	const home = profile();
	const index = sandboxWorldIndex();
	const deny = new Set([join(home, "pi"), join(home, "harness-data/worlds"), join(home, "harness-data/libraries"),
		join(project, "pi"), index, join(project, "harness-data/worlds"), join(project, "harness-data/libraries"), join(cwd, ".worldsplice"), join(cwd, ".pi")]);
	if (windows && existsSync(index)) for (const file of readdirSync(index)) {
		if (!/^[a-f0-9]{64}$/.test(file)) continue;
		const other = readFileSync(join(index, file), "utf8");
		if (relative(cwd, other) && existsSync(other)) {
			deny.add(other);
			// A kept SRT write grant is an explicit ACE on this entry. Deny it at the same level.
			for (const grant of writable) deny.add(join(other, grant));
		}
	}
	return {
		cwd, denyRead: [...deny],
		read: [join(cwd, "attachments"), ...(windows ? [runtime] : []), skills, join(resources, "WorldEngine/src/coordinates"), ...["state.md", "state.json", "state.build.json", "state.init.json"].map(name => join(cwd, name))],
		write: writable.map(name => join(cwd, name)),
		replacedFile: { path: join(cwd, "WORLD.md"), receipt: designGrantReceipt(cwd) },
		environment: windows ? { PATH: [runtime, join(runtime, "python"), join(process.env.SystemRoot!, "System32")].join(";"),
			HOME: local, TEMP: join(local, "tmp"), TMP: join(local, "tmp"), WORLDSPLICE_PYTHON_PACKAGES: join(local, "python"),
			PIP_CACHE_DIR: join(local, "cache"), NPM_CONFIG_CACHE: join(local, "cache"), WORLDSPLICE_SKILLS: skills } : { PATH: [join(local, "venv/bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
			HOME: local, TMPDIR: join(local, "tmp"), XDG_CACHE_HOME: join(local, "cache"), LANG: "C.UTF-8", WORLDSPLICE_SKILLS: skills },
	};
}

export const designGrantReceipt = (world: string) => join(world, ".pi", "world-memory", "design-grant");
