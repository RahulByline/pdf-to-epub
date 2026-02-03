/**
 * Kitaboo-style FXL EPUB 3 generator: XHTML overlay + SMIL + CSS.
 *
 * =============================================================================
 * 1. CORE ARCHITECTURAL PIPELINE
 * =============================================================================
 * The system operates through a three-phase automated workflow:
 *
 *   Phase 1 (Normalization): PDF pages are rendered into high-resolution (300 DPI)
 *   WebP images to serve as the visual background of the EPUB.
 *
 *   Phase 2 (Zoning): The system uses Gemini Vision AI to identify "zones" (text,
 *   images, buttons) and extract their precise pixel coordinates (x, y, w, h).
 *
 *   Phase 3 (Assembly): The final stage integrates Text-to-Speech (TTS) to generate
 *   audio and timing files (SMIL), which are then bundled into the EPUB container.
 *
 * =============================================================================
 * 2. THE "KITABOO SECRET": MULTI-LINE FRAGMENTATION
 * =============================================================================
 * The Problem: Traditional highlighting often creates a single large rectangular
 * block over a paragraph, which covers empty space and looks amateur.
 *
 * The Solution: For sentence-level synchronization, the pipeline produces
 * line-level fragments.
 *
 *   Atomic Wraps: The system emits a <span class="kitaboo-atomic-wrap"> for every
 *   individual line fragment of a sentence.
 *
 *   Shrink-Wrapping: The width and position of these boxes are "shrink-wrapped" to
 *   the actual text content so the highlight "hugs" the text exactly.
 *
 * =============================================================================
 * 3. SYNCHRONIZATION MECHANICS
 * =============================================================================
 * The "Read Aloud" feature is powered by the synchronization between XHTML IDs
 * and audio timestamps.
 *
 *   TTS Integration: TtsService utilizes Google Cloud TTS with enableTimePointing
 *   set to 'WORD' to get millisecond-accurate start and end times for every word.
 *
 *   SMIL Mapping: A SMIL file (Synchronized Multimedia Integration Language) acts
 *   as the bridge, linking one audio time-range to multiple XHTML fragment IDs
 *   simultaneously.
 *
 *   Sentence-Level Sync: For a sentence, the SMIL identifies the start time of the
 *   first word and the end time of the last word, triggering all associated line
 *   fragments at once.
 *
 * =============================================================================
 * 4. VISUAL PRESENTATION & BLENDING
 * =============================================================================
 *   Multiply Blending: The CSS uses mix-blend-mode: multiply for the active highlight.
 *
 *   Staining Effect: This "stains" the background WebP image with color while keeping
 *   the original image details and text visible underneath.
 *
 *   Transparent Layers: The overlay text is set to color: transparent, ensuring the
 *   user sees the high-quality text from the original PDF image rather than a
 *   lower-quality digital font overlay.
 *
 * =============================================================================
 * 5. KEY COMPONENTS REFERENCE
 * =============================================================================
 *   Component              | Responsibility
 *   -----------------------|--------------------------------------------------
 *   KitabooFxlService      | Orchestrates PDF processing, AI zoning, final assembly
 *   EpubGenerator (this)   | Generates the XHTML, SMIL, and CSS for the EPUB
 *   TtsService             | Handles audio synthesis and word-level time-pointing
 *   Zoning Studio          | Frontend UI for manually editing/splitting AI zones
 *
 * =============================================================================
 * XHTML IMPLEMENTATION (FLAT)
 * =============================================================================
 * Each segment = smil-target + visible-word pair. For line fragments we emit
 * <span class="smil-target kitaboo-atomic-wrap"> with shrink-wrapped (x,y,w,h).
 * SMIL links one time-range to all fragment IDs of a sentence so they light up
 * simultaneously. CSS: -epub-media-overlay-active on target; sibling .visible-word
 * gets #FFF59D + mix-blend-mode: multiply.
 */
export class EpubGenerator {
  /**
   * Normalize whitespace for display (collapse newlines/multiple spaces to single space)
   */
  static normalizeDisplayText(text) {
    if (text == null || text === '') return '';
    return String(text).replace(/\s+/g, ' ').trim();
  }

