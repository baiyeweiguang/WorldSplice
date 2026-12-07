# Calibrated comparison

Estimate a single gravity-preserving similarity from stable corresponding landmarks. Save it as JSON with `scale` (world units per observation unit), `yaw` (radians around +Y) and `translation` ([x,y,z] in world units). It maps observation points to world points as scale × rotateY(point, yaw) + translation. Use inspect.mjs in the original observation frame for measurements. The comparison scripts apply the saved transform to calibrated cameras, clipping planes, depth and support geometry. World source and navigation stay in their original coordinates. Check alignment on the unchanged published baseline before making any local correction. Keep the same transform, views, tick, mask and tolerance for all trials.

Preserve the published baseline source and capture. Use fresh output directories for candidates. Visually compare the same reference and rendered views before choosing an edit. Use the same frame rectangles for important objects even if their meshes disappear. `select-trial.mjs` summarizes comparable trials; its rank is one input to selection. If evaluating generalization, reserve views before fitting and score them after selection. Record the selected source/revision, observation ID, transform, evidence and unresolved discrepancies.

## Measure the reference

Run `node scripts/inspect.mjs <bundle> <fresh-output-dir>` from this Skill. Read inspection.json, overview.png and top.png. Add `--views 0,2,5` to restrict the image evidence to authoring views. The planes and camera solutions come from the entire bundle. For evaluation reserve views before fitting geometry or textures.

Add `--frame 0` to see processed RGB, semantic colors and depth. Add `--roi x0,y0,x1,y1` and optionally `--label "swivel chair"` to measure one visible region. Bounds use processed pixels with exclusive upper limits. Read the class counts, median visible point, trimmed extents, horizontal orientation, candidate supports and projected regions in other views. Inspect those crops to confirm identity. Separate repeated classes spatially. Extents describe visible surfaces. With one frame mark hidden thickness and backs as inferred. If gravity alignment failed, establish up and floor explicitly before using horizontal measurements.

For a batch of landmark measurements, import `readObservation` from scripts/observation.mjs once and `region` or `pointAt` from scripts/inspect.mjs. For example, `region(obs, frameId, [x0,y0,x1,y1], obs.planes)` uses the loaded calibrated tensors and valid-depth mask. Pixel coordinates refer to the processed RGB size in inspection.json.

Use these measurements to adjust placement in the saved RGB world. For a local change anchor the measurements to existing geometry and limit edits to the requested entities. Record observation ID, directory, scale, alignment, inferred surfaces and revision in world memory. Keep normal edits user-directed.

## Capture and compare

Use the same camera list for the unchanged RGB revision and each candidate. Paths below are relative to the skill; run them with the workspace as the current directory. For a world already in the observation coordinates, omit `--alignment` everywhere.

- Inside Pi, generate the published-baseline request with `node scripts/observation.mjs <bundle> output/cameras-baseline.json --alignment output/alignment.json --views 0,2,5 --navigation`. Call `world_query({view:"calibrated",id:"baseline"})`, then `node scripts/score.mjs <bundle> output/trial-baseline --alignment output/alignment.json --capture <returned-directory>`.
- For an unpublished draft, use a new camera request ID with the same options and append `--module game/client.ts` (and other changed entries if required). The navigation probe checks W and mouse look; use it when appropriate for the world. Each score directory pins the source entry in a runnable snapshot.
- On the host, `node scripts/score.mjs <bundle> <fresh-output> --world <world-or-snapshot> --alignment output/alignment.json --views 0,2,5` combines capture and comparison. A reserved-view experiment can use `scripts/authoring-set.mjs` to expose only authoring views and score the saved snapshots on the remaining views after selection.

Start with the RGB pair, the signed depth error and the entity that occupies the suspect pixels. Green in the depth image means agreement within the tolerance (default 5% of reference camera Z), red means too close, blue means too far or missing, black means excluded. Low confidence and people are filtered. Report sample counts alongside rates; a null score means insufficient evidence.

`--entity <id>` includes an entity in the score summary. Its match fraction measures valid reference rays under its *rendered* silhouette. For placement or omission use the same reference region and camera across trials (`--views N --roi x0,y0,x1,y1`); these bounds remain meaningful when an entity moves or disappears. `semanticGaps` suggests reference regions with a likely omission or class mismatch. Check an ambiguous region against RGB: adjacent objects can share a mask, and a shallow object may have both the class and depth of its support.

Restore the chosen source, publish via world_patch, and confirm the active revision and navigation. Record the observation ID and path, coordinate registration, selected revision and remaining uncertainties. Use an observation again for verification when requested.
