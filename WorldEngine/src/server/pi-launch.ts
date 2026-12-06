import {modelEnvironment} from "./model-profile.ts";
import { resources } from "./paths.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { worldRecords } from "../world-library.ts";

const DEFAULT_WEB_ACCESS_EXTENSION = "https://github.com/nicobailon/pi-web-access.git@f5a745af5bf7c81fa55d47bf86c4afa25ac870e8";

const granted = new Set<string>();

// Existing worlds predate the shared skills directory. Grant their own profile
// inherited read/execute rights when the host first launches either Pi client.
function grantReadExecute(directory: string, workspace: string, runner: string) {
  if (process.platform !== "win32" || !existsSync(runner) || !existsSync(directory)) return;
  const profile = createHash("sha256").update(workspace.toLowerCase()).digest("base64url");
  const key = directory + "|" + profile;
  if (granted.has(key)) return;
  if (!lstatSync(directory).isDirectory()) throw Error("Invalid shared module directory");
  const options = { windowsHide: true, encoding: "utf8" as const, timeout: 15000 };
  const sid = execFileSync(runner, ["sid", profile], options).trim();
  if (!/^S-1-15-2(-\d+)+$/.test(sid)) throw Error("Invalid world profile");
  execFileSync(join(process.env.SystemRoot!, "System32/icacls.exe"),
    [directory, "/grant:r", `*${sid}:(OI)(CI)(RX)`], options);
  granted.add(key);
}

/** 集中生成网页聊天和终端共用的 Pi 启动参数、会话目录与工作区环境。 */
export function piLaunch(project: string, workspace: string, env: Record<string, string>) {
  const base = resources(project);
  const bundle = join(base, "WorldAgent", "pi", "packages", "coding-agent", "dist", "bundle");
  const extension = [
    join(base, "web-extension/node_modules/pi-web-access/index.ts"),
    join(base, "WorldEngine/.cache/desktop-vendor/node_modules/pi-web-access/index.ts"),
  ].find(existsSync);
  const skills = join(base, "WorldAgent", "skills");
  const runner = join(project, "harness-data", "bin", "WorkspaceRunner.exe");
  grantSharedModules(project,workspace);
  const sessions = join(worldRecords(project, workspace), "sessions");
  mkdirSync(sessions, { recursive: true });
  const profile = modelEnvironment();
  const agentDir = profile.PI_CODING_AGENT_DIR;
  const npmCache = process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || join(agentDir, "npm-cache");
  // 把工作区内的旧会话复制到共用目录，保留共用目录中已有的版本。
  const old = join(workspace, ".pi", "sessions");
  if (existsSync(old) && lstatSync(old).isDirectory() && lstatSync(join(workspace, ".pi")).isDirectory()) for (const file of readdirSync(old, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const destination = join(sessions, file.name);
    if (!existsSync(destination)) copyFileSync(join(old, file.name), destination, constants.COPYFILE_EXCL);
  }
  // 为网页会话指定当前工作区和执行隔离命令的 Windows 启动器。
  const runtimeEnv = {
    ...env,
    ...profile,
    npm_config_cache: npmCache,
    WORLDSPLICE_WORKSPACE: workspace,
    WORLDSPLICE_RUNNER: runner,
    WORLDSPLICE_SKILLS: skills,
  };
  const runtime = join(worldRecords(project, workspace), "runtime.txt");
  return {
    cliPath: join(bundle, "cli.js"),
    sdkPath: join(bundle, "index.js"),
    cwd: workspace, env: runtimeEnv,
    args: [
      "--no-extensions", "-e", "builtin:worldsplice", "-e", extension ?? DEFAULT_WEB_ACCESS_EXTENSION,
      "-e", join(skills, "web-reference-research", "extension.ts"),
      "--no-mcp", "--no-prompt-templates", "--no-themes",
      "--tools", [
        "read", "write", "edit", "powershell", "ask_user", "world_memory",
        "world_player_view", "world_camera_view", "world_query", "world_physics", "world_restart", "world_patch", "world_reset",
        "save_web_reference", "save_web_video", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content",
      ].join(","),
      "--continue", "--session-dir", sessions,
      "--append-system-prompt",
      "Edit the active world's source in the current workspace. Use world_query for the published revision. " +
        "When the user names a real place OR asks you to find references (including a later answer and fictional locations), read web-reference-research and collect relevant visual sources before proposing a layout. For a new world read the original description in WORLD.md. Use the saved evidence with reference-to-world. For a real landmark, compare the published scene to its source from a matching viewpoint. " +
        "For a new world's opening build, read WORLD.md and use ask_user to confirm any pending requirements before writing or publishing the scene. " +
        "Follow the live session workflow in the world-state skill. Write generated world artifacts under this workspace's output/. " +
        (existsSync(runtime) ? readFileSync(runtime, "utf8") : "No verified Python/Node runtime receipt for this world yet."),
    ],
  };
}

export function grantSharedModules(project:string,workspace:string){
  const runner=join(project,"harness-data/bin/WorkspaceRunner.exe");
  grantReadExecute(join(resources(project),"WorldAgent/skills"),workspace,runner);
  grantReadExecute(join(resources(project),"WorldEngine/src/coordinates"),workspace,runner);
}
