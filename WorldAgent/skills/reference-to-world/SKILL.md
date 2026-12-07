---
name: reference-to-world
description: Build or edit an interactive WorldSplice world from a reference image or video. Compare the scene with calibrated observations or local RGB frames. 适用于参考图或视频建模、局部修改和验证。
---

# Reference to world

## Use collected local references

When supplied a web-reference manifest, read its selected local images and uses. Derive layout from maps and visible geometry from identifiable views. Mark design renders, conflicting dates, occluded surfaces and unmeasured distances. Build editable world entities. For a real landmark, choose a single photograph. If it is a collage, retain the exact crop. Match the aspect ratio, outer landmarks and horizon, then compare other features such as inner spacing, rooflines and foreground boundaries. Save the rendered view alongside the source so differences remain visible. Use world_camera_view for visual iteration. For fictional scenes, verify the specific traits borrowed from each reference. Record the chosen source ID, camera position, target, FOV, revision and remaining discrepancies in the world output. Where there is an appropriate local photo or clip and a configured observation service, start from its RGB views below.

## Build one RGB baseline

Start from the user's words and the workspace-relative attachment. Use the same visual workflow for an image, video or a supplied set of keyframes. For a video, run `node <this-skill>/scripts/frames.mjs <attachment-path>`, or use the RGB frames of an already supplied package. Read representative images at a useful resolution. Favor views that reveal a hidden side, distinguish repeated objects or clarify what rests on what. When a held-out evaluation is specified, use the designated authoring views.

Keep a short account of visible contents by surface or area, with enough landmarks to find them again. Give a count or lower bound where the image supports one. A distinctive object may have an uncertain name. Preserve what makes it recognizable. Use a common coordinate system, estimate unseen surfaces and scale, and respect the requested edit scope and existing world. Model and register the independently editable objects using world-state. Parts of one object can share its ID. Implement the requested navigation or interactions.

Compare a rendered view with the RGB that informed it. Check placement, silhouettes, visible counts and support relationships; choose the few views that resolve real uncertainty. Correct obvious discrepancies and publish the playable **RGB baseline before inspecting calibrated geometry**. Keep its revision and recoverable source, the reference frames used, and the relevant IDs or uncertainties in the world output. For an existing reconstruction with a saved RGB baseline, resume from that revision.

## Optional observation refinement

An RGB-only request can end with that baseline. Otherwise use a supplied validated bundle for the same media or call `prepare_observations` with the original attachment. Wait for the tool to return the verified local package. When it is unavailable, explain briefly and offer **仅用图片或视频画面继续** or **配置观测服务** via `ask_user`. The saved world is already usable. Honor an earlier choice.

With observations, refine the saved world in place. Start with a few stable landmarks and one common registration between observation space and the RGB world. Freeze it before scoring the baseline and keep it fixed throughout. The [calibrated comparison guide](calibrated-comparison.md) explains measurement, registration and the existing capture and scoring scripts. Pick corrections supported by multiple views. Use depth for placement and semantic regions to find discrepancies. If RGB distinguishes objects that the mask or depth combines, retain their individual IDs. Recheck the visible contents after changes; use the scores and the images together when selecting a revision. Keep the baseline if a draft loses confirmed objects or breaks an interaction. Report which geometry improved and what remains uncertain. Normal later edits are user-directed.

### When the user chooses 配置观测服务

1. Read [the installation and startup instructions](server/README.md) now. Reply in the user's language in the normal chat. Give a short deployment recipe based on that file: state the GPU host requirements and working directory, show the commands to install the two environments, fetch the weights and start the server. For a remote GPU host, include the SSH forwarding command and say which machine runs it. A user with a running service can go straight to the connection step.
2. End the reply by asking the user to send the full MCP address **in their next chat message** when the service is ready. Explain that the original attachment will be sent there. Give the forwarded loopback address as an example. End the turn here; the example is not a destination to try.
3. When the user replies with one address, retry `prepare_observations` on the original attachment with `configure: true`. The tool takes the address from that chat reply. No re-upload by the user is needed. If the reply lacks a clear address, ask for one in chat. If the user changes their mind, continue with RGB. If the retry fails, report the actual error and let the user correct the address or continue visually. Resume refinement of the saved RGB world only after the tool returns a bundle.
