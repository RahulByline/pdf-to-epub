# FXL EPUB 3 Generation — Steps and Code Reference

This document describes all steps for Kitaboo-style Fixed Layout (FXL) EPUB generation, with file paths and code references.

---

## Pipeline Overview

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│ 1. Process PDF   │ -> │ 2. Zoning Studio │ -> │ 3. Publish      │ -> │ FXL EPUB (.epub)│
│ (Phase 1 + 2)    │    │ (edit/split/save)│    │ (assemble EPUB) │    │                 │
└─────────────────┘    └──────────────────┘    └─────────────────┘    └─────────────────┘
```

**Phase 1:** PDF → 300 DPI WebP images  
**Phase 2:** Gemini Vision → zones (text/image/button/header) per page  
**Phase 3:** TTS → SMIL + XHTML + OPF → ZIP → `.epub`

---

## Step 1: Start FXL Workflow (Process PDF)

User opens Kitaboo Zoning Studio for a PDF. Frontend calls the process API; backend runs Phase 1 and Phase 2.

### 1.1 Frontend entry

**File:** `frontend/src/pages/KitabooZoningStudio.jsx`

- Route: `/kitaboo-studio/:pdfId` (see `frontend/src/App.jsx`).
- On mount, `POST /api/kitaboo/process/:pdfId` is called:

```javascript
// KitabooZoningStudio.jsx — initWorkflow
const response = await api.post(`/kitaboo/process/${pdfId}`, {}, { timeout: 600000 });
setPages(response.data.data.pages);
setJobId(response.data.data.jobId);
```

### 1.2 Backend route

**File:** `backend/src/routes/kitabooRoutes.js`

```javascript
// POST /api/kitaboo/process/:pdfId
router.post('/process/:pdfId', async (req, res) => {
  const { pdfId } = req.params;
  const pdfDoc = await PdfDocumentModel.findById(pdfId);
  const jobId = Date.now().toString();
  const result = await KitabooFxlService.processPdf(jobId, pdfDoc.file_path, pdfId);
  return successResponse(res, result);
});
```

### 1.3 Process PDF (Phase 1 + 2)

**File:** `backend/src/services/KitabooFxlService.js`

**Function:** `KitabooFxlService.processPdf(jobId, pdfPath, pdfId)`

```javascript
static async processPdf(jobId, pdfPath, pdfId) {
  // Phase 1: PDF → 300 DPI WebP
  const normalizedAssets = await this.normalizeToWebP(pdfPath, webpDir);

  // Phase 2: Zones — use saved zones if any, else Gemini
  const existingZones = await KitabooZoneModel.getZonesByPdfId(pdfId);
  if (Object.keys(existingZones).length > 0) {
    finalZones = normalizedAssets.map((_, index) => existingZones[index + 1] || []);
  } else {
    finalZones = await this.performAutomatedZoning(normalizedAssets, jobId);
    for (let i = 0; i < finalZones.length; i++) {
      await KitabooZoneModel.saveZones(pdfId, i + 1, finalZones[i]);
    }
  }

  return { jobId, pages: normalizedAssets.map((asset, index) => ({
    pageNumber: index + 1,
    imagePath: `/html_intermediate/kitaboo_${pdfId}/webp/${asset.fileName}`,
    dimensions: asset.dimensions,
    zones: finalZones[index] || []
  })) };
}
```

### 1.4 Phase 1: Normalize to WebP

**File:** `backend/src/services/KitabooFxlService.js`  
**Function:** `KitabooFxlService.normalizeToWebP(pdfPath, outputDir)`

- Renders PDF pages via `PdfExtractionService.renderPagesAsImages(pdfPath, outputDir)`.
- Converts each image to WebP with Sharp (quality 90), writes under `outputDir`, returns `{ path, fileName, dimensions }` per page.

**Rendering used:**  
**File:** `backend/src/services/pdfExtractionService.js`  
**Function:** `PdfExtractionService.renderPagesAsImages(pdfFilePath, outputDir)`  
- Uses pdfjs-dist (and optionally Puppeteer) to render each page at target DPI and write PNG/WebP under `outputDir`.

### 1.5 Phase 2: Automated zoning (Gemini)

**File:** `backend/src/services/KitabooFxlService.js`  
**Function:** `KitabooFxlService.performAutomatedZoning(assets, jobId)`

- For each page image, calls `GeminiService.generateContent([{ text: prompt }, { inlineData: image }])`.
- Prompt asks for a JSON array of zones: `type`, `content`, `id`, `box_2d` (normalized 0–1000).
- Converts `box_2d` to pixel coordinates using `asset.dimensions`, appends to `allZones`.

### 1.6 Zone persistence

**File:** `backend/src/models/KitabooZone.js`

- `KitabooZoneModel.saveZones(pdfId, pageNumber, zones)` — replace zones for one page in DB.
- `KitabooZoneModel.getZonesByPdfId(pdfId)` — returns `{ [pageNumber]: zones[] }`.

---

## Step 2: Zoning Studio (Edit, Split, Save)

User edits zones on the canvas, optionally splits by word/sentence, and saves.

### 2.1 Save current page zones

**Frontend:** `frontend/src/pages/KitabooZoningStudio.jsx`  
**Function:** `handleSave` (e.g. “Save Current Page” button)

```javascript
await api.post(`/kitaboo/save-zones/${pdfId}/${currentPage + 1}`, {
  zones: canvasZones  // from fabricCanvas.getObjects() → .data, left, top, width, height
});
```

**Backend:** `backend/src/routes/kitabooRoutes.js`  
**Route:** `POST /api/kitaboo/save-zones/:pdfId/:pageNumber`  
**Body:** `{ zones: Array }`

```javascript
// kitabooRoutes.js
const result = await KitabooFxlService.saveManualZones(
  parseInt(pdfId), parseInt(pageNumber), zones
);
```

**Service:** `backend/src/services/KitabooFxlService.js`  
**Function:** `KitabooFxlService.saveManualZones(pdfId, pageNumber, zones)`  
- Calls `KitabooZoneModel.saveZones(pdfId, pageNumber, zones)`.

### 2.2 Split zones by word/sentence

**Frontend:** `frontend/src/pages/KitabooZoningStudio.jsx`  
**Function:** `drawAtSelectedLevel` (“Draw at selected level” button)

- If 2+ zones selected → calls `mergeZones()` first.
- Builds `selectedIdsToSend` from current selection (or merged zone).
- Sends all canvas zones + optional `selectedIds`:

```javascript
const res = await api.post(
  `/kitaboo/split-zones-by-level/${pdfId}/${currentPage + 1}`,
  { syncLevel, useAI, zones: zonesToSplit, selectedIds: selectedIdsToSend },
  { timeout: useAI ? 120000 : 10000 }
);
setPages(prev => { /* replace current page zones with res.data.data.zones */ });
initCanvas(newPage);
```

**Backend:** `backend/src/routes/kitabooRoutes.js`  
**Route:** `POST /api/kitaboo/split-zones-by-level/:pdfId/:pageNumber`  
**Body:** `{ syncLevel: 'word'|'sentence', useAI?: boolean, zones?: Array, selectedIds?: string[] }`

```javascript
const result = await KitabooFxlService.splitZonesBySyncLevel(
  parseInt(pdfId, 10), parseInt(pageNumber, 10),
  syncLevel === 'sentence' ? 'sentence' : 'word',
  !!useAI,
  zonesFromClient,
  selectedIds
);
```

**Service:** `backend/src/services/KitabooFxlService.js`  
**Function:** `KitabooFxlService.splitZonesBySyncLevel(pdfId, pageNumber, syncLevel, useAI, zonesFromClient, selectedIds)`

- **Proportional (useAI = false):**
  - If `selectedIds` is non-empty, only zones with id in `selectedIds` are split; others kept.
  - **Word:** `content.split(/\s+/)` → one zone per word, ids `zone.id_w0`, `zone.id_w1`, …
  - **Sentence:** `content.split(/(?<=[.!?])\s+/)` → one zone per sentence, ids `zone.id_s0`, `zone.id_s1`, …
  - Chunks get new `x,y,w,h` (proportional within original zone).
- **AI (useAI = true):** Loads page WebP, calls Gemini with zones context; returns word/sentence boxes in pixel coords. Used only for the non-selected path (all text zones) today.

Return value: `{ zones }` — full page zone list (split zones replace originals when `selectedIds` is used).

---

## Step 3: Publish (Assemble FXL EPUB)

User clicks “Export FXL EPUB 3”. Frontend calls publish; backend loads zones and assets and runs Phase 3.

### 3.1 Frontend trigger

**File:** `frontend/src/pages/KitabooZoningStudio.jsx`  
**Function:** `publishEpub` (e.g. “Export FXL EPUB 3” button)

```javascript
const response = await api.post(`/kitaboo/publish/${pdfId}`, { jobId, syncLevel });
// response.data.data.epubPath or fullPath
```

### 3.2 Backend route

**File:** `backend/src/routes/kitabooRoutes.js`  
**Route:** `POST /api/kitaboo/publish/:pdfId`  
**Body:** `{ jobId?: string, syncLevel?: 'word'|'sentence' }`

- Loads zones: `KitabooZoneModel.getZonesByPdfId(pdfId)`.
- Resolves WebP dir: `html_intermediate/kitaboo_${jobId}/webp` (fallback to `kitaboo_${pdfId}`).
- Builds `pagesData`: for each WebP file, `{ imagePath, dimensions, zones: zonesByPage[pageNum] }`.
- Calls assembly:

```javascript
const epubPath = await KitabooFxlService.assembleFxlEpub(
  effectiveJobId, pagesData, { syncLevel: syncLevel || 'word' }
);
return successResponse(res, { epubPath: path.basename(epubPath), fullPath: epubPath });
```

### 3.3 Phase 3: Assemble FXL EPUB

**File:** `backend/src/services/KitabooFxlService.js`  
**Function:** `KitabooFxlService.assembleFxlEpub(jobId, pagesData, options)`

**Options:** `{ syncLevel = 'word' }`

High-level loop per page:

1. Copy page WebP → `EPUB/images/page{N}.webp`.
2. Compute `textZones` from `page.zones` (sorted by `readingOrder`).
3. **TTS:** `pageText = textZones.map(z => z.content).join(' ')` → `TtsService.synthesizePageAudio({ text: pageText, audioOutPath })` → MP3 + `timings[]` (word-level `startTimeSec`, `endTimeSec`).
4. **SMIL fragments:** From `ttsResult.timings` and `textZones`:
   - **Word level:** one fragment per word, `id = zone.id_w{i}`, start/end from timings.
   - **Sentence level:** one fragment per zone, id = `zone.id`, start = first word start, end = last word end.
5. **SMIL file:** `EpubGenerator.generateFxlSmil({ xhtmlFileName, audioFileName, jobId, pageNum }, smilFragments)` → write `page{N}.smil`.
6. **XHTML file:** `EpubGenerator.generateFxlPage({ width, height, imageName, pageNum }, page.zones, { syncLevel })` → write `page{N}.xhtml`.
7. Register in manifest: `page{N}`, `smil{N}`, `audio{N}`, `img{N}`; spine `page{N}`; media-overlay link when SMIL exists.

Then:

- Write **CSS:** `EpubGenerator.generateFxlCss()` → `EPUB/css/style.css`.
- Build **OPF:** metadata (title, creator, language, `media:duration`, `media:active-class`), manifest, spine.
- Write **nav.xhtml**, **META-INF/container.xml**, **mimetype**.
- Zip temp dir (JSZip) → `epub_output/fxl_${jobId}/kitaboo_fxl_${jobId}.epub`.

---

## Step 4: TTS (Word-Level Timings)

**File:** `backend/src/services/TtsService.js`  
**Function:** `TtsService.synthesizePageAudio({ text, audioOutPath, voice })`

- Uses Google Cloud Text-to-Speech (or fallback) with `enableTimePointing: ['WORD']`.
- Gets one timepoint per word; builds `timings[]` with `endTimeSec = next start` (last word: `start + 0.35`).
- Writes MP3 to `audioOutPath`, returns `{ audioFilePath, timings }`.

---

## Step 5: XHTML / SMIL / CSS Generation

**File:** `backend/src/utils/epubGenerator.js`

### 5.1 XHTML — `EpubGenerator.generateFxlPage(pageData, zones, options)`

- **pageData:** `{ width, height, imageName, pageNum }`.
- **zones:** array of `{ id, type, x, y, w, h, content, readingOrder }`.
- **options:** `{ syncLevel: 'word'|'sentence' }`.

**Word level:**

- One word: one `<span id="{zone.id}" class="smil-target">` + one `<span class="visible-word">…</span>`.
- Many words: one pair per word, `id = zone.id_w{i}`, positions derived from zone width/word length.

**Sentence level:**

- One pair per zone: `id = zone.id`, content = full zone text.

Also emits an SVG overlay of rects for each zone (`id="svg_{zone.id}"`).

### 5.2 SMIL — `EpubGenerator.generateFxlSmil(data, fragments)`

- **data:** `{ xhtmlFileName, audioFileName, jobId, pageNum }`.
- **fragments:** `{ id, startTime, endTime }[]`.

Each fragment becomes a `<par>`: `<text src="${xhtmlFileName}#${id}"/>` and `<audio src="audio/${audioFileName}" clipBegin="…" clipEnd="…"/>`.

### 5.3 CSS — `EpubGenerator.generateFxlCss()`

- Page layout, `.bg-img`, `.page-container`.
- `.smil-target` transparent; `.smil-target.-epub-media-overlay-active + .visible-word` gets yellow highlight (`#FFF59D`, `mix-blend-mode: multiply`) for read-aloud sync.

