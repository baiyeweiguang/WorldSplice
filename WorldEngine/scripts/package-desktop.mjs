import { app, vendor, output, executable } from "./desktop-paths.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { Resvg } from "@resvg/resvg-js";
const require = createRequire(import.meta.url);
const linux = process.platform === "linux";
if ((!linux && process.platform !== "win32") || process.arch !== "x64" || !process.version.startsWith("v24."))
  throw Error("Requires Windows or Ubuntu x64 and Node 24");
if (process.argv.includes("--deb") && !linux) throw Error("Build the Ubuntu package on Ubuntu x64");
process.chdir(path.resolve(import.meta.dirname, ".."));
if (process.env.WORLDSPLICE_TEST_PACKAGE) throw Error("Unset WORLDSPLICE_TEST_PACKAGE when packaging");
const electron = require("electron");
const version = require("../package.json").version;
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    dereference: true,
    filter: (source) => !/^\.env(?:\.|$)|~$/.test(path.basename(source)),
  });
}
await build({
  entryPoints: ["src/desktop/main.ts"],
  outfile: app + "/main.cjs",
  bundle: true,
  platform: "node",
  external: ["electron"],
});
fs.writeFileSync(
  app + "/package.json",
  JSON.stringify({
    name: "worldsplice",
    version,
    main: "main.cjs",
    description: "WorldSplice workspace",
    homepage: "https://github.com/baiyeweiguang/WorldSplice",
    author: "WorldSplice",
  }),
);
await build({
  entryPoints: ["src/desktop/preload.ts"],
  outfile: app + "/preload.cjs",
  bundle: true,
  platform: "node",
  external: ["electron"],
});
await build({
  entryPoints: ["src/desktop/Projects.tsx"],
  outfile: app + "/projects.js",
  bundle: true,
  platform: "browser",
  minify: true,
  jsx: "automatic",
});
copy("src/desktop/projects.html", app + "/projects.html");
copy("src/desktop/startup.html", app + "/startup.html");
copy("src/browser/public/worldsplice.svg", app + "/worldsplice.svg");
fs.writeFileSync(
  app + "/icon.png",
  new Resvg(fs.readFileSync(app + "/worldsplice.svg"), { fitTo: { mode: "width", value: 256 } })
    .render()
    .asPng(),
);
if (process.argv.includes("--dev")) {
  const child = spawn(electron, [app], {
    env: { ...process.env, WORLDSPLICE_DEV_NODE: process.execPath },
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  for (const f of ["package.json", "package-lock.json"]) copy("scripts/web-extension/" + f, vendor + "/" + f);
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "ci",
      "--prefix",
      vendor,
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
    ],
    { stdio: "inherit" },
  );
  const { build: pack, Platform } = require("electron-builder");
  await pack({
    projectDir: path.resolve(app),
    config: {
      extends: path.resolve("electron-builder.yml"),
      electronVersion: require("electron/package.json").version,
      electronDist: path.resolve("node_modules/electron/dist"),
      directories: { app: ".", output: process.env.WORLDSPLICE_BUILD_OUTPUT || output },
      win: { icon: path.resolve(app, "icon.png") },
      linux: { executableName: "worldsplice", icon: path.resolve(app, "icon.png"), category: "Development" },
      afterPack: ({ appOutDir }) => assembleRuntime(path.join(appOutDir, "resources/runtime")),
    },
    targets: linux ? Platform.LINUX.createTarget(process.argv.includes("--deb") ? "deb" : "dir") : Platform.WINDOWS.createTarget("dir"),
    publish: "never",
  });
  console.log("Ready", process.env.WORLDSPLICE_BUILD_OUTPUT || executable);
}

