---
name: world-state
description: Edit WorldSplice worlds and inspect live camera images before applying scene changes. Also covers offline scene rules, physics, snapshot replay, and G-Buffer exports. 适用于查看玩家画面后编辑世界，以及离线验证物理和导出 G-Buffer。
---

# World State

## Live sessions

1. Before updating the live world, call `world_player_view` and inspect the returned image. Connect references such as “this house”, “to my left”, and “behind it” to visible objects. If capture fails or shows a blank frame, inspect the current scene and rendering status with `world_query`.
2. Match what you see to the selected object, entity IDs, and current revision using `world_query`. Use the camera observation attached to the user’s message for directions relative to where they stood when they asked. If the player has moved or an object is occluded, call `world_camera_view` with a world-space position and target to inspect the relevant angle. Clarify if multiple targets still fit the request.
3. Use `world_patch` to edit entities and saved world settings. Change the built-in terrain with `{ "type": "setGround", "ground": { "size": 400 } }`. The operation merges ground dimensions and material fields into the current settings. Use `setCamera` for saved camera fields and `setGravity` for global gravity. Use the published revision and reuse a request ID for an identical retry. Check `status`, `publishedRevision`, `activeRevision` and `activation`. On `activation:"failed"`, use the diagnostic and check the active revision before describing the result to the player.
4. Use `world_physics` with `action:"pause"` or `action:"play"` to control the live browser physics clock while inspecting or demonstrating a world. This does not change the saved snapshot; use `world_step` for persistent offline ticks.
5. Use `world_restart` after a round result to clear live HP, timers, delayed events, projectiles and dynamic poses from the latest published baseline. It changes neither the saved revision nor the workspace files.
6. For a persistent browser rendering failure, call `world_reset` with a brief reason. The viewport asks for the user's approval and rebuilds from the approved saved revision. Check the player view again after the reset. If the user declines, acknowledge that result and wait for further direction. Treat a blank image as a symptom and use the reported context or rendering error to identify the cause.

## Publishing world code

Read `state.md` when available to locate the requested entity or system and its sources. Open the referenced files to confirm how the world works. Use `world_query` to identify the published and active revisions when the request concerns the viewport.

New worlds contain the editable `game/` package. Inspect its source before assuming a feature needs engine access. Change input names and device bindings in `game/input.ts`, movement and camera pose in `game/simulation.ts`, the scene in `game/scene.ts`, and the HUD in `game/hud.ts`. These are starter files. You can replace their implementations and import local TypeScript or JavaScript files. `game/client.ts` runs in a private iframe with its own DOM, canvas and Three.js scene. Use `import type { WorldClient } from "@worldsplice/client"` for the Engine contract. Import `three` and use the supplied scene, camera, canvas, assets and input queue. The engine owns the renderer.
Return synchronous `step(dt,tick,inputs)`, `syncScene()` and `observe()`. Use `save()` and `api.checkpoint` to resume. For a primed replacement, implement synchronous `restore(checkpoint, {tick, fromRevision, toRevision})` and read committed game state in `save()` even if the next draw is pending. Store a data version in the checkpoint and migrate it in the client. Preserve dynamic state by stable entity ID and apply explicit edits from the destination revision.

Use optional `prepareRevision({previous, next, assets, signal})` for changes the current client can apply. Prepare resources while the previous revision is running. Return a synchronous `commit()` and a `discard()` that can also roll back a failed commit or draw. Return `undefined` to use client replacement. The same `world_patch` tool publishes every supported type of revision.

Implement optional `deviceInput(event)` to map host key, button and relative pointer events to game actions. In hosted play the preview owns Pointer Lock and delivers input to `step()` at the assigned tick. Handle the `held` event as current device state so it cannot trigger a second press action. For an offline or embedded client, `api.hostInput` indicates whether the host captures devices.

Use the Rapier starter `game/client.ts` and `game/checkpoint.ts` for a full state handoff. In the project templates, `WorldGame/templates/falling-ball/client.ts` demonstrates gravity updates and checkpoint restoration with the public SDK alone.
Use `game/runtime.json` to declare model IDs, named files, prebuilt libraries and locked npm packages. A file or library path is relative to game/. Publish the client entry to freeze its code and dependencies together.
For a screen-space HUD implement `overlay(ctx,width,height)`. Use `api.viewOnly(object)` for cosmetic objects or `api.captureGeometry(mesh,geometry)` for a deformed surface.
The Agent can publish offline. Query a cached player frame with `{view:"screenshot",key:{streamId,frame}}`.

New workspaces contain `WORLD.md`, `state.md`, `game/`, `assets/`, and `output/` by default. Create source subdirectories only when needed. Scene and behavior entries can live under `game/modules/` and `game/behaviors/`; the legacy equivalents under `scripts/` still publish. For an existing world, read its published paths before editing. Submit any affected entries in one revision. Test through the game iframe and inspect the same tick in the exported state.

Use `world_query({view:"modules"})` for published entry paths, versions and dirty drafts. An entity's `owner` points to the source that generates it. Edit that file for generated entities. Write new code under `game/` and use local relative imports or the virtual SDK modules. Publish the entry paths together with `world_patch({requestId,baseRevision,modules:[...]})`. Use a new request ID for a revised draft. A failed publish returns diagnostics. Undo/redo restores published code and leaves drafts editable.

### Register scene entities

