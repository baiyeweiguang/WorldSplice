import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readJson, writeJson } from "../cli/files.ts";
import { acquireFileLock, acquireWorldLock, isLockBusy } from "../cli/world-lock.ts";
import { expandAssetAdds, publishModel } from "./assets.ts";
import { buildWorldModules, modulePaths } from "./module-build.ts";
import { archiveRelease, readArchivedRelease } from "./releases.ts";
import { legacyStateName, pendingRevisionName, readRevisions, revisionFile, revisionsSchema, type Revisions } from "./revisions.ts";
import { applyWorldPatch, verifyGeometry, worldSchema, type WorldState } from "./state.ts";

const revision = z.int().nonnegative();
const requestSchema = z.strictObject({
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  baseRevision: revision,
  operations: z.array(z.unknown()).min(1).optional(),
  action: z.enum(["undo", "redo"]).optional(),
  modules: modulePaths.optional(),
}).refine(request => [request.operations, request.action, request.modules].filter(Boolean).length === 1,
  "Choose operations, action or modules");
const receiptFields = { patchId: z.uuid(), request: requestSchema };
const patchRecordSchema = z.object({ ...receiptFields, revision });
const legacyRecordSchema = z.object({
  ...receiptFields,
  before: worldSchema,
  after: worldSchema,
  undo: z.array(z.uuid()),
  redo: z.array(z.uuid()),
});
const pendingSchema = z.strictObject({
  baseRevision: revision.nullable(),
  revisions: revisionsSchema,
  state: worldSchema,
  patch: patchRecordSchema.optional(),
}).refine(({ baseRevision, revisions, state, patch }) =>
  state.revision === revisions.head &&
  (baseRevision === null ? !patch && revisions.undo.length === 0 && revisions.redo.length === 0
    : state.revision === baseRevision + 1 && patch?.revision === state.revision && patch.request.baseRevision === baseRevision),
  "Invalid pending world revision");

type PendingRevision = z.infer<typeof pendingSchema>;
type PatchRecord = z.infer<typeof patchRecordSchema>;
type Publication = { receipt: { status: "pending" | "committed"; patchId: string; revision: number }; state?: WorldState };

