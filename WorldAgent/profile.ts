import { join } from "node:path";

/** Shared Pi tool loadout for WorldAgent chat and terminal sessions. */
export function worldAgentArgs(skills: string, sessions: string, webExtension: string) {
  return [
    "--no-extensions", "-e", "builtin:worldsplice", "-e", webExtension,
    "-e", join(skills, "web-reference-research", "extension.ts"),
    "-e", join(skills, "reference-to-world", "extension.ts"),
    "--no-mcp", "--no-prompt-templates", "--no-themes",
    "--tools", [
      "read", "write", "edit", process.platform === "linux" ? "bash" : "powershell", "ask_user", "world_memory",
      "world_player_view", "world_camera_view", "world_query", "world_physics", "world_restart", "world_patch", "world_reset",
      "prepare_observations", "save_web_reference", "save_web_video", "web_enable", "web_search", "source_check", "fetch_content", "get_search_content",
    ].join(","),
    "--continue", "--session-dir", sessions,
    "--append-system-prompt",
    "Edit the active world's source in the current workspace. Use world_query for the published revision. " +
      "When the user names a real place OR asks you to find references (including a later answer and fictional locations), read web-reference-research and collect relevant visual sources before proposing a layout. For a new world read the original description in WORLD.md. Use saved visual evidence when modeling. For a real landmark, compare the published scene to its source from a matching viewpoint. " +
      "For a new world's opening build, read WORLD.md and use ask_user to confirm any pending requirements before writing or publishing the scene. " +
      "Follow the live session workflow in the world-state skill. Use node and python for local scripts. Write generated world artifacts in output/.",
  ];
}
