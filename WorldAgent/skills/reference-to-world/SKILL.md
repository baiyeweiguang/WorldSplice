---
name: reference-to-world
description: Reconstruct or edit a WorldSplice scene from a reference photo or video. Inspect MAVE observations, measure objects across views, and compare a Three.js draft with calibrated depth. 适用于参考图或视频建模、局部修改和验证。
---

# Reference to world

## Use collected local references

When supplied a web-reference manifest, read its selected local images and uses. Derive layout from maps and visible geometry from identifiable views. Mark design renders, conflicting dates, occluded surfaces and unmeasured distances. Build editable world entities. For a real landmark, choose a single photograph. If it is a collage, retain the exact crop. Match the aspect ratio, outer landmarks and horizon, then compare other features such as inner spacing, rooflines and foreground boundaries. Save the rendered view alongside the source so differences remain visible. Use world_camera_view for visual iteration. For fictional scenes, verify the specific traits borrowed from each reference. Record the chosen source ID, camera position, target, FOV, revision and remaining discrepancies in the world output. Where there is an appropriate local photo or clip and a configured observation service, use the calibrated workflow below.

## Prepare on the host

Use an existing local bundle if supplied. For a local photo or video, run `node scripts/prepare.mjs <media> <workspace>/output/observations --frames 16` on the host. Install locked Skill dependencies and build the Pi MCP package first. Configure WORLDSPLICE_OBSERVATIONS_MCP for the forwarded endpoint (default http://127.0.0.1:8100/mcp). For optional self-hosting, see the [observation server setup](server/README.md). Images produce one native frame. Progress goes to stderr and the result names the validated directory. Ctrl+C cancels. Retry with the same input and parameters to reuse a published package.

The preview host accepts raw media via same-origin PUT to `/api/worlds/<id>/references/<uuid>?frames=16&res=504` with the media Content-Type. Poll GET on the same path or cancel with DELETE. Use a fresh UUID when retrying. Wait for complete and read result.dir. Failed jobs include an error. Job status lives in host memory. Packages persist in the workspace.

## Plan the reconstruction

Agree on the edit scope from the request. For an empty world or explicit rebuild use one common coordinate system for furniture, structure and navigation. For a local edit identify the target IDs, support plane and landmarks in the current scene. Record the rotation, translation and scale used to place new objects. The calibrated comparison assumes identical world and observation coordinates. Only use it on an aligned candidate. Preserve unrelated entities and interactions in local edits.

For a held-out experiment the host runs `node scripts/authoring-set.mjs <full-bundle> <fresh-author-dir> <frame-ids>` before the session. Put the full bundle outside the agent workspace. Local indices start at 0. The manifest maps them to sourceFrames. The subset contains only selected RGB, Z, confidence, semantic pixels and their calibrated cameras. Estimate layout from those pixels. Camera poses and gravity remain shared estimates. For a single photo use that one view and document occluded surfaces as hypotheses.

## Measure the reference

Run `node scripts/inspect.mjs <bundle> <fresh-output-dir>` from this Skill. Read inspection.json, overview.png and top.png. Add `--views 0,2,5` to restrict the image evidence to authoring views. The planes and camera solutions come from the entire bundle. For evaluation reserve views before fitting geometry or textures.

Add `--frame 0` to see processed RGB, semantic colors and depth. Add `--roi x0,y0,x1,y1` and optionally `--label "swivel chair"` to measure one visible region. Bounds use processed pixels with exclusive upper limits. Read the class counts, median visible point, trimmed extents, horizontal orientation, candidate supports and projected regions in other views. Inspect those crops to confirm identity. Separate repeated classes spatially. Extents describe visible surfaces. With one frame mark hidden thickness and backs as inferred. If gravity alignment failed, establish up and floor explicitly before using horizontal measurements.

Build the layout and main objects first. Use world-state to register each independently editable object, provide navigation and implement requested interactions. For a local change anchor the measurements to existing geometry and limit edits to the requested entities. Record observation ID, directory, scale, alignment, inferred surfaces and revision in world memory. Keep normal edits user-directed.

## Score and refine an editable world

Use `node scripts/score.mjs <bundle> <fresh-output> --world <workspace> --views 0,2,5` on the host. Add `--module game/client.ts` for an unpublished draft. This captures and scores in one command. Paths to scripts are relative to this Skill.

Inside Pi, run `node scripts/observation.mjs <bundle> output/cameras-trial.json --views 0,2,5 --module game/client.ts --navigation` for an unpublished walkable draft. The optional navigation probe checks hosted W and mouse look in an isolated session. Omit it for scenes with other controls. Select up to 16 authoring views per request. Omit the module for the published revision. Call `world_query({view:"calibrated",id:"trial"})`. Run `node scripts/score.mjs <bundle> output/scores-trial --capture <returned-directory>` in the workspace. Reuse the cameras file for subsequent captures. Each capture pins the revision and entry.

Read the concise stdout priorities first. Add `--entity yellow-die` to include the target in stdout, even when it falls outside the top five priorities. For a single selected view add `--roi x0,y0,x1,y1` to measure a fixed reference footprint across drafts, including after a deletion. In report.json, feedback.global and feedback.entities aggregate valid rays across views. frames[].feedback has the same breakdown per camera and links to images. Each entity diagnostic selects its view with the most mismatched pixels. The three panels show observed Z, rendered Z and agreement using a shared grayscale per view. Entity panels mask to the rendered ID on valid rays. Positive signed relative error indicates a more distant rendered surface. Quantiles use log bins of width 0.0001. A null score means insufficient evidence. Unassigned counts include background and unregistered geometry. Inspect missingRegions and reference RGB to discover omitted objects. An entity's match fraction measures depth under its visible silhouette, so inspect the neighboring pixels for misplaced silhouettes too.

## Run a bounded feedback loop

1. Inspect RGB images using read. Use class-filtered regions and additional views to estimate centers, dimensions and orientation. Build the major supports and independent objects in game/client.ts. Register the mesh root of each entity under a stable ID. Make the starting camera face the observed area and implement `deviceInput(event)` to translate key, held, clear and look events into JSON for fixed-tick `step(dt,tick,inputs)`. The preview forwards input through this hook. Keep the TypeScript source readable and type-check it with the SDK types from `@worldsplice/client`. Keep each component editable from its source.
2. Record the published revision. Save each candidate's changed source and assets in output/source-N before scoring. Run the calibrated draft workflow above into output/trial-N. Each new report includes snapshot.json for replay beneath its originating workspace, with compiled code and resource versions pinned. Save the initial trial even if it scores poorly.
3. Use the largest errors, entity crops, fixed reference regions and neighboring views to choose one measurable correction. Check the sign and distribution of error across cameras before changing position, shape or orientation. Read the new score and record what improved and what regressed. Keep the exact same cameras, tolerance and mask. Try at most two further candidates. Stop early when evidence runs out. Repair a broken build within the trial or return to the best valid candidate.
4. Run `node scripts/select-trial.mjs output/trial-1 output/trial-2 output/trial-3` over the completed trials in chronological order. It rejects failed navigation probes, validates counts, views and settings and ranks by total matched pixels. Ties favor the earlier draft. Review entity gains and visible areas alongside navigation and user requirements. For a local edit use a fixed target region to select and inspect collateral changes separately. Restore the best eligible source and assets. Recheck the base revision, publish once via world_patch, confirm publication and record the bundle, frame mapping, coordinates, scale, selected entry and unresolved errors in output/reconstruction.md. Link the record from WORLD.md and refresh world_memory. Use the reference again when requested.
5. The host evaluates the initial and selected snapshots on reserved views after the selection. Use `score.mjs <full-bundle> <fresh-eval> --world <trial-dir>/snapshot.json --views <held-out-ids>`. Compare the same valid rays, report both improvements and regressions, and inspect diagnostic images.

## Compare a world with its reference views

Use this workflow when the user requests verification against an existing observation. Inputs are a local package and a world expressed in the same aligned coordinate system and units. Inspect the manifest and gravity status first. DA3 relative units require an explicit scale decision when authoring a scene. The current comparison assumes an identity transform between observation and world.

1. Resolve scripts relative to this Skill. Run `node scripts/observation.mjs <package-dir> <cameras-output.json>` with a fresh output path inside the world's output directory. It reads processed RGB, depth and confidence from geometry.npz, masks from semantic.npy, labels and the aligned cameras. Keep the numeric arrays on disk. To select views, subset the generated views by frame ID while retaining their calibration.
2. Capture on the **host** from the repository root using the engine command below. It launches Edge, so the workspace shell needs a host-provided capture to proceed. Use the world directory for its published head. To compile a draft, supply `--module game/client.ts` and repeat the option for other changed entries. The engine records the base revision, candidate entry hash and fixed tick in capture.json.

```
node WorldEngine/src/cli/capture-views.ts --world <workspace> --cameras <cameras-output.json> --out <fresh-capture-dir>
```

3. Run `node scripts/compare.mjs <package-dir> <capture-dir> <fresh-report-dir>`. Optionally select `--frame 5 --roi x0,y0,x1,y1` in processed image coordinates with exclusive upper bounds. Select the object region from reference RGB before comparing variants. Use identical views, region and tolerance for both.
4. Read report.json and the corresponding reference, current and error PNGs. The default tolerance is 5% of observed camera Z. Green indicates agreement, red a surface too close, blue a missing or distant surface and black excluded pixels. The mask excludes people, invalid depths and low-confidence pixels. When valid is zero, report insufficient evidence. The largest missing regions give image coordinates. Check foreground conflicts against the visible entity ID. Missing regions can include other parts of an unfinished scene.
5. If the user requested edits, use the world-state Skill for entity registration, edits and publication. Recheck the candidate with fresh captures. Record the view, revision, scale and relevant region with the result. Use reference constraints only during requested reconstruction or verification.

The supplied comparison scripts operate on prepared packages. The TUM regression runs on the host via `node test/tum.mjs <19d20f589cce-dir> <fresh-output-dir>`. It renders the reference cloud in a separate inspection scene and checks four candidates. For setup, install locked dependencies with `npm ci` in this Skill and in WorldEngine. The synthetic browser check runs via `node --test test/calibration.mjs` from this Skill.
