import { build } from "esbuild";
import ts from "typescript";
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { sha256, writeJson } from "../cli/files.ts";
import { expandAssetAdds, publishModel, freezeBytes } from "./assets.ts";
import { entitySchema, worldSchema, type WorldState } from "./state.ts";
import { prepareModuleVM, runModule } from "./module-vm.ts";
import { behaviorOptions, playerBinding } from "./game-contract.ts";

type Published = NonNullable<WorldState["modules"]>[number];
const entryPattern = /^(?:(?:scripts|game)\/(?:modules|behaviors)\/[a-zA-Z0-9_/-]+|game\/(?:client|simulation))\.ts$/;
export const modulePaths = z.array(z.string().regex(entryPattern)).min(1).max(48);
const sdkName = "@worldsplice/sdk";
const addons:Record<string,string> = {
  "three/addons/loaders/GLTFLoader.js":"GLTFLoader",
  "three/addons/utils/SkeletonUtils.js":"SkeletonUtils",
  "three/addons/utils/BufferGeometryUtils.js":"BufferGeometryUtils",
};
function clientImport(entry:string,name:string,packages:ReadonlySet<string>=new Set()) {
  return entry==="game/client.ts" && (name==="three" || name==="@worldsplice/client" || Object.hasOwn(addons,name) || packages.has(name));
}
const clientTypes=await readFile(new URL("./client-sdk.d.ts",import.meta.url),"utf8");
const sdkTypes = await readFile(new URL("./module-sdk.d.ts", import.meta.url), "utf8");
const hash = (text: string) => sha256(Buffer.from(text));
const identifier = entitySchema.shape.id;
const runtimeConfig = z.strictObject({
  packages:z.array(z.string().regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/)).default([]),
  files:z.record(identifier,z.string()).default({}),
  libraries:z.record(identifier,z.string()).default({}),
  models: z.array(identifier).max(256).default([]),
});

async function readRuntimeConfig(root:string) {
  const manifest=join(root,"game","runtime.json");
  try {
    if(!(await lstat(manifest)).isFile() || !(await realpath(manifest)).startsWith(root+sep))
      throw Error("Invalid runtime manifest");
    return runtimeConfig.parse(JSON.parse(await readFile(manifest,"utf8")));
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
    return runtimeConfig.parse({});
  }
}
const outputSchema = z.object({ id: identifier, player: playerBinding.optional(), entities: z.array(z.object({ key: identifier, entity: z.record(z.string(), z.unknown()) })).max(4096) });
const behaviorSchema = z.object({ id: identifier, stateVersion: z.int().nonnegative(), ticks: z.boolean(), ...behaviorOptions });

function sourcePath(importer: string, specifier: string): string {
  if (!specifier.startsWith(".")) throw new Error("Unsupported world import: " + specifier);
  const path = posix.normalize(posix.join(posix.dirname(importer), specifier));
  return /\.[jt]s$/.test(path) ? path : path + ".ts";
}

async function readSource(root: string, name: string) {
  if (!/^(?:scripts|game)\/(?:[\w-]+\/)*[\w-]+\.[jt]s$/.test(name)) throw new Error("Invalid world source: " + name);
  const path = await realpath(join(root, name));
  if (!path.startsWith(root + sep) || (await stat(path)).size > 256 * 1024) throw new Error("Invalid source file: " + name);
  return readFile(path, "utf8");
}