  /**
   * Helper to escape special XML characters
   */
  static escapeXml(unsafe) {
    if (!unsafe) return '';
    return unsafe.replace(/[<>&"']/g, (m) => {
      switch (m) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '"': return '&quot;';
        case "'": return '&apos;';
        default: return m;
      }
    });
  }

  /**
   * Generates XHTML content for a single FXL page.
   * @param {Object} pageData - Data for the page
   * @param {Array} zones - Array of zone objects
   * @param {Object} options - Generation options
   * @returns {string} XHTML string
   */
  static generateFxlPage(pageData, zones, options = {}) {
    const { width, height, imageName, pageNum } = pageData;
    const { syncLevel = 'word' } = options;

    const dim = (z) => ({
      x: Number(z.x ?? z.left ?? 0),
      y: Number(z.y ?? z.top ?? 0),
      w: Number(z.w ?? z.width ?? 0),
      h: Number(z.h ?? z.height ?? 0)
    });

    const atomicHtml = (zones || [])
      .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0))
      .map((zone, zoneIdx) => {
        if (zone.type === 'image') return '';
        const { x, y, w, h } = dim(zone);
        const spanId = (zone.id != null && String(zone.id).trim() !== '') ? String(zone.id) : `p${pageNum}_z${zoneIdx}`;

        const fontSize = Math.max(12, Math.min(h * 0.8, 40));

        if (syncLevel === 'word') {
          // Handle multi-line fragments (Kitaboo "Secret" for paragraph highlighting)
          if (zone.isLineFragment && zone.baseZoneId) {
            const escapedContent = EpubGenerator.escapeXml(EpubGenerator.normalizeDisplayText(zone.content));
            const commonStyle = `position:absolute; top:${y}px; left:${x}px; width:${w}px; height:${h}px;`;
            return `
            <span id="${spanId}" class="smil-target kitaboo-atomic-wrap" data-base-id="${zone.baseZoneId}" data-line-index="${zone.lineIndex || 0}" style="${commonStyle}" aria-hidden="true"></span>
            <span class="visible-word" style="${commonStyle} font-size:${fontSize}px;">${escapedContent}</span>`;
          }
          const words = (zone.content || '').split(/\s+/).filter(t => t.length > 0);
          const isAlreadyWordLevel = words.length <= 1;
          if (isAlreadyWordLevel && words.length === 1) {
            const escapedWord = EpubGenerator.escapeXml(EpubGenerator.normalizeDisplayText(words[0]));
            const commonStyle = `position:absolute; top:${y}px; left:${x}px; width:${w}px; height:${h}px;`;
            return `
            <span id="${spanId}" class="smil-target" style="${commonStyle}" aria-hidden="true"></span>
            <span class="visible-word" style="${commonStyle} font-size:${fontSize}px;">${escapedWord}</span>`;
          }
          const avgWordWidth = w / Math.max(1, words.length);
          return words.map((word, idx) => {
            const wordId = `${spanId}_w${idx}`;
            const wx = x + (idx * avgWordWidth);
            const escapedWord = EpubGenerator.escapeXml(EpubGenerator.normalizeDisplayText(word));
            const commonStyle = `position:absolute; top:${y}px; left:${wx}px; width:${avgWordWidth}px; height:${h}px;`;
            return `
            <span id="${wordId}" class="smil-target" style="${commonStyle}" aria-hidden="true"></span>
            <span class="visible-word" style="${commonStyle} font-size:${fontSize}px;">${escapedWord}</span>`;
          }).join('');
        } else {
          if (zone.isLineFragment && zone.baseZoneId) {
            const escapedContent = EpubGenerator.escapeXml(EpubGenerator.normalizeDisplayText(zone.content));
            const commonStyle = `position:absolute; top:${y}px; left:${x}px; width:${w}px; height:${h}px;`;
            return `
            <span id="${spanId}" class="smil-target kitaboo-atomic-wrap" data-base-id="${zone.baseZoneId}" data-line-index="${zone.lineIndex || 0}" style="${commonStyle}" aria-hidden="true"></span>
            <span class="visible-word" style="${commonStyle} font-size:${fontSize}px;">${escapedContent}</span>`;
          }
          const escapedContent = EpubGenerator.escapeXml(EpubGenerator.normalizeDisplayText(zone.content));
          const commonStyle = `position:absolute; top:${y}px; left:${x}px; width:${w}px; height:${h}px;`;
          return `
          <span id="${spanId}" class="smil-target" style="${commonStyle}" aria-hidden="true"></span>
          <span class="visible-word" style="${commonStyle} font-size:${fontSize}px;">${escapedContent}</span>`;
        }
      })
      .join('');

    const svgOverlayHtml = (zones || []).map(zone => {
      const { x, y, w, h } = dim(zone);
      let dataAttrs = '';
      if (zone.enrichmentType === 'Audio') dataAttrs += ` data-audio="${zone.enrichmentValue}"`;
      if (zone.enrichmentType === 'Video') dataAttrs += ` data-video="${zone.enrichmentValue}"`;
      if (zone.enrichmentType === 'Popup') dataAttrs += ` data-popup="${(zone.enrichmentValue || '').replace(/"/g, '&quot;')}"`;

      return `
            <rect id="svg_${zone.id}" 
                  class="zone zone-${zone.type}" 
                  x="${x}" y="${y}" width="${w}" height="${h}" 
                  fill="transparent" 
                  ${dataAttrs} />`;
    }).join('');

    return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=${width}, height=${height}"/>
    <title>Page ${pageNum}</title>
    <link rel="stylesheet" type="text/css" href="css/style.css" />
