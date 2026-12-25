---
name: vision-tools
description: Choose the right vision tool, keep coordinates in original pixels and warn about remote image data flow.
---

# Vision tools

Decide whether the task needs a model (describe/ground/detect/compare/OCR) or local pixels
(crop/colors/diff/cutout/trace). Local tools never upload anything.

## Coordinates

`vision_ground` and `vision_detect` return **original-pixel** `x1,y1,x2,y2`. Feed those numbers
straight into `vision_crop region="x1,y1,x2,y2"`. Do not rescale them yourself; the plugin
already mapped the model's 0–1000 frame back to the source image.

## Workflow

0. `vision_bootstrap` for the structured 1+x first pass (visual_kind, content_kind, overview,
   regions, entities, relationships, uncertainties, recommended_followups), then at least one
   task-directed evidence tool before answering.
1. `vision_describe` with `json: true` when you need structured evidence (summary, layout,
   entities, transcription) rather than prose.
2. `vision_ground` for one target, `vision_detect` for an inventory of one kind; both write an
   annotated PNG unless `annotate: false`.
3. `vision_crop` to zoom in on an unclear region before trusting an OCR reading.
4. `vision_pixel_diff` after each design iteration; converge on the diff ratio instead of
   eyeballing. Report the worst 8×8 regions.
5. `vision_colors` / `vision_trace` / `vision_extract_foreground` for asset work.
6. `vision_long_screenshot_ocr` for tall screenshots; it chunks with overlap and stitches
   Markdown.
7. `vision_read_pixels` when an exact decoded colour value is required (a swatch, a border
   colour, a pixel-level check). Give it `region: [x1,y1,x2,y2]` in decoded raster pixels plus
   `rows` and `columns` (1..8 each); it returns the centre of every cell with `rgba` 0–255 in
   `coordinateFrame: "decoded-raster-pixels"`. It never resizes and never calls a vision model,
   so it is the right tool for "is that exactly #FF0000" questions.

## Privacy

Cloud providers receive the image plus your prompt. Use a local provider
(`http://127.0.0.1:...`) for confidential, regulated or classified material. Call
`vision_route_status` first when the routing is unclear; it sends nothing.

## Limitations

Local pixel tools decode PNG, GIF and BMP with bundled decoders; JPEG and WebP need the optional
`sharp` dependency. Image inputs may be local paths, http(s) URLs, data URLs or uploaded
attachment ids (`sha256:...`); the format is sniffed from magic bytes, so extensionless files
work. `vision_html_screenshot` needs a local Chrome/Chromium, and `vision_screenshot` stays
disabled until the operator sets `AGNES_VISION_ALLOW_SCREENSHOT=1`. Report those errors as they
are; do not pretend a capture or conversion happened.