function checkTypes(entry: string, sources: Map<string, string>,packages:Set<string>,root:string) {
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true,
    noEmit: true, allowJs:entry === "game/client.ts", types: [], lib: entry === "game/client.ts" ? ["lib.es2022.d.ts","lib.dom.d.ts","lib.dom.iterable.d.ts"] : ["lib.es2022.d.ts"], skipLibCheck: true, allowImportingTsExtensions: true };
  const host = ts.createCompilerHost(options);
  const libDir = dirname(resolve(ts.getDefaultLibFilePath(options)));
  const read = host.readFile;
  const threeTypes = fileURLToPath(new URL("../../node_modules/@types/three/",import.meta.url));
  host.readFile = name => {
    if(resolve(name).startsWith(join(root,"game","node_modules")+sep) && /\.d\.[cm]?ts$/.test(name))return read(name);
    if (entry === "game/client.ts" && resolve(name).startsWith(resolve(threeTypes)+sep) && name.endsWith(".d.ts")) return read(name);
    if (name === "/client.d.ts") return clientTypes;
    if (name === "/sdk.d.ts") return sdkTypes;
    if (name.startsWith("/world/")) return sources.get(name.slice(7));
    if (dirname(resolve(name)) === libDir && /^lib\.[\w.]+\.d\.ts$/.test(posix.basename(name.replaceAll("\\", "/")))) return read(name);
  };
  host.fileExists = name => host.readFile(name) !== undefined;
  host.getSourceFile = (name, target) => {
    const data = host.readFile(name);
    return data === undefined ? undefined : ts.createSourceFile(name, data, target);
  };
  host.resolveModuleNames = (names, from) => names.map(name => {
    if(packages.has(name) || resolve(from).startsWith(join(root,"game","node_modules")+sep))return ts.resolveModuleName(name,from.startsWith("/world/")?join(root,from.slice(7)):from,{...options,moduleResolution:ts.ModuleResolutionKind.Bundler},ts.sys).resolvedModule;
    if(entry==="game/client.ts" && name==="@worldsplice/client")return {resolvedFileName:"/client.d.ts",extension:ts.Extension.Dts};
    if (clientImport(entry,name)) return {resolvedFileName:join(threeTypes,name==="three" ? "index.d.ts" : name.replace("three/addons/","examples/jsm/").replace(/\.js$/,".d.ts")),extension:ts.Extension.Dts};
    if (resolve(from).startsWith(resolve(threeTypes)+sep)) return ts.resolveModuleName(name,from,options,ts.sys).resolvedModule;
    if (name === sdkName) return { resolvedFileName: "/sdk.d.ts", extension: ts.Extension.Dts };
    const path = sourcePath(from.slice(7), name);
    return sources.has(path) ? { resolvedFileName: "/world/" + path, extension: path.endsWith(".js") ? ts.Extension.Js : ts.Extension.Ts } : undefined;
  });
  const program = ts.createProgram(["/world/" + entry], options, host);
  const errors = ts.getPreEmitDiagnostics(program);
  if (errors.length) throw new Error(ts.formatDiagnostics(errors.slice(0, 6), host));
}

async function compile(entry: string, load: (path: string) => Promise<string>,root:string,packages:Set<string>) {
  const sources = new Map<string, string>();
  // esbuild drops type-only imports. Include them in type checking and version identity.
  const pending = [entry];
  while (pending.length) {
    const path = pending.pop()!;
    if (sources.has(path)) continue;
    if (sources.size >= 64) throw new Error("Too many module dependencies");
    const contents = await load(path);
    sources.set(path, contents);
    for (const ref of ts.preProcessFile(contents).importedFiles) {
      if (ref.fileName !== sdkName && !clientImport(entry,ref.fileName,packages)) pending.push(sourcePath(path, ref.fileName));
    }
  }
  const result = await build({ entryPoints: [entry], bundle: true, write: false, format: "iife",
    globalName: "worldModule", target: "es2022", minifyWhitespace:entry==="game/client.ts", platform: "neutral", logLevel: "silent", tsconfigRaw: {},
    plugins: [{ name: "world-sources", setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => ({
        path: args.kind === "entry-point" ? entry : args.path === sdkName || clientImport(entry,args.path,packages) ? args.path : sourcePath(args.importer, args.path),
        namespace: "world",
      }));
      builder.onLoad({ filter: /.*/, namespace: "world" }, async args => {
        if(packages.has(args.path))return {contents:"module.exports=globalThis.worldLibraries["+JSON.stringify(args.path)+"]"};
        if(args.path==="@worldsplice/client")return {contents:"export {}"};
        if (args.path === "three") return {contents:"module.exports = globalThis.THREE"};
        if (Object.hasOwn(addons,args.path)) return {contents:"module.exports = globalThis.worldAddons."+addons[args.path]};
        if (args.path === sdkName) return { contents: "export const defineWorldModule=x=>x, defineBehavior=x=>x" };
        const contents = sources.get(args.path);
        if (contents === undefined) throw new Error("Undeclared module dependency: " + args.path);
        return { contents, loader: "ts" };
      });
    } }] });
  checkTypes(entry,sources,packages,root);
  const code = result.outputFiles[0].text;
  if (code.length > 262144) throw new Error(entry + ": compiled module exceeds 256 KiB");
  const files = Object.fromEntries([...sources].sort(([a], [b]) => a.localeCompare(b)));
  const archive = { sdk: hash(entry==="game/client.ts"?sdkTypes+clientTypes:sdkTypes), entry, files, code };
  return { code, archive, version: hash(JSON.stringify(archive)), sources: Object.fromEntries(Object.entries(files).map(([k,v]) => [k,hash(v)])) };
}