async function assembleRuntime(dest) {
  const pi = "WorldAgent/pi",
    agent = pi + "/packages/coding-agent",
    skill = "WorldAgent/skills/reference-to-world";
  const include = (f) => copy("../" + f, dest + "/" + f);
  const sources = execFileSync(
    "git",
    [
      "-C",
      "..",
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "WorldEngine/src",
      "WorldEngine/examples",
      "WorldAgent/pi/packages/coding-agent/resources/toolchains",
      "WorldGame",
      "WorldAgent/skills",
    ],
    { encoding: "utf8" },
  ).split("\0");
  for (const f of new Set(sources))
    if (f && fs.existsSync("../" + f) && !f.startsWith("WorldEngine/src/desktop/") && !f.includes("/test/"))
      include(f);
  for (const f of [
    "WorldAgent/profile.ts",
    pi + "/LICENSE",
    "WorldEngine/package.json",
    "WorldEngine/dist",
    agent + "/package.json",
    agent + "/dist/bundle",
    agent + "/dist/modes/interactive/theme",
    agent + "/dist/modes/interactive/assets",
    agent + "/dist/core/export-html",
    pi + "/packages/mcp/package.json",
    pi + "/packages/mcp/dist",
  ])
    include(f);
  const node = path.join(dest, linux ? "node" : "node.exe");
  copy(process.execPath, node);
  if (linux) {
    const license = path.join(dest, "NODE-LICENSE.txt");
    const bundledLicense = path.resolve(path.dirname(process.execPath), "../LICENSE");
    if (fs.existsSync(bundledLicense)) copy(bundledLicense, license);
    else {
      const response = await fetch("https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE", {
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error("Could not retrieve the Node license: " + response.status);
      fs.writeFileSync(license, await response.text());
    }
  }
  copy(vendor + "/node_modules", dest + "/web-extension/node_modules");
  // Preserve installed dependency layout including native, platform-specific optional packages.
  function modules(base, names) {
    const seen = new Set(),
      root = path.resolve("..", base);
    function visit(dir, name, optional = false) {
      let found;
      for (let d = dir; d.startsWith(root); d = path.dirname(d)) {
        const candidate = path.join(d, "node_modules", name);
        if (fs.existsSync(path.join(candidate, "package.json"))) {
          found = candidate;
          break;
        }
      }
      if (!found) {
        if (optional) return;
        throw Error("Missing " + base + " dependency " + name);
      }
      if (seen.has(found)) return;
      seen.add(found);
      const moduleDest = path.join(dest, base, path.relative(root, found));
      if (name === "@worldsplice/pi-sandbox" || name === "@anthropic-ai/sandbox-runtime") {
        const entries = name === "@worldsplice/pi-sandbox" ? ["package.json", "dist/index.js", "dist/protocol.js", "dist/worker.js", "dist/windows-grant.js"] : ["package.json", "dist"];
        for (const entry of entries) copy(path.join(found, entry), path.join(moduleDest, entry));
        if (name === "@anthropic-ai/sandbox-runtime") {
          const helper = linux ? "vendor/seccomp/x64/apply-seccomp" : "vendor/srt-win/x64/srt-win.exe";
          for (const entry of ["LICENSE", "UPSTREAM.json", helper]) copy(path.join(found, entry), path.join(moduleDest, entry));
          if (linux) fs.chmodSync(path.join(moduleDest, helper), 0o755);
        }
      } else copy(found, moduleDest);
      const pkg = require(path.join(found, "package.json"));
      for (const child of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }))
        visit(found, child, child in (pkg.optionalDependencies ?? {}));
    }
    for (const name of names) visit(root, name);
  }
  modules("WorldEngine", [
    ...Object.keys(require("../package.json").dependencies),
    "vite",
    "playwright-core",
    "typescript",
  ]);
  modules(pi, ["@worldsplice/pi-sandbox", "jiti", "typescript", "@silvia-odwyer/photon-node", "cross-spawn"]);
  modules(skill, Object.keys(require("../../" + skill + "/package.json").dependencies));
  execFileSync(node, [
    path.resolve(dest, "WorldEngine/src/cli/world.ts"),
    "init",
    "--id",
    "falling-ball",
    "--world",
    path.resolve(dest, "sample"),
    "--template",
    "falling-ball",
  ]);
}
