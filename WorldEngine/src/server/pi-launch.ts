import {modelEnvironment} from "./model-profile.ts";
import { resources } from "./paths.ts";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { worldRecords } from "../world-library.ts";

const DEFAULT_WEB_ACCESS_EXTENSION = "https://github.com/nicobailon/pi-web-access.git@f5a745af5bf7c81fa55d47bf86c4afa25ac870e8";

/** 集中生成网页聊天和终端共用的 Pi 启动参数、会话目录与工作区环境。 */
export function piLaunch(project: string, workspace: string, env: Record<string, string>) {
  const base = resources(project);
  const bundle = join(base, "WorldAgent", "pi", "packages", "coding-agent", "dist", "bundle");
  const extension = [
    join(base, "web-extension/node_modules/pi-web-access/index.ts"),
    join(base, "WorldEngine/.cache/desktop-vendor/node_modules/pi-web-access/index.ts"),
  ].find(existsSync);
  const skills = join(base, "WorldAgent", "skills");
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
  // File tools and shell commands share the same workspace runner.
  const runtimeEnv = {
    ...env,
    ...profile,
    npm_config_cache: npmCache,
    WORLDSPLICE_WORKSPACE: workspace,
    WORLDSPLICE_DATA_HOME: project,
    WORLDSPLICE_RESOURCES: base,
    WORLDSPLICE_SKILLS: skills,
  };

  return {
    cliPath: join(bundle, "cli.js"),
    sdkPath: join(bundle, "index.js"),
    cwd: workspace, env: runtimeEnv,
    args: [
      "--no-extensions", "-e", "builtin:worldsplice", "-e", extension ?? DEFAULT_WEB_ACCESS_EXTENSION,
      "-e", join(skills, "web-reference-research", "extension.ts"),
      "--no-mcp", "--no-prompt-templates", "--no-themes",
      "--tools", [
        "read", "write", "edit", process.platform === "linux" ? "bash" : "powershell", "ask_user", "world_memory",
        "world_player_view", "world_camera_view", "world_query", "world_physics", "world_restart", "world_patch", "world_reset",
        "save_web_reference", "save_web_video", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content",
      ].join(","),
      "--continue", "--session-dir", sessions,
      "--append-system-prompt",
      "Edit the active world's source in the current workspace. Use world_query for the published revision. " +
        "When the user names a real place OR asks you to find references (including a later answer and fictional locations), read web-reference-research and collect relevant visual sources before proposing a layout. For a new world read the original description in WORLD.md. Use the saved evidence with reference-to-world. For a real landmark, compare the published scene to its source from a matching viewpoint. " +
        "For a new world's opening build, read WORLD.md and use ask_user to confirm any pending requirements before writing or publishing the scene. " +
        "Follow the live session workflow in the world-state skill. Use node and python for local scripts. Write generated world artifacts in output/.",
    ],
  };
}