---

## File Reference Summary

| Step / Output       | File(s)                                                                 | Main function / usage |
|--------------------|-------------------------------------------------------------------------|------------------------|
| Process PDF        | `backend/src/routes/kitabooRoutes.js`                                   | `POST /api/kitaboo/process/:pdfId` → `KitabooFxlService.processPdf` |
| Phase 1 WebP       | `KitabooFxlService.js`, `pdfExtractionService.js`                      | `normalizeToWebP`, `PdfExtractionService.renderPagesAsImages` |
| Phase 2 Zoning     | `KitabooFxlService.js`, `geminiService.js`                             | `performAutomatedZoning`, `GeminiService.generateContent` |
| Zones DB           | `backend/src/models/KitabooZone.js`                                    | `saveZones`, `getZonesByPdfId` |
| Save zones         | `kitabooRoutes.js`, `KitabooFxlService.js`                             | `POST /api/kitaboo/save-zones/:pdfId/:pageNumber`, `saveManualZones` |
| Split by level     | `kitabooRoutes.js`, `KitabooFxlService.js`                              | `POST /api/kitaboo/split-zones-by-level/...`, `splitZonesBySyncLevel` |
| Publish            | `kitabooRoutes.js`, `KitabooFxlService.js`                              | `POST /api/kitaboo/publish/:pdfId`, `assembleFxlEpub` |
| TTS                | `backend/src/services/TtsService.js`                                   | `synthesizePageAudio` |
| XHTML / SMIL / CSS | `backend/src/utils/epubGenerator.js`                                   | `generateFxlPage`, `generateFxlSmil`, `generateFxlCss` |
| Studio UI          | `frontend/src/pages/KitabooZoningStudio.jsx`                           | Process, Save, Draw at level, Publish buttons and canvas |

---

## API Quick Reference

| Method | Path | Body | Purpose |
|--------|------|------|---------|
| POST   | `/api/kitaboo/process/:pdfId` | `{}` | Run Phase 1+2, return `{ jobId, pages }` |
| POST   | `/api/kitaboo/save-zones/:pdfId/:pageNumber` | `{ zones }` | Persist zones for one page |
| POST   | `/api/kitaboo/split-zones-by-level/:pdfId/:pageNumber` | `{ syncLevel, useAI?, zones?, selectedIds? }` | Split zones by word/sentence, return `{ zones }` |
| POST   | `/api/kitaboo/publish/:pdfId` | `{ jobId?, syncLevel? }` | Build FXL EPUB, return `{ epubPath, fullPath }` |
