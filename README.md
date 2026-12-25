# AGH Vision Router

Eyes for text-only agents. The chat model stays the brain; the vision model is only the
eyes, and the local pixel tools never leave the machine.

Converted from the upstream Vision Router package 3.8.0 (MIT) to the AGH plugin API.

## Tools

| Tool | What it does | Network |
|---|---|---|
| `vision_bootstrap` | Structured 1+x first pass: `visual_kind`, `content_kind`, `mixed_of`, overview, regions, visible text, entities, relationships, uncertainties, recommended follow-ups | vision provider |
| `vision_describe` | Image Q&A, multi-image compare, structured JSON evidence (`json: true`) | vision provider |
| `vision_ground` | Locate a target → **original-pixel** `x1/y1/x2/y2` boxes, optional annotated PNG | vision provider |
| `vision_detect` | Numbered inventory of every element of a kind, original-pixel boxes, optional annotated PNG with numbered boxes (`annotate`, default on) | vision provider |
| `vision_compare` | Reference vs candidate difference report | vision provider |
| `vision_crop` | Crop an original-pixel region of a local PNG and zoom it | none |
| `vision_colors` | Dominant colours (hex + share) | none |
| `vision_pixel_diff` | Diff ratio, worst 8×8 regions, red heatmap PNG | none |
| `vision_extract_foreground` | Border flood-fill cutout on a uniform background | none |
| `vision_trace` | Posterized SVG trace of a local PNG (icons, logos) | none |
| `vision_ocr` | Verbatim transcription; `engine` = `auto` / `tesseract` / `vision` | depends on engine |
| `vision_long_screenshot_ocr` | Overlapping chunks, Tesseract first, vision fallback, stitched Markdown | depends on engine |
| `vision_materialize` | Copy an authorized image to a stable handoff path | none |
| `vision_present` | Stage a generated image for durable delivery | none |
| `vision_html_screenshot` | Screenshot a local HTML file with local headless Chrome; `fullPage: true` captures the whole scrollable page and reports `pageHeight` | none |
| `vision_screenshot` | Local screen capture, **disabled by default** (`AGNES_VISION_ALLOW_SCREENSHOT=1`) | none |
| `vision_route_status` | Report the provider chain, OCR engine and output directory | none |
| `vision_read_pixels` | Exact decoded sRGB RGBA sample values on a rows×columns grid over an original-pixel region; no resize, no model call | none |

Coordinates are always **original pixels**. The vision model answers on a 0–1000 letterboxed
frame; the plugin maps that frame back to the source pixel grid before returning boxes, so a
box can be passed straight to `vision_crop`.

Image formats are sniffed from magic bytes, so extensionless content-addressed attachment
files work everywhere and uploaded images can be referenced directly by their attachment id
(`sha256:...`; the store is `AGNES_VISION_ATTACHMENT_DIR`, default `~/.agh/attachments`).
The local pixel tools decode **PNG, GIF and BMP** with bundled pure-JS decoders; **JPEG and
WebP** decode through the optional `sharp` dependency (`npm i sharp`). When neither is
available the tool returns a readable error naming the missing backend instead of failing
silently.

`vision_read_pixels` is the 3.8.0 exact-sampling tool: it decodes the local raster once,
clamps the requested region to the decoded pixel grid (rejecting regions above 4,000,000
pixels) and returns the centre sample of each `rows × columns` cell as `x`, `y` and
`rgba` 0–255 with `coordinateFrame: "decoded-raster-pixels"`. It never resizes, never
calls a vision model and never uploads the image.

## Configuration

The provider chain is read from the environment (first configured entry wins, later entries are
fallbacks):

- `AGNES_VISION_BASE_URL` — OpenAI-compatible base URL, `/chat/completions` is appended
- `AGNES_VISION_MODEL`
- `AGNES_VISION_API_KEY`
- `AGNES_VISION_PROVIDERS` — JSON array of `{ name, baseUrl, model, apiKey, headers, timeoutMs }`
- `AGNES_VISION_OCR_ENGINE` — `auto` (default), `tesseract` or `vision`
- `AGNES_TESSERACT_BIN` — optional Tesseract binary path
- `AGNES_VISION_OUTPUT_DIR` — where generated PNG/SVG/Markdown files are written
- `AGNES_VISION_ATTACHMENT_DIR` — content-addressed attachment store used to resolve `sha256:` image ids
- `AGNES_CHROME_BIN` — Chrome/Chromium binary used by `vision_html_screenshot`
- `AGNES_VISION_ALLOW_SCREENSHOT` — `1` enables `vision_screenshot`

`vision_route_status` prints the resolved chain without sending an image.

## Data flow

Cloud vision providers receive the image, the prompt and request metadata. A fresh install has
no provider, so nothing is sent until you configure one; use a local provider
(`http://127.0.0.1:...`) for confidential material. Local pixel tools never upload anything.

## Licensing

MIT, from the upstream root `LICENSE`.