</head>
<body>
    <div class="page-container" style="width:${width}px; height:${height}px;">
        <img src="images/${imageName}" class="bg-img" alt="Background Page ${pageNum}"/>
        
        <!-- Kitaboo Atomic Text Layer -->
        ${atomicHtml}

        <!-- SVG Interaction Layer -->
        <svg class="overlay" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
            ${svgOverlayHtml}
        </svg>
    </div>
</body>
</html>`;
  }

  /**
   * Kitaboo-style SMIL normalization: monotonic clipBegin, min duration (50ms floor to avoid stretch),
   * optional Silero VAD: never start highlight inside silence (clamp to end of silence).
   * Optional audioDurationSec: scale all timings so last fragment ends at audio duration
   * (prevents TTS drift when minDurationSec stretches total beyond actual audio).
   * @param {Array} fragments - [{id, startTime, endTime}]
   * @param {Object} options - { minDurationSec: 0.2, silencePeriods: [{start, end}], audioDurationSec }
   * @returns {Array} Normalized fragments
   */
  static normalizeFragmentsForSmil(fragments, options = {}) {
    const { minDurationSec = 0.001, silencePeriods = [], audioDurationSec, preserveReadingOrder = false, preserveOriginalTimes = false } = options;
    const raw = (fragments || [])
      .filter((f) => {
      const id = f?.id;
      const s = parseFloat(f?.startTime);
      const e = parseFloat(f?.endTime);
      return id != null && String(id).trim() !== '' && !Number.isNaN(s) && !Number.isNaN(e);
    });
    if (!preserveReadingOrder) {
      raw.sort((a, b) => (parseFloat(a.startTime) || 0) - (parseFloat(b.startTime) || 0));
    }
    const out = [];
    let prevEnd = 0;
    for (const f of raw) {
      // When preserveOriginalTimes (reading order): keep original clip times so reader can seek as needed
      const rawStart = parseFloat(f.startTime);
      let start = preserveOriginalTimes ? rawStart : Math.max(rawStart, prevEnd);
      let end = parseFloat(f.endTime);
      if (end <= start) end = start + minDurationSec;
      if (end - start < minDurationSec) end = start + minDurationSec;
      // Silero VAD: clamp start out of silence
      if (silencePeriods && silencePeriods.length > 0) {
        const inSilence = silencePeriods.find((s) => start >= s.start && start < s.end);
        if (inSilence) {
          start = inSilence.end;
          if (end <= start) end = start + minDurationSec;
        }
      }
      out.push({ ...f, startTime: Number(start.toFixed(3)), endTime: Number(end.toFixed(3)) });
      prevEnd = end;
    }
    // Anchor last fragment to target. Only scale DOWN (scale < 1) — scaling up causes lag.
    if (audioDurationSec != null && audioDurationSec > 0 && out.length > 0) {
      const lastEnd = out[out.length - 1].endTime;
      const targetEnd = audioDurationSec;
      const scale = targetEnd / lastEnd;
      if (scale < 1 - 0.0001) {
        return out.map((f) => ({
          ...f,
          startTime: Number((parseFloat(f.startTime) * scale).toFixed(3)),
          endTime: Number((parseFloat(f.endTime) * scale).toFixed(3))
        }));
      }
    }
    return out;
  }

  /**
   * Generates SMIL content for a single FXL page.
   * Enforces: clipBegin always increases, min duration 200ms (Kitaboo-style), optional anticipatory offset.
   * @param {Object} data - Data for the SMIL file {xhtmlFileName, audioFileName, jobId, pageNum}
   * @param {Array} fragments - Array of fragments {id, startTime, endTime}
   * @param {Object} smilOptions - { minDurationSec: 0.2, anticipatoryOffsetSec: 0.05 }
   * @returns {string} SMIL XML string
   */
  static generateFxlSmil(data, fragments, smilOptions = {}) {
    const { xhtmlFileName, audioFileName, jobId, pageNum } = data;
    const { minDurationSec = 0.001, anticipatoryOffsetSec = 0, silencePeriods, audioDurationSec } = smilOptions;

    // Order = Zone Properties READING ORDER (passed from assembly); preserve original clip times
    const normalized = EpubGenerator.normalizeFragmentsForSmil(fragments, {
      minDurationSec,
      silencePeriods,
      audioDurationSec,
      preserveReadingOrder: true,
      preserveOriginalTimes: true
    });
    const validFragments = normalized.filter((f) => (f.endTime - f.startTime) >= minDurationSec);

    if (validFragments.length > 0 && pageNum === 11) {
      const order = validFragments.map((f) => `${f.id}@${Number(f.startTime).toFixed(2)}s`).join(' → ');
      console.log(`[EpubGenerator] page11.smil par order (reading order): ${order}`);
    }

    // Do NOT use anticipatory offset on clipBegin — it plays previous word's audio and causes overlap/drift.
    // clipBegin/clipEnd must match actual spoken segment boundaries.
    const parElements = validFragments
      .map((frag) => {
        const start = parseFloat(frag.startTime);
        const end = parseFloat(frag.endTime);
        const clipBeginSec = Math.max(0, start);
        const clipEndSec = Math.max(clipBeginSec + 0.001, end);
        const clipBegin = `${clipBeginSec.toFixed(3)}s`;
        const clipEnd = `${clipEndSec.toFixed(3)}s`;
        const safeId = String(frag.id).replace(/"/g, '&quot;');

        return `      <par id="par_${safeId}">
        <text src="${xhtmlFileName}#${frag.id}"/>
        <audio src="audio/${audioFileName}" clipBegin="${clipBegin}" clipEnd="${clipEnd}"/>
      </par>`;
      })
      .join('\n');

    const totalDuration = validFragments.length > 0
      ? Math.max(...validFragments.map((f) => parseFloat(f.endTime)))
      : 0;
    return `<?xml version="1.0" encoding="UTF-8"?>
