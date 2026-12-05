import { app, vendor, output, executable, runtime } from "./desktop-paths.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { Resvg } from "@resvg/resvg-js";
const require = createRequire(import.meta.url);
if (process.platform !== "win32" || process.arch !== "x64" || !process.version.startsWith("v24."))
  throw Error("Requires Windows x64 and Node 24");
process.chdir(path.resolve(import.meta.dirname, ".."));
if (process.env.WORLDSPLICE_TEST_PACKAGE) throw Error("Unset WORLDSPLICE_TEST_PACKAGE when packaging");
const electron = require("electron");
const version = require("../package.json").version;
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, dereference: true });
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
      directories: { app: ".", output },
      win: { icon: path.resolve(app, "icon.png") },
    },
    targets: Platform.WINDOWS.createTarget("dir"),
    publish: "never",
  });
  const dest = runtime,
    pi = "WorldAgent/pi",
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
      "WorldEngine/native",
      "WorldGame",
      "WorldAgent/skills",
    ],
    { encoding: "utf8" },
  ).split("\0");
  for (const f of new Set(sources))
    if (f && fs.existsSync("../" + f) && !f.startsWith("WorldEngine/src/desktop/") && !f.includes("/test/"))
      include(f);
  for (const f of [
    pi + "/LICENSE",
    "WorldEngine/package.json",
    "WorldEngine/dist",
    agent + "/package.json",
    agent + "/dist/bundle",
    agent + "/dist/modes/interactive/theme",
    agent + "/dist/modes/interactive/assets",
    agent + "/dist/core/export-html",
  ])
    include(f);
  copy(process.execPath, dest + "/node.exe");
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
      copy(found, path.join(dest, base, path.relative(root, found)));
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
  modules(pi, ["jiti", "typescript", "@silvia-odwyer/photon-node"]);
  modules(skill, Object.keys(require("../../" + skill + "/package.json").dependencies));
  execFileSync(path.resolve(dest, "node.exe"), [
    path.resolve(dest, "WorldEngine/src/cli/world.ts"),
    "init",
    "--id",
    "falling-ball",
    "--world",
    path.resolve(dest, "sample"),
    "--template",
    "falling-ball",
  ]);
  console.log("Ready", executable);
}
