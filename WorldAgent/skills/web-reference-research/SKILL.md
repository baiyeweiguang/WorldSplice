---
name: web-reference-research
description: Collect visual and spatial evidence before designing a world when the user names a real place or asks to search for references, including requests in later conversation.
---

# Research a world from the player's viewpoint

Start with the part of the place the user wants to experience. Imagine standing at the starting position, approaching the main subject, turning or entering it. Identify the few relationships that let someone familiar with the place recognize each position. For an interior these might be the doorway aligned with the far window and the ceiling height above a person. For a square they might be a monument overlapping a roofline and a side street opening behind it. Keep the search within the user's intended extent. For an invented place, name the features being borrowed as inspiration.

## Choose a source that can answer the question

- Locate the subject and its neighbors with a labeled plan or map. A plan can constrain footprint, entrances and spacing. Aerial imagery helps with setbacks, roof shapes and the path between buildings. Check that names, orientation and construction date fit the requested place.
- Find an anchor view from the player's approach. Prefer a photograph showing the whole subject, its base and adjoining features together. Choose something that a later render could visibly get wrong: a gap, a roof step, an opening, a repeated bay, or which side a doorway is on.
- Resolve ambiguity with a different viewpoint. If two forms touch in the anchor view, an oblique photograph or a few steps of lateral motion can separate them. A reverse angle can reveal what opens behind an entrance. Seek a close-up only when a visible detail such as a sign or joint changes an identifiable feature.
- For a route, identify the entrance, meaningful turns and destination. Look for footage spanning a turn with a recognizable feature on either side. A cut between two landmarks establishes their appearance but leaves the connection unresolved.

## Search as a photographer or visitor would

Search individual landmarks by local name and alternate name. Use image results, architectural portfolios, visitor albums and street-level panoramas for exterior views. For a pedestrian sequence try the phrases a visitor would use to title a walk, tour, commute or arrival video on a locally relevant platform. Official plans and restoration records help distinguish present-day conditions from design intent. Broaden the publisher or language when results repeat the same publicity photograph.

Inspect pixels before accepting a source. A group portrait might reveal the finish of a door while hiding both the threshold and facade. An entire walk along one side of a street can establish the order of storefronts while revealing very little about building depth. Save the frame or time span that answers the question. Record a conflicting date or viewpoint when it affects the interpretation.

## Give the builder usable evidence

Save inspected images or frames under the world's `output/references/web/` with their source page and viewpoint or timestamp. Fetch individual image URLs separately to retain provenance. For each selected reference say what is visible, what geometry or route decision it constrains, and what is obscured. For example: “From the street, the canopy ends before the corner window. The side view shows the canopy projecting over the steps; the rear doorway is hidden in both.”

Prefer another search when two plausible layouts still fit the evidence and would look different to the player. Stop when the important relationships can be checked, or when further searches keep returning the same view. Hand the selected local paths and remaining estimates to **reference-to-world**; record the reference IDs in `WORLD.md` when authoring the world. For a research-only request, deliver the evidence and gaps directly. Attach the relevant saved reference IDs when a design choice needs the user's input.