<smil xmlns="http://www.w3.org/2001/SMIL20/" xmlns:epub="http://www.idpf.org/2007/ops" version="3.0">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${jobId}-page-${pageNum}"/>
    <meta name="dtb:totalElapsedTime" content="${totalDuration.toFixed(3)}"/>
  </head>
  <body>
    <seq id="seq_${pageNum}" epub:textref="${xhtmlFileName}">
${parElements}
    </seq>
  </body>
</smil>`;
  }

  /**
   * Generates the standard FXL CSS content.
   * Thorium-optimized version to fix highlight visibility issues.
   * @returns {string} CSS string
   */
  static generateFxlCss() {
    return `
/* 1. Reset Thorium Defaults */
:root {
    -epub-media-overlay-active-color: transparent !important;
}

* { margin: 0; padding: 0; box-sizing: border-box; }
body { margin: 0; padding: 0; background-color: #FFFFFF; overflow: hidden; }

.page-container {
    position: relative;
    overflow: hidden;
    margin: 0 auto;
    /* Do NOT add isolation: isolate here - it breaks Thorium blending */
}

.bg-img {
    position: absolute;
    top: 0; left: 0; width: 100%; height: 100%;
    z-index: 1; /* Bottom Layer */
    display: block;
}

/* 2. The Atomic Wrapper (No Isolation!) */
.kitaboo-atomic-wrap {
    position: absolute;
    z-index: 10;
    pointer-events: none;
    /* Do NOT add isolation: isolate here */
}

/* 3. The Target – keep as block so Thorium can attach -epub-media-overlay-active */
.smil-target {
    display: block;
    background: transparent !important;
    pointer-events: none;
    z-index: 5;
}

/* Kill Thorium's default highlight only on the TARGET, not on .visible-word */
.smil-target.-epub-media-overlay-active,
.smil-target.smilActive,
.smil-target.readium-smil-active {
    background-color: transparent !important;
    background: none !important;
    outline: none !important;
}

/* 4. The Active Highlight – yellow stain only, no overlay text (image has the text) */
.smil-target.-epub-media-overlay-active + .visible-word,
.smil-target.smilActive + .visible-word,
.smil-target.readium-smil-active + .visible-word {
    background-color: #FFF59D !important; /* Solid Yellow */
    mix-blend-mode: multiply !important; /* Stains the background image */
    color: transparent !important; /* No overlay text – user sees text from the image */
    -webkit-text-fill-color: transparent !important;
    opacity: 1 !important; /* Required for Thorium blending */
    border-radius: 4px;
    padding: 0 4px;
}

/* 5. The Normal State */
.visible-word {
    color: transparent !important;
    -webkit-text-fill-color: transparent !important;
    background-color: transparent !important;
    transition: background-color 0.1s ease;
    position: absolute;
    z-index: 10;
    pointer-events: none;
    user-select: none;
    white-space: nowrap;
}
`;
  }
}