export async function moduleStatus(workspace: string, modules: Published[], id?: string) {
  const root = await realpath(workspace);
  return Promise.all(modules.filter(m => !id || m.id === id).map(async m => {
    const changed = await Promise.all(Object.entries(m.sources).map(async ([path, digest]) =>
      await readSource(root, path).then(text => hash(text) !== digest, () => true)));
    return { id: m.id, entry: m.entry, version: m.version, entities: m.entities.length, dirty: changed.includes(true) };
  }));
}

/** Construct an immutable candidate using the selected drafts and their frozen dependency graphs. */
export async function buildWorldModules(workspace: string, before: WorldState, paths: string[]) {
  const requested = new Set(modulePaths.parse(paths));
  const root = await realpath(workspace);
  const config=await readRuntimeConfig(root);
  const packages=new Set(config.packages);
  const frozen = new Map<string, Promise<string>>();
  const loadDraft = (path: string) => {
    if (!frozen.has(path)) frozen.set(path, readSource(root, path));
    return frozen.get(path)!;
  };
  if([...requested].some(path=>path!=="game/client.ts") || before.modules?.some(m=>m.entry!=="game/client.ts"))await prepareModuleVM();
  const directory = join(root, ".worldsplice", "modules");
  await mkdir(directory, { recursive: true });
  if (await realpath(directory) !== directory) throw new Error("Invalid module archive directory");
  const old = before.modules ?? [];
  const built = new Map<string, Awaited<ReturnType<typeof compile>>>();
  for (const path of requested) built.set(path, await compile(path,loadDraft,root,packages));
  const shared = new Map([...built.values()].flatMap(m => Object.entries(m.archive.files)));
  for (const m of old) {
    if (built.has(m.entry) || !Object.entries(m.sources).some(([p,h]) => shared.has(p) && hash(shared.get(p)!) !== h)) continue;
    const prior = JSON.parse(await readFile(join(directory, m.version + ".json"), "utf8"));
    if (hash(JSON.stringify(prior)) !== m.version) throw new Error("Damaged module archive: " + m.id);
    built.set(m.entry, await compile(m.entry, async p => {
      const value = shared.get(p) ?? (Object.hasOwn(prior.files, p) ? prior.files[p] : undefined);
      if (typeof value !== "string") throw new Error("Missing frozen dependency: " + p);
      return value;
    },root,packages));
  }
  const replaced = (m:Published) => built.has(m.entry) || (m.entry.startsWith("scripts/") && built.has("game/"+m.entry.slice(8)));
  const modules = old.filter(m => !replaced(m));
  const replacedIds = new Set(old.filter(replaced).flatMap(m => m.entities));
  const entities = before.entities.filter(e => !replacedIds.has(e.id));
  const geometry = { ...before.geometry };
  const assets = new Map<string, Promise<string>>();
  for (const [entry, bundle] of built) {
    const published = { entry, version: bundle.version, sources: bundle.sources, entities: [] as string[] };
    if (entry === "game/client.ts" || entry === "game/simulation.ts") {
      const role = entry === "game/client.ts" ? "client" : "simulation";
      if (role === "simulation") runModule(bundle.code,entry,'if(typeof mod.step!=="function") throw Error("Expected simulation.step"); return true');
      modules.push({...published,id:"game-"+role,plugin:{role,code:bundle.code}});
    } else if (entry.split("/")[1] === "behaviors") {
      const definition = behaviorSchema.parse(runModule(bundle.code, entry,
        'if(![mod.onEvent,mod.onTick,mod.onHit,mod.onAction].some(f=>typeof f==="function")) throw Error("Expected a behavior handler"); return {...mod,ticks:typeof mod.onTick==="function"}'));
      const { id, ...behavior } = definition;
      modules.push({ ...published, id, behavior: { ...behavior, code: bundle.code } });
    } else {
      const { id, player, entities: declarations } = outputSchema.parse(runModule(bundle.code, entry,
        'const entities=[]; let player; const result=mod.build({player(binding){if(player) throw Error("Duplicate player binding"); player=binding},entity(key,entity){if(entities.length>=4096) throw Error("Entity limit"); entities.push({key,entity})}}); if(result!==undefined) throw Error("build must be synchronous"); return {id:mod.id,entities,player}', 500));
      const operations = declarations.map(({ key, entity }) => ({ type: "add", entity: { ...entity, id: id + "_" + key } }));
      for (const raw of await expandAssetAdds(root, operations)) {
        const e = entitySchema.parse((raw as { entity: unknown }).entity);
        if (e.shape.type === "mesh") {
          const digest = hash(JSON.stringify(e.shape));
          geometry[digest] ??= e.shape;
          e.shape = { type: "meshRef", hash: digest };
        }
        if (e.assetId) {
          if (!assets.has(e.assetId)) assets.set(e.assetId, publishModel(root, e.assetId));
          e.assetVersion = await assets.get(e.assetId)!;
        }
        published.entities.push(e.id);
        entities.push(e);
      }
      modules.push({ ...published, id, player });
    }
    await writeJson(join(directory, bundle.version + ".json"), bundle.archive);
  }
  let resources=before.resources, release=before.release;
  if(requested.has("game/client.ts")) {
    const freeze=async (files:Record<string,string>)=>Object.fromEntries(await Promise.all(
      Object.entries(files).map(async ([id,name])=>{
        const path=await realpath(resolve(root,"game",name));
        if(!path.startsWith(join(root,"game")+sep) || !(await stat(path)).isFile() || (await stat(path)).size>64*1024*1024)
          throw Error("Invalid packaged resource: "+name);
        return [id,await freezeBytes(root,await readFile(path))];
      })));
    if(config.models.some(id=>Object.hasOwn(config.files,id)))throw Error("Duplicate resource ID");
    resources={...Object.fromEntries(await Promise.all(config.models.map(async id=>[id,await publishModel(root,id)]))),...await freeze(config.files)};
    const libraries=await freeze(config.libraries);
    if(packages.size){
      const directory=join(root,"game");
      const lock=JSON.parse(await readFile(join(directory,"package-lock.json"),"utf8"));
      for(const name of packages){
        if(name==="three" || Object.hasOwn(libraries,name))throw Error("Duplicate or reserved world library: "+name);
        const packageDir=join(directory,"node_modules",name);
        const installed=JSON.parse(await readFile(join(packageDir,"package.json"),"utf8"));
        const locked=lock.packages?.["node_modules/"+name];
        if(!locked || !locked.integrity || locked.version!==installed.version)throw Error("Install the locked world dependency: "+name);
        const result=await build({absWorkingDir:directory,tsconfigRaw:{},stdin:{contents:"export * from "+JSON.stringify(name)+";import * as pkg from "+JSON.stringify(name)+";export default pkg.default;",resolveDir:directory},
          bundle:true,write:false,format:"iife",globalName:"worldLibrary",platform:"browser",target:"es2022",logLevel:"silent",
          plugins:[{name:"shared-three",setup(b){b.onResolve({filter:/^three$/},()=>({path:"three",namespace:"host"}));
            b.onLoad({filter:/.*/,namespace:"host"},()=>({contents:"module.exports=globalThis.THREE"}));}}]});
        libraries[name]=await freezeBytes(root,Buffer.from(result.outputFiles[0].contents));
      }
    }
    release={sdk:1,entry:hash(built.get("game/client.ts")!.code),libraries};
  }
  const used = new Set(entities.flatMap(e => e.shape.type === "meshRef" ? [e.shape.hash] : []));
  return worldSchema.parse({ ...before, release, resources, physicsOrigin: undefined, schemaVersion: 3,
    geometry: Object.fromEntries(Object.entries(geometry).filter(([key]) => used.has(key))),
    revision: before.revision + 1, modules, entities });
}

