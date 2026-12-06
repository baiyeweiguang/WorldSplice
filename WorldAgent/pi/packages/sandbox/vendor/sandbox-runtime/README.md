# Vendored Anthropic Sandbox Runtime

WorldSplice builds this copy of [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime/tree/v0.0.83) as a local Pi workspace. `UPSTREAM.json` records the release, source revision, and SHA-256 hashes of the corresponding published native helpers. The Apache 2.0 license is in `LICENSE`.

The TypeScript library is in `src/`. The native sources and upstream build scripts are in `vendor/`. On the target platform, run the corresponding upstream command from this directory to rebuild a helper.

| Helper | Build command |
| --- | --- |
| Windows runner | `bun vendor/srt-win/build.ts` (Rust) |
| Linux seccomp helper | `bun vendor/seccomp/build.ts` (GCC and libseccomp) |
| Java proxy agent | `bun vendor/java-proxy-agent/build.ts` (JDK) |

When updating the snapshot, review the upstream changes and local patch, then update the artifact provenance and checksums. The Pi sandbox build checks all three artifacts before compiling the library.

**Local patch.** On Windows a reserved loopback port can return `EACCES`. The proxy retries the next port within the range installed in WFP. The change is in `src/sandbox/listen-in-range.ts`.