async function readOptionalJson(file: string): Promise<unknown> {
  try { return await readJson(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Single writer for release archives, the revision index, and publication receipts. */
export class WorldPublisher {
  readonly workspace: string;
  private readonly history: string;
  private readonly indexFile: string;
  private readonly pendingFile: string;
  private readonly legacyFile: string;

  constructor(workspace: string, history: string) {
    this.workspace = workspace;
    this.history = history;
    this.indexFile = revisionFile(workspace);
    this.pendingFile = join(dirname(this.indexFile), pendingRevisionName);
    this.legacyFile = join(workspace, legacyStateName);
  }

  async current(): Promise<WorldState> {
    if (existsSync(this.pendingFile)) {
      try { return await this.withCurrent(state => state); }
      catch (error) { if (!isLockBusy(error)) throw error; }
    }
    const index = await readRevisions(this.workspace);
    return index ? readArchivedRelease(this.workspace, index.head) : this.readLegacy();
  }

  async withCurrent<T>(work: (state: WorldState) => Promise<T> | T): Promise<T> {
    return this.locked(async index => work(index ? await readArchivedRelease(this.workspace, index.head) : await this.readLegacy()));
  }

  async initialize(prepare: () => Promise<WorldState>): Promise<WorldState> {
    return this.locked(async index => {
      if (index || existsSync(this.legacyFile) || existsSync(this.legacyFile + ".pending")) {
        throw Error("World already exists: " + this.workspace);
      }
      const state = worldSchema.parse(await prepare());
      await this.freezeAssets(state);
      await verifyGeometry(state);
      const revisions = { head: state.revision, undo: [], redo: [] };
      await writeJson(this.pendingFile, { baseRevision: null, revisions, state });
      await this.finishPending({ baseRevision: null, revisions, state }, undefined);
      return state;
    });
  }

  async migrate(): Promise<WorldState> {
    return this.locked(async index => {
      const revisions = index ?? await this.importLegacy();
      return readArchivedRelease(this.workspace, revisions.head);
    });
  }

  async historyEntry(key: string, index: "requests" | "ids"): Promise<PatchRecord | undefined> {
    const record = await this.readIndexedHistory(key, index);
    if (!record) return;
    const modern = patchRecordSchema.safeParse(record.data);
    const entry = modern.success ? modern.data : this.legacyReceipt(record.data);
    if (entry.patchId !== record.ref.patchId || entry.revision !== record.ref.revision) return;
    if (index === "requests" && entry.request.requestId !== key) return;
    return entry;
  }

  async publish(input: unknown): Promise<Publication> {
    const request = requestSchema.parse(input);
    return this.locked(async index => {
      const revisions = index ?? await this.importLegacy();
      const before = await readArchivedRelease(this.workspace, revisions.head);
      const duplicate = await this.historyEntry(request.requestId, "requests");
      if (duplicate && duplicate.revision <= revisions.head) {
        if (!isDeepStrictEqual(duplicate.request, request)) throw Error("Request ID already used");
        return { receipt: { status: "committed", patchId: duplicate.patchId, revision: duplicate.revision }, state: before };
      }
      if (revisions.head !== request.baseRevision) throw Error("Revision conflict: current " + revisions.head);

      const undo = [...revisions.undo], redo = [...revisions.redo];
      const head = revisions.head + 1;
      let after: WorldState;
      if (request.action) {
        const goingBack = request.action === "undo";
        const target = (goingBack ? undo : redo).pop();
        if (target === undefined) throw Error("History is empty");
        const snapshot = await readArchivedRelease(this.workspace, target);
        if (snapshot.worldId !== before.worldId) throw Error("History belongs to another world");
        after = { ...snapshot, revision: head };
        (goingBack ? redo : undo).push(revisions.head);
      } else {
        after = request.modules
          ? await buildWorldModules(this.workspace, before, request.modules)
          : await this.applyOperations(before, request.operations!);
        undo.push(revisions.head);
        redo.length = 0;
      }
      const patch = { patchId: randomUUID(), revision: head, request };
      const pending = pendingSchema.parse({ baseRevision: revisions.head, revisions: { head, undo, redo }, state: after, patch });
      await verifyGeometry(pending.state);
      await writeJson(this.pendingFile, pending);
      const committed = await this.finishPending(pending, revisions, true);
      return { receipt: { status: committed ? "committed" : "pending", patchId: patch.patchId, revision: head },
        state: committed ? pending.state : undefined };
    });
  }

  private async applyOperations(before: WorldState, operations: unknown[]): Promise<WorldState> {
    const after = applyWorldPatch(before, {
      baseRevision: before.revision, operations: await expandAssetAdds(this.workspace, operations),
    });
    const assetUpdate = z.object({ type: z.literal("update"), id: z.string(), changes: z.object({ assetId: z.string() }) });
    const refreshed = new Set(operations.flatMap(value => {
      const op = assetUpdate.safeParse(value);
      return op.success ? [op.data.id] : [];
    }));
    await this.freezeAssets(after, refreshed);
    return after;
  }

  private async freezeAssets(state: WorldState, refreshed?: ReadonlySet<string>) {
    for (const entity of state.entities) {
      if (entity.assetId && (!entity.assetVersion || refreshed?.has(entity.id))) {
        entity.assetVersion = await publishModel(this.workspace, entity.assetId);
      }
    }
  }

  private async locked<T>(work: (index: Revisions | undefined) => Promise<T>): Promise<T> {
    const directory = dirname(this.indexFile);
    await mkdir(directory, { recursive: true });
    if (!(await lstat(directory)).isDirectory()) throw Error("Invalid world data directory");
    const release = acquireFileLock(this.indexFile);
    try {
      const index = await readRevisions(this.workspace);
      const pending = await readOptionalJson(this.pendingFile);
      if (pending === undefined) return await work(index);
      const transaction = pendingSchema.parse(pending);
      await this.finishPending(transaction, index);
      return await work(transaction.revisions);
    } finally { release(); }
  }

  private async finishPending(pending: PendingRevision, index: Revisions | undefined, allowPending = false): Promise<boolean> {
    if (index?.head === pending.revisions.head) {
      if (!isDeepStrictEqual(index, pending.revisions)) throw Error("Revision index conflicts with its pending transaction");
    } else {
      if ((index?.head ?? null) !== pending.baseRevision) throw Error("Pending transaction has a different base revision");
      // All dependencies and the retry receipt must be durable before the head is visible.
      await archiveRelease(this.workspace, pending.state);
      if (pending.patch) await this.saveReceipt(pending.patch);
      try { await writeJson(this.indexFile, pending.revisions); }
      catch (error) { if (allowPending) return false; throw error; }
    }
    await unlink(this.pendingFile);
    return true;
  }

  private async saveReceipt(record: PatchRecord) {
    const requests = join(this.history, "requests"), ids = join(this.history, "ids");
    await Promise.all([mkdir(requests, { recursive: true }), mkdir(ids, { recursive: true })]);
    await writeJson(join(this.history, record.revision + ".json"), record);
    const ref = { revision: record.revision, patchId: record.patchId };
    await writeJson(join(requests, "ref-" + record.request.requestId + ".json"), ref);
    await writeJson(join(ids, "ref-" + record.patchId + ".json"), ref);
  }

  private async readIndexedHistory(key: string, index: "requests" | "ids") {
    const raw = await readOptionalJson(join(this.history, index, "ref-" + key + ".json"));
    if (raw === undefined) return;
    const ref = z.object({ revision, patchId: z.uuid() }).parse(raw);
    if (index === "ids" && key !== ref.patchId) return;
    const data = await readOptionalJson(join(this.history, ref.revision + ".json"));
    if (data !== undefined) return { ref, data };
  }

  private legacyReceipt(data: unknown): PatchRecord {
    const entry = z.object({ ...receiptFields, after: z.object({ revision }) }).parse(data);
    return { patchId: entry.patchId, request: entry.request, revision: entry.after.revision };
  }

  private async readLegacy(): Promise<WorldState> {
    if (existsSync(this.legacyFile + ".pending")) {
      try { (await acquireWorldLock(this.legacyFile))(); }
      catch (error) { if (!isLockBusy(error)) throw error; }
    }
    return worldSchema.parse(await readJson(this.legacyFile));
  }

  private async importLegacy(): Promise<Revisions> {
    const release = await acquireWorldLock(this.legacyFile);
    try {
      const state = worldSchema.parse(await readJson(this.legacyFile));
      const stored = await readOptionalJson(join(this.history, state.revision + ".json"));
      const entry = stored === undefined ? undefined : legacyRecordSchema.parse(stored);
      const matching = entry && isDeepStrictEqual(entry.after, state) ? entry : undefined;
      const restore = async (ids: string[], side: "before" | "after") => {
        const revisions: number[] = [];
        for (const id of ids) {
          const record = await this.readIndexedHistory(id, "ids");
          const target = legacyRecordSchema.parse(record?.data);
          const snapshot = target[side];
          if (target.patchId !== id || target.after.revision !== record?.ref.revision ||
              snapshot.worldId !== state.worldId || snapshot.revision >= state.revision) {
            throw Error("Invalid legacy history for patch " + id);
          }
          await archiveRelease(this.workspace, snapshot);
          revisions.push(snapshot.revision);
        }
        return revisions;
      };
      const undo = await restore(matching?.undo ?? [], "before");
      const redo = await restore(matching?.redo ?? [], "after");
      const index = revisionsSchema.parse({ head: state.revision, undo, redo });
      await this.freezeAssets(state);
      await verifyGeometry(state);
      await archiveRelease(this.workspace, state);
      await writeJson(this.indexFile, index);
      return index;
    } finally { release(); }
  }
}