1. Find where the visible object is created and removed. Register it once in `mount()` or its spawn factory and keep a stable ID across replacement and checkpoint restore. Call the returned handle's `dispose()` when that instance despawns. During `prepareRevision`, stage objects before registering them inside `commit()`. Keep local handle references consistent with scene rollback.
2. Use one registration for each observable subject. A vehicle's root should contain its body and wheels. Mark HUD and other display-only objects with `api.viewOnly()`. Use descriptive classes such as `human`, `vehicle`, `terrain`, or `prop`. The runtime assigns the pixel index.
3. For an animated actor, use the root containing its meshes and animated bones. Pass the Three.js `Skeleton` or the actual joint nodes with names and parent indices. Use -1 for a root joint. Put the box in root-local metres with positive half-sizes and orient the root's +Z toward the subject's front.
4. Publish the affected entries and call `world_query({view:"proxy",id:"guard-01"})`. Check the active revision, class, box flag, joint count and any diagnostics. Exercise the spawn path before checking a dynamic actor. A paused world can be queried without starting the stream.

```ts
const registration = api.registerEntity({
  id: "guard-01",
  root: model,
  semanticClass: "human",
  bbox: { center: [0, 0.9, 0], halfSize: [0.3, 0.9, 0.25] },
  skeleton: skinnedMesh.skeleton,
})
```

In the starter client, declare `proxy: {semanticClass, bbox?}` on a `ctx.entity()` declaration or a data edit. The client registers the object's root when building the scene. Existing releases can bind this declaration through a unique root tagged with `userData.entityId`. For custom clients, use the runtime registration where the client builds the object. Bind skeletons and update their transforms in the client code that owns the animation. The runtime samples the resulting transforms after `syncScene()`.

```ts
import { defineWorldModule } from "@worldsplice/sdk"
export default defineWorldModule({
  id: "forest",
  build(ctx) {
    ctx.entity("cell_0_0", {
      position: [0, 1, 0], shape: {type:"box",size:[0.4,2,0.4]},
      body:{type:"static"}, material:{albedo:[0.3,0.2,0.1],metallic:0,roughness:1},
      behavior:"choppable", proxy:{semanticClass:"vegetation"}
    })
  }
})
```

Use stable local keys. The resulting ID is `forest_cell_0_0`. Generate many entities with loops and seeded algorithms. For a static triangle surface supply `shape:{type:"mesh",positions,indices,normals?}`. Registered GLBs use `assetId` and registry defaults.

```ts
import { defineBehavior } from "@worldsplice/sdk"
export default defineBehavior({
  id:"choppable", stateVersion:1,
  onEvent(ctx,event) {
    if (event === "interact" && !ctx.state.cut) {
      ctx.state.cut = true
      ctx.after(30,"despawn")
    }
    if (event === "despawn") ctx.remove()
  }
})
```

E interacts with the target. Behavior hooks are synchronous. State is a JSON object. `ctx.position`, `ctx.id` and `ctx.tick` are available in both hooks. `onTick(ctx)` subscribes to fixed ticks; `ctx.velocity(vec3)` and `ctx.impulse(vec3)` act on dynamic bodies. `migrateState(state,from)` returns a JSON object when changing stateVersion. Keep migration compatible with versions you want to undo. World snapshots include timers and interaction progress. Inspect `live.behaviorError` when a behavior stops responding.

### Player actions, perception and HUD

Bind the host first-person controller once per world in a scene module with `ctx.player({behavior:"explorer",tags:["traveler"]})`. Its stable actor ID is `player`. Declare `initialState:{hp:100,maxHp:100}` on a behavior to initialize each instance. For a screen health bar use `bar:{anchor:"screen",label:"HP",value:"hp",maximum:"maxHp"}`. For a bar above an NPC use `anchor:"entity"` and `offsetY` in meters. Set `visibleWhen` to an optional state key. Both bars read numeric state fields and entity bars follow the actor and respect occlusion.

Handle `onAction(ctx,event)` on the player. Primary mouse and R produce `primary` and `reload` with `pressed` and `released` phases. Call `ctx.fire(ctx.forward,speed,lifetimeTicks)` to launch a physical projectile. In `onHit(ctx,event)` on the target, use `event.source`, `event.target`, `event.point`, `event.tick` and the projectile ID `event.id` to implement game rules. Write HP to `ctx.state` once per hit. An NPC can declare `sense:{tag:"traveler",radius:18}` and read `ctx.nearby` each tick. Entries contain stable IDs, positions and a `visible` flag that accounts for solid walls. Movement, cooldowns and damage amounts belong in workspace code.

The G-Buffer WebSocket exports `cwm-live-v4` with the selected channels and a dynamic snapshot. Enable the World Proxy preset to view the semantic mask, boxes and skeletons alongside RGB and depth. Read the same health fields from `header.state.progress[id].data`.

## Offline development

1. Locate the WorldSplice project root by finding `WorldEngine/` and `WorldAgent/`. The active world is the current `worlds/<id>/` workspace. Its `WORLD.md` records the goals. When it exists, `state.md` maps implemented content to the source files. At the project root, identify the world from the request.
2. Pass the workspace directory to `world_read` for its published baseline. Use its `revision` as `baseRevision`, keep stable entity IDs and submit data operations with `world_apply`. If the revision has changed, read the latest snapshot and rebuild the transaction. Use `world_init` to initialize a new workspace.
3. Check whether the requested behavior is already represented by the schema. Use state fields for supported geometry, poses, camera, gravity and materials. For new behavior, consult the workspace SDK types. Keep the schema, physics construction, visible geometry and samples in agreement.
4. Read the published baseline and check the expected state. Use `world_step` with `out` to save a named offline checkpoint. For rendering changes, run `capture_gbuffer`, inspect the manifest, and use `export_gbuffer_video` to produce debug MP4s. Put each export in a new directory inside that world's `output/`. Use the raw `.gbuf` sequence for model-format conversion.
7. Report the world ID, revision, tick and relevant outputs that were actually verified.
