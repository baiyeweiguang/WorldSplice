import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";

let loading: Promise<QuickJSWASMModule> | undefined;
let engine: QuickJSWASMModule | undefined;

export async function prepareModuleVM(wasmBinary: ArrayBuffer) {
  loading ??= newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC,{wasmModule:await WebAssembly.compile(wasmBinary)}));
  try { engine = await loading; } catch (error) { loading = undefined; throw error; }
}

/** Each invocation gets a fresh JS heap. Only serialized data crosses the boundary. */
export function runModule(code: string, entry: string, invocation: string, maxInterruptChecks = 80,
  query?: (args: unknown) => unknown): unknown {
  if (!engine) throw new Error("World module VM has not been prepared");
  const vm = engine.newContext();
  let checks = 0;
  vm.runtime.setMemoryLimit(24 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  // Budget interpreter work, not wall time: replay must not depend on host scheduling.
  vm.runtime.setInterruptHandler(() => ++checks > maxInterruptChecks);
  try {
    if (query) {
      const fn = vm.newFunction("worldQuery", input => vm.newString(JSON.stringify(query(JSON.parse(vm.getString(input))) ?? null)));
      vm.setProp(vm.global,"worldQuery",fn);
      fn.dispose();
    }
    const source = `globalThis.Date = undefined;
      Math.random = () => { throw Error("Use a seeded generator") };
      const serialize = JSON.stringify;
      ${code}
      ;const output = (() => { const mod = worldModule.default; ${invocation} })();
      if (output && typeof output.then === "function") throw Error("World hooks must be synchronous");
      serialize(output)`;
    const result = vm.evalCode(source, entry, { type: "global" });
    if (result.error) {
      try { throw new Error(entry + ": " + vm.getString(result.error)); }
      finally { result.error.dispose(); }
    }
    try {
      if (vm.typeof(result.value) !== "string") throw new Error(entry + ": expected serializable output");
      const json = vm.getString(result.value);
      if (json.length > 4 * 1024 * 1024) throw new Error(entry + ": module output exceeds 4 MiB");
      return JSON.parse(json);
    } finally { result.value.dispose(); }
  } finally { vm.dispose(); }
}
