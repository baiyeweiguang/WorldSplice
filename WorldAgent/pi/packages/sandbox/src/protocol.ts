export interface SandboxPolicy {
	cwd: string;
	read: string[];
	write: string[];
	/** A host-owned receipt identifies the file committed by an atomic replacement. */
	replacedFile?: { path: string; receipt: string };
	denyRead: string[];
	environment: Record<string, string>;
}
export type Request = { type: "open"; policy: SandboxPolicy } | { type: "run"; id: number; script: string; denyRead: string[] }
	| { type: "abort"; id: number };
export type Reply = { id: number; stream: "stdout" | "stderr"; bytes: Buffer }
	| { id: number; exitCode: number; error?: string };
