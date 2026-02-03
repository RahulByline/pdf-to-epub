import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import pdfParse from 'pdf-parse';
import { PdfExtractionService } from './pdfExtractionService.js';
import { GeminiService } from './geminiService.js';
import { getHtmlIntermediateDir, getEpubOutputDir } from '../config/fileStorage.js';
import { KitabooZoneModel } from '../models/KitabooZone.js';
import { v4 as uuidv4 } from 'uuid';

import archiver from 'archiver';
import { createWriteStream } from 'fs';
import { execSync } from 'child_process';

import { EpubGenerator } from '../utils/epubGenerator.js';
import { sanitizeZoneText } from '../utils/zoneTextSanitizer.js';
import { getPageBoundaries, getProportionalBoundaries, extractAudioSlice, splitAudioByPageBoundaries } from '../utils/audioSplitter.js';
import { TtsService } from './TtsService.js';
import { aeneasService } from './aeneasService.js';
import { whisperAlignmentService } from './whisperAlignmentService.js';
import { sileroVadService } from './sileroVadService.js';
import mfaService from './mfaService.js';

/**
 * Kitaboo-style Fixed Layout (FXL) Service
 * Implements a 100% automated engine for pixel-perfect EPUB 3 conversion.
 *
 * =============================================================================
 * THE "KITABOO SECRET" — Post-Processing and Mapping Layer
 * =============================================================================
 * Solves the "Human Narration Paradox": humans don't speak like machines,
 * but EPUB readers expect machine-like precision.
 *
 * 1. Sliding Window Scoring (aeneasService.mapFragmentsToIds)
 *    Expected timestamp from position; search limited to +/- 5 segments.
 *    Prevents "jump-ahead" when the same word appears many times.
 *
 * 2. Silence Snapping (aeneasService.refineWithZeroCrossing / snapToNearestSilence)
 *    -35dB detection; snap sentence end to start of next silence.
 *
 * 3. Weighted Word Propagation (aeneasService.propagateWordTimings)
 *    Min duration for short words; punctuation padding; weighted character counts.
 *
 * 4. Fragment Multi-Line Logic (splitZonesBySyncLevel / expandZonesToSentenceLevel)
 *    Line-based fragments so highlight follows text line-by-line in FXL.
 *
 * 5. CBR Normalization (aeneasService.normalizeAudio)
 *    VBR → CBR WAV 16kHz before alignment to fix HTML5 duration drift.
 *
 * 6. Audio–Page Association (Global Offset Mapping)
 *    When one long audio is used for the whole book: run alignment ONCE on full
 *    audio + ALL book text; map results back to pages by zone id (p1_, p2_, ...).
 *    Never run Aeneas page-by-page with full-book audio + one page's text (would
 *    stretch highlights to fill the whole file — "duration stretching").
 *
 * =============================================================================
 * GLOBAL ALIGNMENT STRATEGY (Phases 1–4)
 * =============================================================================
 * Phase 1 — Global Text Aggregation: Build combinedSegments from all pages'
 *    textZones (id + text); one "master" list in reading order.
 * Phase 2 — Single-Pass Aeneas: Run alignPlainSegments(fullAudio, combinedSegments)
 *    once; aba_no_zero=True and aba_percent_value=0.5 to avoid ghost segments.
 * Phase 3 — Refinement: Silence snapping (snapToNearestSilence) on full narration
 *    so highlight end snaps to start of next silence (-35dB); applied in
 *    aeneasService.refinePlainSegmentResults after alignment.
 * Phase 4 — Page-Level Distribution: Filter results by getPageNumFromZoneId(p1_,
 *    p2_, ...); generate one SMIL per page with clipBegin/clipEnd from master
 *    timestamps; same narration.mp3 for all pages (offset secret).
 */
export class KitabooFxlService {
  /**
   * Process a PDF document through the Kitaboo FXL workflow
   * @param {string} jobId - The conversion job ID
   * @param {string} pdfPath - Path to the PDF file
   * @param {number} pdfId - The PDF document ID
   * @returns {Promise<Object>} Results of the conversion
   */
  /**
   * Get PDF page count (lightweight, no rendering). Used to skip Phase 1 when WebP cache is valid.
   */
  static async getPdfPageCount(pdfPath) {
    const pdfData = await fs.readFile(pdfPath);
    const result = await pdfParse(pdfData);
    return result.numpages || 0;
  }

  /**
   * Load existing WebP assets from disk (dimensions via sharp). Used when skipping Phase 1.
   */
  static async loadExistingWebpAssets(webpDir) {
    const files = await fs.readdir(webpDir);
    const webpFiles = files.filter(f => f.endsWith('.webp'));
    webpFiles.sort((a, b) => {
      const na = parseInt(a.match(/page_?(\d+)/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/page_?(\d+)/i)?.[1] || '0', 10);
      return na - nb;
    });
    const assets = [];
    for (const fileName of webpFiles) {
      const webpPath = path.join(webpDir, fileName);
      const metadata = await sharp(webpPath).metadata();
      assets.push({
        path: webpPath,
        fileName,
        dimensions: { width: metadata.width || 0, height: metadata.height || 0 }
      });
    }
    return assets;
  }

  /**
   * @param {string} jobId
   * @param {string} pdfPath
   * @param {string|number} pdfId
   * @param {(progress: number, currentStep: string) => void} [onProgress] - optional progress callback (0-100, step label)
   */
  static async processPdf(jobId, pdfPath, pdfId, onProgress) {
    const report = (p, step) => { if (typeof onProgress === 'function') onProgress(p, step); };
    console.log(`[KitabooFXL] Starting FXL workflow for PDF ${pdfId} (Job ${jobId})`);

    report(0, 'Starting...');
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const webpDir = path.join(intermediateDir, 'webp');
    await fs.mkdir(webpDir, { recursive: true });

    let normalizedAssets;
    try {
      report(5, 'Checking WebP cache...');
      const pdfPageCount = await this.getPdfPageCount(pdfPath);
      const existingWebps = await fs.readdir(webpDir).catch(() => []);
      const webpFiles = existingWebps.filter(f => f.endsWith('.webp'));
      webpFiles.sort((a, b) => {
        const na = parseInt(a.match(/page_?(\d+)/i)?.[1] || '0', 10);
        const nb = parseInt(b.match(/page_?(\d+)/i)?.[1] || '0', 10);
        return na - nb;
      });
      if (pdfPageCount > 0 && webpFiles.length === pdfPageCount) {
        console.log(`[KitabooFXL] Reusing existing WebP cache (${webpFiles.length} pages) — skipping Phase 1`);
        normalizedAssets = await this.loadExistingWebpAssets(webpDir);
      } else {
        throw new Error('Cache miss or page count mismatch');
      }
    } catch {
      // PHASE 1: High-Fidelity Ingestion (Normalization to 300 DPI WebP)
      report(5, 'Phase 1: Rendering PDF...');
      console.log(`[KitabooFXL] Phase 1: Normalizing PDF to 300 DPI WebP`);
      normalizedAssets = await this.normalizeToWebP(pdfPath, webpDir, report);
    }

    report(90, 'Phase 2: Automated zoning...');
    const existingZones = await KitabooZoneModel.getZonesByJobId(jobId);
    let finalZones = [];

    if (Object.keys(existingZones).length > 0) {
      console.log(`[KitabooFXL] Found existing zones in database for job ${jobId}`);
      finalZones = normalizedAssets.map((_, index) => existingZones[index + 1] || []);
    } else {
      console.log(`[KitabooFXL] Phase 2: Automated Zoning via Gemini`);
      finalZones = await this.performAutomatedZoning(normalizedAssets, jobId);
      for (let i = 0; i < finalZones.length; i++) {
        await KitabooZoneModel.saveZonesForJob(jobId, pdfId, i + 1, finalZones[i]);
      }
    }

    report(100, 'Complete');
    return {
      jobId,
      pages: normalizedAssets.map((asset, index) => ({
        pageNumber: index + 1,
        imagePath: `/html_intermediate/kitaboo_${jobId}/webp/${asset.fileName}`,
        dimensions: asset.dimensions,
        zones: finalZones[index] || []
      }))
    };
  }

  /**
   * Normalize zone IDs so they are unique across all pages: p{pageNumber}_z{index} by reading order.
   * Preserves suffix _s0, _w0, _frag0 etc for sentence/word/fragment IDs.
   */
  static normalizeZoneIdsForPage(pageNumber, zones) {
    if (!zones?.length) return zones;
    const sorted = [...zones].sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0));
    return sorted.map((z, i) => {
      const base = `p${pageNumber}_z${i + 1}`;
      const oldId = (z.id && typeof z.id === 'string') ? z.id : '';
      const suffix = oldId.match(/(_s\d+(_frag\d+)?|_w\d+)$/)?.[0] || '';
      return { ...z, id: base + suffix };
    });
  }

  /**
   * Save manual adjustments from the studio (job-scoped).
   * Normalizes zone IDs to p{page}_z{index} so they are unique across all pages.
   */
  static async saveManualZones(jobId, pdfId, pageNumber, zones) {
    const normalized = KitabooFxlService.normalizeZoneIdsForPage(pageNumber, zones || []);
    await KitabooZoneModel.saveZonesForJob(jobId, pdfId, pageNumber, normalized);
    return { success: true, zones: normalized };
  }

  /**
   * Phase 1: Convert PDF pages to 300 DPI WebP images
   * Writes to a temp file then renames to avoid Windows "Invalid argument" / file-lock when overwriting.
   * @param {(p: number, step: string) => void} [onProgress] - optional progress callback (0-100, step)
   */
  static async normalizeToWebP(pdfPath, outputDir, onProgress) {
    const report = (p, step) => { if (typeof onProgress === 'function') onProgress(p, step); };
    report(10, 'Rendering PDF pages...');
    const renderResult = await PdfExtractionService.renderPagesAsImages(pdfPath, outputDir);
    const images = renderResult.images || [];
    const total = images.length;
    report(25, `Converting to WebP (0/${total})...`);

    const writeWebpWithRetry = async (imgPath, destPath) => {
      const tmpPath = destPath + '.tmp.' + Date.now();
      const delays = [0, 400, 800, 1500];
      for (let attempt = 0; attempt < delays.length; attempt++) {
        try {
          await sharp(imgPath)
            .webp({ quality: 90, lossless: false })
            .toFile(tmpPath);
          if (attempt > 0) await new Promise(r => setTimeout(r, delays[attempt]));
          await fs.unlink(destPath).catch(() => {});
          try {
            await fs.rename(tmpPath, destPath);
            return;
          } catch (renameErr) {
            if (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY') {
              try {
                await fs.copyFile(tmpPath, destPath);
                await fs.unlink(tmpPath).catch(() => {});
                return;
              } catch (_) {
                await fs.unlink(tmpPath).catch(() => {});
              }
            }
            throw renameErr;
          }
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          if (attempt < delays.length - 1) {
            await new Promise(r => setTimeout(r, delays[attempt + 1]));
          } else {
            throw err;
          }
        }
      }
    };

    const webpAssets = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const webpFileName = img.fileName.replace('.png', '.webp');
      const webpPath = path.join(outputDir, webpFileName);

      await writeWebpWithRetry(img.path, webpPath);
      report(25 + Math.round((65 * (i + 1)) / total), `Creating WebP ${i + 1}/${total}`);

      const metadata = await sharp(webpPath).metadata();

      webpAssets.push({
        path: webpPath,
        fileName: webpFileName,
        dimensions: {
          width: metadata.width,
          height: metadata.height
        }
      });

      await fs.unlink(img.path).catch(() => {});
    }

    return webpAssets;
  }

  /**
   * Split current page zones by sync level (word or sentence).
   * useAI=true (default): call Gemini vision for box positions (exact word/sentence boxes).
   * useAI=false: proportional split from zone content + bounds — deterministic, correct order.
   * zonesFromClient: if provided, use these as the current page zones (exactly what user sees); else load from DB.
   * selectedIds: optional array of zone ids; when provided and non-empty, only those zones are split; others are left as-is.
   */
  static async splitZonesBySyncLevel(jobId, pageNumber, syncLevel, useAI = true, zonesFromClient = null, selectedIds = null) {
    const pageNum = parseInt(pageNumber, 10);
    const currentZones = Array.isArray(zonesFromClient) && zonesFromClient.length > 0
      ? zonesFromClient
      : ((await KitabooZoneModel.getZonesByJobId(jobId))[pageNum] || []);
    const textZones = currentZones.filter(z => (z.type === 'text' || z.type === 'header') && (z.content || '').trim());
    const nonTextZones = currentZones.filter(z => z.type !== 'text' && z.type !== 'header');

    if (textZones.length === 0) {
      return { zones: currentZones };
    }

    const idSet = Array.isArray(selectedIds) && selectedIds.length > 0 ? new Set(selectedIds) : null;
    const textZonesSorted = [...textZones].sort((a, b) => {
      const roA = a.readingOrder ?? 999;
      const roB = b.readingOrder ?? 999;
      if (roA !== roB) return roA - roB;
      return (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0);
    });
    let textZonesToSplit = idSet ? textZonesSorted.filter(z => idSet.has(z.id)) : textZonesSorted;
    let currentZonesForSplit = currentZones;

    // When user selects Sentence but stored zones are word-level, merge words into paragraphs first
    // so the sentence split runs on full paragraph text (one zone per base → many sentence zones).
    if (syncLevel === 'sentence' && textZonesToSplit.length > 0) {
      const allWordLevel = textZonesToSplit.every(z => /_w\d+$/.test(String(z.id || '')));
      if (allWordLevel) {
        const byBase = {};
        textZonesToSplit.forEach(z => {
          const id = String(z.id || '');
          const m = id.match(/^(.+)_w(\d+)$/);
          if (!m) return;
          const [, base, idx] = m;
          if (!byBase[base]) byBase[base] = [];
          byBase[base][parseInt(idx, 10)] = z;
        });
        const paragraphZones = [];
        for (const base of Object.keys(byBase)) {
          const list = byBase[base].filter(Boolean);
          const ordered = list
            .map((z, i) => ({ z, i }))
            .sort((a, b) => a.i - b.i)
            .map(({ z }) => z);
          const contents = ordered.map(z => (z.content || '').trim()).filter(Boolean);
          const xMin = Math.min(...ordered.map(z => Number(z.x ?? z.left ?? 0)));
          const yMin = Math.min(...ordered.map(z => Number(z.y ?? z.top ?? 0)));
          const xMax = Math.max(...ordered.map(z => Number(z.x ?? z.left ?? 0) + Number(z.w ?? z.width ?? 0)));
          const yMax = Math.max(...ordered.map(z => Number(z.y ?? z.top ?? 0) + Number(z.h ?? z.height ?? 0)));
          paragraphZones.push({
            id: base,
            type: 'text',
            content: contents.join(' '),
            x: Math.round(xMin),
            y: Math.round(yMin),
            w: Math.round(xMax - xMin),
            h: Math.round(yMax - yMin),
            readingOrder: ordered[0]?.readingOrder ?? 999
          });
        }
        paragraphZones.sort((a, b) => (a.readingOrder ?? 999) - (b.readingOrder ?? 999));
        textZonesToSplit = paragraphZones;
        currentZonesForSplit = [...nonTextZones, ...paragraphZones].sort((a, b) => (a.readingOrder ?? 999) - (b.readingOrder ?? 999));
      }
    }

    const proportionalChunksByZoneId = {};
    let nextReadingOrder = 1;
    for (const zone of textZonesToSplit) {
      const content = (zone.content || '').trim();
      const zx = Number(zone.x) || 0;
      const zy = Number(zone.y) || 0;
      const zw = Number(zone.w) || 100;
      const zh = Number(zone.h) || 20;
      const chunks = [];

      if (syncLevel === 'word') {
        const words = content.split(/\s+/).filter(w => w.length > 0);
        if (words.length === 0) continue;
        const totalChars = words.reduce((s, w) => s + w.length, 0);
        
        // Kitaboo critical fix #4: Multi-line fragmentation — separate highlight zones per line
        // (shrink-wrapping by character count so highlight doesn't jump across whole block)
        const avgCharWidth = zw / Math.max(1, totalChars);
        const estimatedTotalWidth = totalChars * avgCharWidth;
        const estimatedLines = Math.max(1, Math.ceil(estimatedTotalWidth / zw));
        const lineHeight = Math.max(zh / estimatedLines, 12);
        
        // If text likely wraps (estimated width > zone width), create line fragments
        if (estimatedLines > 1 && words.length > 3) {
          // Group words into lines based on estimated character width
          const lines = [];
          let currentLine = [];
          let currentLineWidth = 0;
          
          for (let i = 0; i < words.length; i++) {
            const word = words[i];
            const wordCharWidth = word.length * avgCharWidth;
            const spaceWidth = i > 0 ? avgCharWidth * 0.5 : 0;
            const totalWordWidth = wordCharWidth + spaceWidth;
            
            // Check if word would exceed line width (with some tolerance)
            if (currentLine.length > 0 && currentLineWidth + totalWordWidth > zw * 0.95) {
              lines.push([...currentLine]);
              currentLine = [];
              currentLineWidth = 0;
            }
            
            currentLine.push({ word, charWidth: wordCharWidth });
            currentLineWidth += totalWordWidth;
          }
          
          if (currentLine.length > 0) {
            lines.push(currentLine);
          }
          
          // Create line fragments with shrink-wrapped widths
          let charOffset = 0;
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            const line = lines[lineIdx];
            const lineContent = line.map(w => w.word).join(' ');
            const lineCharCount = line.reduce((sum, w) => sum + w.word.length, 0);
            
            // Shrink-wrap calculation: width based on fragment characters
            const fragmentWidth = (lineCharCount / totalChars) * zw;
            
            // X-offset: start from zone x, but wrapped lines start at left margin
            const fragmentX = lineIdx === 0 ? zx : zx;
            
            // Y-offset: each line is offset by lineHeight
            const fragmentY = zy + (lineIdx * lineHeight);
            
            // Calculate precise width: from first word start to last word end
            // For first line: start at zone.x, end at zone.x + fragmentWidth
            // For wrapped lines: start at zone.x, end at zone.x + fragmentWidth
            const lineStartX = fragmentX;
            const lineEndX = fragmentX + fragmentWidth;
            const shrinkWrappedWidth = lineEndX - lineStartX;
            
            chunks.push({
              id: `${zone.id}_frag${lineIdx}`,
              type: 'text',
              content: lineContent,
              x: Math.round(lineStartX),
              y: Math.round(fragmentY),
              w: Math.round(Math.max(shrinkWrappedWidth, 20)), // Min 20px width
              h: Math.round(lineHeight),
              readingOrder: nextReadingOrder++,
              isLineFragment: true,
              baseZoneId: zone.id,
              lineIndex: lineIdx,
              totalLines: lines.length
            });
            
            charOffset += lineCharCount;
          }
        } else {
          // Single line: create traditional word-level chunks
          let x = zx;
          for (let i = 0; i < words.length; i++) {
            const word = words[i];
            const w = Math.max(8, Math.round(zw * (word.length / totalChars)));
            chunks.push({
              id: `${zone.id}_w${i}`,
              type: 'text',
              content: word,
              x: Math.round(x),
              y: Math.round(zy),
              w,
              h: zh,
              readingOrder: nextReadingOrder++
            });
            x += w;
          }
        }
        } else {
          // Sentence-level: split by . ! ? ; (sentence/clause boundaries). Fallbacks: semicolons (e.g. Image Credits), then newlines.
          let sentences = content.split(/(?<=[.!?])\s+/).filter(s => s.trim().length > 0);
          if (sentences.length <= 1 && (content || '').includes(';')) {
            sentences = content.split(/\s*;\s*/).map(s => s.trim()).filter(s => s.length > 0);
          }
          if (sentences.length <= 1 && (content || '').includes('\n')) {
            sentences = content.split(/\n+/).map(s => s.trim()).filter(s => s.length > 0);
          }
          const parts = sentences.length >= 1 ? sentences : [content];
          const totalChars = (content || '').split(/\s+/).filter(w => w.length > 0).reduce((s, w) => s + w.length, 0);
          
          for (let sentIdx = 0; sentIdx < parts.length; sentIdx++) {
            const sentence = parts[sentIdx].trim();
            const sentenceWords = sentence.split(/\s+/).filter(w => w.length > 0);
            const sentenceChars = sentenceWords.reduce((sum, w) => sum + w.length, 0);
            
            // Estimate if this sentence wraps across multiple lines
            const avgCharWidth = zw / Math.max(1, totalChars);
            const estimatedSentenceWidth = sentenceChars * avgCharWidth;
            const estimatedLines = Math.max(1, Math.ceil(estimatedSentenceWidth / zw));
            const lineHeight = Math.max(zh / Math.max(parts.length, estimatedLines), 12);
            
            // If sentence likely wraps (estimated width > zone width), create line fragments
            if (estimatedLines > 1 && sentenceWords.length > 3) {
              // Group words into lines for this sentence
              const lines = [];
              let currentLine = [];
              let currentLineWidth = 0;
              
              for (let i = 0; i < sentenceWords.length; i++) {
                const word = sentenceWords[i];
                const wordCharWidth = word.length * avgCharWidth;
                const spaceWidth = i > 0 ? avgCharWidth * 0.5 : 0;
                const totalWordWidth = wordCharWidth + spaceWidth;
                
                // Check if word would exceed line width
                if (currentLine.length > 0 && currentLineWidth + totalWordWidth > zw * 0.95) {
                  lines.push([...currentLine]);
                  currentLine = [];
                  currentLineWidth = 0;
                }
                
                currentLine.push({ word, charWidth: wordCharWidth });
                currentLineWidth += totalWordWidth;
              }
              
              if (currentLine.length > 0) {
                lines.push(currentLine);
              }
              
              // Create line fragments for this sentence with shrink-wrapped widths
              const sentenceY = zy + (sentIdx * (zh / parts.length));
              for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                const line = lines[lineIdx];
                const lineContent = line.map(w => w.word).join(' ');
                const lineCharCount = line.reduce((sum, w) => sum + w.word.length, 0);
                
                // Shrink-wrap calculation: width based on fragment characters
                const fragmentWidth = (lineCharCount / sentenceChars) * zw;
                
                // X-offset: first line of sentence starts at zone.x, wrapped lines at left margin
                const fragmentX = (sentIdx === 0 && lineIdx === 0) ? zx : zx;
                
                // Y-offset: each line is offset by lineHeight
                const fragmentY = sentenceY + (lineIdx * lineHeight);
                
                chunks.push({
                  id: `${zone.id}_s${sentIdx}_frag${lineIdx}`,
                  type: 'text',
                  content: lineContent,
                  x: Math.round(fragmentX),
                  y: Math.round(fragmentY),
                  w: Math.round(Math.max(fragmentWidth, 20)), // Min 20px width
                  h: Math.round(lineHeight),
                  readingOrder: nextReadingOrder++,
                  isLineFragment: true,
                  baseZoneId: `${zone.id}_s${sentIdx}`, // Base ID is the sentence ID
                  lineIndex: lineIdx,
                  totalLines: lines.length,
                  sentenceIndex: sentIdx
                });
              }
            } else {
              // Single-line sentence: create traditional sentence chunk
              const rowHeight = zh / parts.length;
              chunks.push({
                id: `${zone.id}_s${sentIdx}`,
                type: 'text',
                content: sentence,
                x: zx,
                y: Math.round(zy + sentIdx * rowHeight),
                w: zw,
                h: Math.round(rowHeight),
                readingOrder: nextReadingOrder++
              });
            }
          }
        }
      proportionalChunksByZoneId[zone.id] = chunks;
    }

    const ro = (z) => z.readingOrder ?? 999;
    const allOrdered = [...currentZonesForSplit].sort((a, b) => ro(a) - ro(b) || (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0));
    const out = [];
    for (const z of allOrdered) {
      const chunks = idSet
        ? (idSet.has(z.id) ? proportionalChunksByZoneId[z.id] : null)
        : proportionalChunksByZoneId[z.id];
      if (chunks && chunks.length) {
        out.push(...chunks);
      } else {
        out.push(z);
      }
    }
    const zonesProportional = out.map((z, i) => ({ ...z, readingOrder: i + 1 }));

    if (!useAI) {
      return { zones: zonesProportional };
    }

    // AI path: load image and call Gemini. On timeout or error, fall back to proportional zones.
    const AI_TIMEOUT_MS = 180000; // 3 min - then fall back to proportional so user gets boxes
    try {
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const webpDir = path.join(intermediateDir, 'webp');
    let imagePath;
    let dimensions;
    try {
      const files = await fs.readdir(webpDir);
      const webpFiles = files.filter(f => f.endsWith('.webp'));
      webpFiles.sort((a, b) => {
        const na = parseInt(a.match(/page_?(\d+)/i)?.[1] || '0', 10);
        const nb = parseInt(b.match(/page_?(\d+)/i)?.[1] || '0', 10);
        return na - nb;
      });
      const fileForPage = webpFiles[pageNum - 1];
      if (!fileForPage) throw new Error(`No webp found for page ${pageNum}`);
      imagePath = path.join(webpDir, fileForPage);
      const meta = await sharp(imagePath).metadata();
      dimensions = { width: meta.width, height: meta.height };
    } catch (e) {
      throw new Error(`Page image not found for job ${jobId} page ${pageNum}: ${e.message}`);
    }

    const levelLabel = syncLevel === 'word' ? 'WORD' : 'SENTENCE';
    const idSuffix = syncLevel === 'word' ? '_w' : '_s';
    const unitName = syncLevel === 'word' ? 'word' : 'sentence';

    const imgW = dimensions.width;
    const imgH = dimensions.height;
    const zonesContext = textZones.map(z => {
      const cx = Math.round(Number(z.x) || 0);
      const cy = Math.round(Number(z.y) || 0);
      const cw = Math.round(Number(z.w) || 100);
      const ch = Math.round(Number(z.h) || 20);
      return `id: ${z.id}, content: "${(z.content || '').trim()}", region (pixels): left=${cx} top=${cy} width=${cw} height=${ch}`;
    }).join('\n');

    const prompt = syncLevel === 'word' ? `
You are analyzing a page image to detect WORD-LEVEL bounding boxes. This is CRITICAL:

**WORD LEVEL = ONE BOX PER COMPLETE WORD, NOT PER CHARACTER**

**IMAGE:** ${imgW} px wide × ${imgH} px tall. Origin (0,0) = TOP-LEFT. x increases RIGHT, y increases DOWN.

**ZONES (each has an approximate region — return word boxes INSIDE that region):**
${zonesContext}

**TASK:** For each zone, find each COMPLETE WORD inside its region and return ONE bounding box per word in PIXEL coordinates.

**RULES:**
1. ONE BOX PER WORD. "If You Were" = 3 boxes ("If", "You", "Were"). NOT one per letter.
2. Return box_2d as [xmin_px, ymin_px, xmax_px, ymax_px]. PIXEL coordinates, TOP-LEFT origin. x in [0, ${imgW}], y in [0, ${imgH}].
3. Each box must lie INSIDE or very close to its zone's "region (pixels)".
4. Tightly enclose the visible word. ymin = top of glyphs, ymax = bottom (baseline/descenders).

**OUTPUT:** JSON array only. Each object: id (e.g. p1_z1_w0), content (the word), type: "text", box_2d: [xmin, ymin, xmax, ymax].
Example: {"id": "p1_z1_w0", "content": "Table", "type": "text", "box_2d": [80, 120, 180, 145]}

Return ONLY the JSON array, no markdown.
` : `
You are analyzing a page image to detect SENTENCE-LEVEL bounding boxes.

**IMAGE COORDINATE SYSTEM:**
- Image size: ${imgW} px wide × ${imgH} px tall.
- Origin (0,0) is at the TOP-LEFT. x increases right, y increases DOWN.

Current text zones on this page:
${zonesContext}

**TASK:** For each zone, return one bounding box per COMPLETE SENTENCE in PIXEL coordinates.

**OUTPUT FORMAT:**
- id: baseZoneId_s{index}
- content: the complete sentence text
- type: "text"
- box_2d: [xmin_px, ymin_px, xmax_px, ymax_px] — PIXEL coords, TOP-LEFT origin, y down. xmin/ymin = top-left of sentence, xmax/ymax = bottom-right.

Preserve reading order. Return ONLY the JSON array, no markdown or explanation.
`;

    const imageBase64 = (await fs.readFile(imagePath)).toString('base64');
    const geminiPromise = GeminiService.generateContent([
      { text: prompt },
      { inlineData: { mimeType: 'image/webp', data: imageBase64 } }
    ]);
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('AI timeout')), AI_TIMEOUT_MS)
    );
    const response = await Promise.race([geminiPromise, timeoutPromise]);

    if (!response) return { zones: zonesProportional };

    const cleaned = (response || '').replace(/```json|```/g, '').trim();
    let subZones;
    try {
      subZones = JSON.parse(cleaned);
    } catch {
      return { zones: zonesProportional };
    }

    if (!Array.isArray(subZones) || subZones.length === 0) return { zones: zonesProportional };

    // box_2d: [xmin, ymin, xmax, ymax] in pixels, or normalized 0-1 / 0-1000.
    // Check "fits as pixels" BEFORE normalized-1000, otherwise pixel coords in [0,1000] get wrongly scaled.
    const toPixelBox = (box4) => {
      const [a, b, c, d] = box4.map(Number);
      const xmin = Math.min(a, c);
      const xmax = Math.max(a, c);
      const yTop = Math.min(b, d);
      const yBottom = Math.max(b, d);
      const allNorm01 = [a, b, c, d].every(v => !Number.isNaN(v) && v >= 0 && v <= 1.01);
      if (allNorm01) {
        return {
          x: xmin * imgW,
          y: yTop * imgH,
          w: (xmax - xmin) * imgW,
          h: (yBottom - yTop) * imgH
        };
      }
      const fitsAsPixels = xmax <= imgW * 1.02 && yBottom <= imgH * 1.02 && xmin >= -5 && yTop >= -5 && xmax > xmin && yBottom > yTop;
      if (fitsAsPixels) {
        return { x: xmin, y: yTop, w: xmax - xmin, h: yBottom - yTop };
      }
      const allNorm1000 = [a, b, c, d].every(v => !Number.isNaN(v) && v >= 0 && v <= 1000);
      if (allNorm1000) {
        return {
          x: (xmin / 1000) * imgW,
          y: (yTop / 1000) * imgH,
          w: ((xmax - xmin) / 1000) * imgW,
          h: ((yBottom - yTop) / 1000) * imgH
        };
      }
      return { x: xmin, y: yTop, w: xmax - xmin, h: yBottom - yTop };
    };

    console.log(`[KitabooFXL] AI ${syncLevel}-level: image ${imgW}x${imgH}, got ${subZones.length} boxes`);
    if (subZones.length > 0 && Array.isArray(subZones[0].box_2d)) {
      const s = toPixelBox(subZones[0].box_2d);
      console.log(`[KitabooFXL] Sample raw box_2d: ${JSON.stringify(subZones[0].box_2d)} -> pixels: x=${s.x.toFixed(0)} y=${s.y.toFixed(0)} w=${s.w.toFixed(0)} h=${s.h.toFixed(0)}`);
    }

    const pixelZones = subZones
      .filter(z => {
        if (!Array.isArray(z.box_2d) || z.box_2d.length !== 4) return false;
        if (!(z.content || '').trim()) return false;
        const { w, h } = toPixelBox(z.box_2d);
        if (syncLevel === 'word' && (w < 15 || h < 8)) {
          console.warn(`[KitabooFXL] Filtered out suspiciously small box for "${z.content}" (${w.toFixed(0)}x${h.toFixed(0)}px) - likely character-level`);
          return false;
        }
        return true;
      })
      .map((z, idx) => {
        let { x, y, w, h } = toPixelBox(z.box_2d);
        // Vision models often return boxes slightly above the visible text; nudge down by ~5% of height (min 1px, max 6px)
        const nudgeDown = Math.min(6, Math.max(1, Math.round(0.05 * h)));
        y = y + nudgeDown;
        return {
          id: z.id || `p${pageNum}_z${idx}`,
          type: z.type || 'text',
          content: (z.content || '').trim(),
          x: Math.round(Math.max(0, Math.min(imgW - 1, x))),
          y: Math.round(Math.max(0, Math.min(imgH - 1, y))),
          w: Math.round(Math.max(1, Math.min(imgW - x, w))),
          h: Math.round(Math.max(1, Math.min(imgH - y, h))),
          readingOrder: idx + 1
        };
      })
      .filter(z => z.w > 0 && z.h > 0)
      .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x))
      .map((z, idx) => ({ ...z, readingOrder: idx + 1 }));

    // Sentence-level: if AI returned only one box per zone (paragraph-level), use proportional sentence chunks instead
    const expectedSentenceChunks = syncLevel === 'sentence'
      ? textZonesToSplit.reduce((sum, z) => sum + (proportionalChunksByZoneId[z.id]?.length || 0), 0)
      : 0;
    if (syncLevel === 'sentence' && expectedSentenceChunks > 0 && pixelZones.length <= textZonesToSplit.length) {
      console.log(`[KitabooFXL] Sentence level: AI returned ${pixelZones.length} box(es) but expected ${expectedSentenceChunks} sentence chunks. Using proportional sentence zones.`);
      return { zones: zonesProportional };
    }

    // Reindex word-level ids so they are contiguous per base (avoids w0,w1,w2,w4,w5 when w3 was filtered)
    if (syncLevel === 'word') {
      const byBase = {};
      pixelZones.forEach((z) => {
        const m = (z.id || '').match(/^(.+)_w\d+$/);
        if (!m) return;
        const base = m[1];
        if (!byBase[base]) byBase[base] = [];
        byBase[base].push(z);
      });
      Object.entries(byBase).forEach(([base, arr]) => {
        arr.sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0) || ((a.id || '').localeCompare(b.id || '')));
        arr.forEach((z, i) => { z.id = `${base}_w${i}`; });
      });
    }

    // Sanity check: if we got way too many zones, likely character-level detection
    const totalWordsInZones = textZones.reduce((sum, z) => {
      const words = (z.content || '').split(/\s+/).filter(w => w.length > 0);
      return sum + words.length;
    }, 0);
    
    if (syncLevel === 'word' && pixelZones.length > totalWordsInZones * 2) {
      console.warn(`[KitabooFXL] Warning: Got ${pixelZones.length} zones but expected ~${totalWordsInZones} words. This suggests character-level detection. Attempting to merge adjacent small boxes...`);
      
      // Group boxes by approximate row (y position within 10px)
      const rows = {};
      pixelZones.forEach(z => {
        const rowKey = Math.round(z.y / 10) * 10;
        if (!rows[rowKey]) rows[rowKey] = [];
        rows[rowKey].push(z);
      });
      
      // Merge small adjacent boxes in each row
      const mergedZones = [];
      Object.keys(rows).sort((a, b) => parseInt(a) - parseInt(b)).forEach(rowKey => {
        const row = rows[rowKey].sort((a, b) => a.x - b.x);
        let currentGroup = null;
        
        row.forEach(box => {
          if (!currentGroup) {
            currentGroup = { ...box };
          } else if (box.w < 30 && Math.abs(box.x - (currentGroup.x + currentGroup.w)) < 8 && Math.abs(box.y - currentGroup.y) < 10) {
            // Merge: extend width, combine content
            currentGroup.w = (box.x + box.w) - currentGroup.x;
            currentGroup.h = Math.max(currentGroup.h, box.h);
            currentGroup.content = (currentGroup.content + box.content).replace(/\s+/g, '');
          } else {
            // Start new group
            mergedZones.push(currentGroup);
            currentGroup = { ...box };
          }
        });
        if (currentGroup) mergedZones.push(currentGroup);
      });
      
      console.log(`[KitabooFXL] Merged ${pixelZones.length} character-level boxes down to ${mergedZones.length} word-level boxes`);
      pixelZones.splice(0, pixelZones.length, ...mergedZones);
      // Re-sort after merging
      pixelZones.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
      pixelZones.forEach((z, idx) => { z.readingOrder = idx + 1; });
    }

    const otherZones = currentZones.filter(z => z.type !== 'text' && z.type !== 'header');
    const mergedAI = [...otherZones, ...pixelZones].sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
    return { zones: mergedAI.map((z, i) => ({ ...z, readingOrder: i + 1 })) };
    } catch (aiErr) {
      console.warn(`[KitabooFXL] AI path failed (timeout or error), using proportional zones: ${aiErr?.message || aiErr}`);
      return { zones: zonesProportional };
    }
  }

  /**
   * Phase 2: Automated Zoning using Gemini Vision
   */
  static async performAutomatedZoning(assets, jobId) {
    const allZones = [];
    
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      console.log(`[KitabooFXL] Zoning page ${i + 1}...`);
      
      const prompt = `
        Analyze this page image and identify all interactive zones.
        Return a JSON array of objects. Each object MUST have:
        - type: "text" | "image" | "button" | "header"
        - content: the text content (if any)
        - id: a unique identifier (e.g., p1_z1)
        - box_2d: [ymin, xmin, ymax, xmax] in normalized coordinates (0-1000)
        
        ONLY return the JSON array. Do not include any markdown formatting or explanations.
      `;

      const response = await GeminiService.generateContent([
        { text: prompt },
        { inlineData: { mimeType: 'image/webp', data: Buffer.from(await fs.readFile(asset.path)).toString('base64') } }
      ]);

      await new Promise(resolve => setTimeout(resolve, 500));

      try {
        if (!response) {
          allZones.push([]);
          continue;
        }

        const cleanedResponse = response.replace(/```json|```/g, '').trim();
        const zones = JSON.parse(cleanedResponse);
        
        const pixelZones = zones
          .filter(zone => Array.isArray(zone.box_2d) && zone.box_2d.length === 4)
          .map(zone => {
            const [ymin, xmin, ymax, xmax] = zone.box_2d;
            return {
              ...zone,
              x: (xmin / 1000) * asset.dimensions.width,
              y: (ymin / 1000) * asset.dimensions.height,
              w: ((xmax - xmin) / 1000) * asset.dimensions.width,
              h: ((ymax - ymin) / 1000) * asset.dimensions.height
            };
          });
        
        allZones.push(pixelZones);
      } catch (err) {
        allZones.push([]);
      }
    }
    
    return allZones;
  }

  /**
   * When syncLevel is 'sentence' but stored zones are word-level (e.g. from a previous Word split),
   * merge consecutive word zones (id ending _w0, _w1, ...) into sentence-level zones (base_s0, base_s1)
   * by grouping on sentence boundaries (. ! ? ; or newline in content).
   */
  static coalesceWordZonesToSentenceZones(zones) {
    if (!Array.isArray(zones) || zones.length === 0) return zones;
    const wordZones = zones.filter(z => /_w\d+$/.test(String(z.id || '')));
    if (wordZones.length === 0) return zones;
    const nonWordZones = zones.filter(z => !/_w\d+$/.test(String(z.id || '')));
    const byBase = {};
    wordZones.forEach(z => {
      const id = String(z.id || '');
      const match = id.match(/^(.+)_w(\d+)$/);
      if (!match) return;
      const [, base, idx] = match;
      if (!byBase[base]) byBase[base] = [];
      byBase[base][parseInt(idx, 10)] = z;
    });
    const sentenceZones = [];
    for (const base of Object.keys(byBase)) {
      const list = byBase[base].filter(Boolean);
      const ordered = list
        .map((z, i) => ({ z, i }))
        .sort((a, b) => a.i - b.i)
        .map(({ z }) => z);
      let sentenceIdx = 0;
      let currentWords = [];
      let currentRects = [];
      let readingOrder = ordered[0]?.readingOrder ?? 999;
      for (let i = 0; i < ordered.length; i++) {
        const z = ordered[i];
        const content = (z.content || '').trim();
        currentWords.push(content);
        const x = Number(z.x ?? z.left ?? 0);
        const y = Number(z.y ?? z.top ?? 0);
        const w = Number(z.w ?? z.width ?? 0);
        const h = Number(z.h ?? z.height ?? 0);
        currentRects.push({ x, y, w, h });
        const endsSentence = /[.!?;]\s*$/.test(content) || /\n/.test(content);
        if (endsSentence || i === ordered.length - 1) {
          const sentenceContent = currentWords.join(' ').trim();
          if (sentenceContent) {
            const xMin = Math.min(...currentRects.map(r => r.x));
            const yMin = Math.min(...currentRects.map(r => r.y));
            const xMax = Math.max(...currentRects.map(r => r.x + r.w));
            const yMax = Math.max(...currentRects.map(r => r.y + r.h));
            sentenceZones.push({
              id: `${base}_s${sentenceIdx}`,
              type: z.type || 'text',
              content: sentenceContent,
              x: Math.round(xMin),
              y: Math.round(yMin),
              w: Math.round(xMax - xMin),
              h: Math.round(yMax - yMin),
              readingOrder: readingOrder + sentenceIdx
            });
            sentenceIdx++;
          }
          currentWords = [];
          currentRects = [];
        }
      }
    }
    const out = [...nonWordZones, ...sentenceZones].sort((a, b) => (a.readingOrder ?? 999) - (b.readingOrder ?? 999));
    return out;
  }

  /**
   * At publish time, expand paragraph zones into sentence-level zones with true
   * Fragmented Line-Mapping: one layout for the whole paragraph so sentences that
   * share a line (e.g. "muscles. A horse") get correct x positions (Fragment A at
   * end of line 1, Fragment B at start of line 2).
   * Only runs when syncLevel is 'sentence'. Zones that are already sentence-level are left as-is.
   */
  static expandZonesToSentenceLevel(zones, syncLevel) {
    if (syncLevel !== 'sentence' || !Array.isArray(zones)) return zones;
    const out = [];
    for (const z of zones) {
      if ((z.type !== 'text' && z.type !== 'header') || !(z.content || '').trim()) {
        out.push(z);
        continue;
      }
      const id = (z.id || '').toString();
      if (/_s\d+(_frag\d+)?$/.test(id)) {
        out.push(z);
        continue;
      }
      const content = (z.content || '').trim();
      let sentences = content.split(/(?<=[.!?])\s+/).filter(s => s.trim().length > 0);
      if (sentences.length <= 1 && content.includes(';')) {
        sentences = content.split(/\s*;\s*/).map(s => s.trim()).filter(s => s.length > 0);
      }
      if (sentences.length <= 1 && content.includes('\n')) {
        sentences = content.split(/\n+/).map(s => s.trim()).filter(s => s.length > 0);
      }
      const parts = sentences.length >= 1 ? sentences : [content];
      if (parts.length <= 1) {
        out.push(z);
        continue;
      }
      const zx = Number(z.x) || 0;
      const zy = Number(z.y) || 0;
      const zw = Number(z.w) || 100;
      const zh = Number(z.h) || 20;
      const totalChars = (content || '').split(/\s+/).filter(w => w.length > 0).reduce((s, w) => s + w.length, 0);
      const avgCharWidth = totalChars > 0 ? zw / totalChars : zw / 20;
      const spaceWidth = avgCharWidth * 0.5;

      // 1. Build flat word list with sentence index
      const allWords = [];
      parts.forEach((sent, sentIdx) => {
        sent.trim().split(/\s+/).filter(w => w.length > 0).forEach(word => {
          allWords.push({ word, sentenceIndex: sentIdx });
        });
      });
      if (allWords.length === 0) {
        out.push(z);
        continue;
      }

      // 2. Line-break the whole paragraph (words fill lines left to right)
      const lines = [];
      let currentLine = [];
      let currentLineWidth = 0;
      for (let i = 0; i < allWords.length; i++) {
        const { word } = allWords[i];
        const wordWidth = word.length * avgCharWidth + (i > 0 ? spaceWidth : 0);
        if (currentLine.length > 0 && currentLineWidth + wordWidth > zw * 0.98) {
          lines.push([...currentLine]);
          currentLine = [];
          currentLineWidth = 0;
        }
        const w = word.length * avgCharWidth;
        currentLine.push({ word, sentenceIndex: allWords[i].sentenceIndex, w });
        currentLineWidth += (currentLine.length >= 1 ? spaceWidth : 0) + w;
      }
      if (currentLine.length > 0) lines.push(currentLine);

      const lineHeight = Math.max(zh / lines.length, 12);
      let nextRo = z.readingOrder ?? 999;

      // 3. Assign x position to each word on each line (cumulative)
      const wordPositions = [];
      let globalIdx = 0;
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        let x = zx;
        for (let i = 0; i < line.length; i++) {
          const token = line[i];
          wordPositions.push({
            word: token.word,
            sentenceIndex: token.sentenceIndex,
            lineIndex: lineIdx,
            x,
            w: token.w,
            y: zy + lineIdx * lineHeight
          });
          x += token.w + (i < line.length - 1 ? spaceWidth : 0);
          globalIdx++;
        }
      }

      // 4. Group by (sentenceIndex, lineIndex) and emit one zone per fragment
      const fragmentKey = (si, li) => `${si}_${li}`;
      const groups = {};
      wordPositions.forEach(wp => {
        const key = fragmentKey(wp.sentenceIndex, wp.lineIndex);
        if (!groups[key]) groups[key] = [];
        groups[key].push(wp);
      });

      const orderedKeys = Object.keys(groups).sort((a, b) => {
        const [sa, la] = a.split('_').map(Number);
        const [sb, lb] = b.split('_').map(Number);
        return la !== lb ? la - lb : sa - sb;
      });

      for (const key of orderedKeys) {
        const [sentIdx, lineIdx] = key.split('_').map(Number);
        const group = groups[key];
        const first = group[0];
        const last = group[group.length - 1];
        const fragmentX = first.x;
        const fragmentW = (last.x + last.w) - first.x;
        const fragmentY = first.y;
        const fragmentContent = group.map(g => g.word).join(' ');
        const sentId = `${id}_s${sentIdx}`;
        const isMultiLine = orderedKeys.filter(k => k.startsWith(`${sentIdx}_`)).length > 1;

        out.push({
          ...z,
          id: isMultiLine ? `${sentId}_frag${lineIdx}` : sentId,
          content: fragmentContent,
          x: Math.round(fragmentX),
          y: Math.round(fragmentY),
          w: Math.round(Math.max(fragmentW, 20)),
          h: Math.round(lineHeight),
          readingOrder: nextRo++,
          isLineFragment: isMultiLine,
          baseZoneId: isMultiLine ? sentId : undefined,
          lineIndex: isMultiLine ? lineIdx : undefined,
          totalLines: isMultiLine ? orderedKeys.filter(k => k.startsWith(`${sentIdx}_`)).length : undefined
        });
      }
    }
    return out.sort((a, b) => (a.readingOrder ?? 999) - (b.readingOrder ?? 999));
  }

  /**
   * Parse page number from zone id (e.g. p1_z1_s0 → 1, p2_z3 → 2).
   * Used for Global Offset Mapping to assign aligned segments back to pages.
   */
  static getPageNumFromZoneId(zoneId) {
    if (!zoneId || typeof zoneId !== 'string') return 1;
    const m = zoneId.match(/^p(\d+)_/);
    return m ? parseInt(m[1], 10) : 1;
  }

  /**
   * Keep only the first occurrence per zone in alignment (first contiguous block in time).
   * Ensures Page 1 shows only the first time each zone is spoken, not every occurrence in the book.
   * @param {Array<{id: string, startTime: number, endTime: number}>} globalAlignment
   * @param {Array<{id: string, text: string}>} combinedSegments - zones in reading order
   * @returns {Array<{id: string, startTime: number, endTime: number}>}
   */
  static keepFirstOccurrencePerZone(globalAlignment, combinedSegments) {
    if (!globalAlignment?.length || !combinedSegments?.length) return globalAlignment || [];

    const baseId = (id) => (id || '').replace(/_w\d+$/, '');
    const byBase = {};
    for (const r of globalAlignment) {
      const b = baseId(r.id);
      if (!byBase[b]) byBase[b] = [];
      byBase[b].push({ ...r });
    }
    const CONTIGUOUS_GAP_SEC = 1.5;
    const firstRunByBase = {};
    for (const b of Object.keys(byBase)) {
      const list = byBase[b].sort((a, b2) => {
        const t = (a.startTime || 0) - (b2.startTime || 0);
        if (t !== 0) return t;
        const wa = (String(a.id).match(/_w(\d+)$/) || [])[1];
        const wb = (String(b2.id).match(/_w(\d+)$/) || [])[1];
        return (parseInt(wa, 10) || 0) - (parseInt(wb, 10) || 0);
      });
      const run = [];
      let lastEnd = -1;
      for (const seg of list) {
        const start = Number(seg.startTime) || 0;
        if (run.length === 0 || start <= lastEnd + CONTIGUOUS_GAP_SEC) {
          run.push(seg);
          lastEnd = Math.max(lastEnd, Number(seg.endTime) || 0);
        } else break;
      }
      firstRunByBase[b] = run;
    }
    const seen = new Set();
    const result = [];
    for (const s of combinedSegments) {
      const b = baseId(s.id);
      if (seen.has(b)) continue;
      seen.add(b);
      const run = firstRunByBase[b];
      if (run?.length) result.push(...run);
    }
    return result;
  }

  /**
   * Run global alignment for FXL Sync Studio (one long audio + all zones).
   * Writes alignment.json to intermediate dir and returns segments.
   * @param {string} jobId
   * @param {Object} [options] - { skipPages: number[], manualPageBoundaries: Array<{page,start,end}> }
   * @returns {Promise<{ segments: Array<{ id, startTime, endTime }> }>}
   */
  static async runGlobalAlignmentForSyncStudio(jobId, options = {}) {
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const humanAudioDir = path.join(intermediateDir, 'human_audio');
    const singleBookNames = ['narration.mp3', 'full.mp3', 'audio.mp3', 'book.mp3'];
    let singleBookAudioPath = null;
    try {
      const files = await fs.readdir(humanAudioDir);
      const audioExt = ['.mp3', '.wav', '.m4a'];
      const audioFiles = files.filter(f => audioExt.some(ext => f.toLowerCase().endsWith(ext)));
      for (const name of singleBookNames) {
        if (files.includes(name)) {
          singleBookAudioPath = path.join(humanAudioDir, name);
          break;
        }
      }
      if (!singleBookAudioPath && audioFiles.length === 1) {
        singleBookAudioPath = path.join(humanAudioDir, audioFiles[0]);
      }
    } catch (_) {}
    if (!singleBookAudioPath) {
      throw new Error('No single-book audio found. Upload narration.mp3 (one file for all pages) in Zoning Studio.');
    }

    const zonesByPage = await KitabooZoneModel.getZonesByJobId(jobId);
    const pageNumbers = Object.keys(zonesByPage).map(k => parseInt(k, 10)).filter(n => n > 0).sort((a, b) => a - b);
    let pagesWithZones = pageNumbers.map(pageNum => {
      const zones = zonesByPage[pageNum] || [];
      const textZones = zones
        .filter(z => (z.type === 'text' || z.content) && (z.content || '').trim() && (z.id != null && String(z.id).trim()))
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
      return { pageNum, textZones };
    }).filter(p => p.textZones.length > 0);

    const skipPagesEnv = process.env.SKIP_ALIGNMENT_PAGES;
    const skipPagesFromEnv = skipPagesEnv ? skipPagesEnv.split(',').map(Number).filter(n => n > 0) : [];
    const skipPages = Array.isArray(options.skipPages) && options.skipPages.length > 0
      ? options.skipPages
      : skipPagesFromEnv;
    if (skipPages.length > 0) {
      console.log(`[KitabooFXL] Skipping alignment for pages: ${skipPages.join(', ')}`);
      pagesWithZones = pagesWithZones.filter(p => !skipPages.includes(p.pageNum));
    }

    const combinedSegments = [];
    for (const pwz of pagesWithZones) {
      for (const z of pwz.textZones) {
        combinedSegments.push({ id: z.id, text: z.content || '' });
      }
    }
    if (combinedSegments.length === 0) {
      throw new Error('No text zones found. Add zones in Zoning Studio first.');
    }

    const sanitized = await sanitizeZoneText(combinedSegments);
    const segmentsForAlign = sanitized.filter(s => (s.text || '').trim().length > 0);

    const useWhisperAlignment = process.env.USE_WHISPER_ALIGNMENT === '1';
    const useAeneasFirst = process.env.USE_AENEAS_FIRST === '1';
    let globalAlignment = [];
    const mfaPathsSet = process.env.MFA_DICTIONARY_PATH && process.env.MFA_ACOUSTIC_MODEL_PATH;

    if (process.env.USE_MFA === '1' && mfaPathsSet) {
      try {
        const mfaAvailable = await mfaService.isMfaAvailable();
        if (mfaAvailable) {
          globalAlignment = await mfaService.alignPlainSegments(singleBookAudioPath, segmentsForAlign, {
            language: 'eng',
            dictionaryPath: process.env.MFA_DICTIONARY_PATH,
            acousticModelPath: process.env.MFA_ACOUSTIC_MODEL_PATH
          });
          if (globalAlignment.length > 0) {
            globalAlignment = await aeneasService.refinePlainSegmentResults(singleBookAudioPath, globalAlignment, 0.3);
          }
        }
      } catch (_) {}
    }

    if (globalAlignment.length === 0 && useAeneasFirst) {
      try {
        console.log('[KitabooFXL] Trying Aeneas forced alignment first (zone text → audio phonemes)');
        globalAlignment = await aeneasService.alignPlainSegments(singleBookAudioPath, segmentsForAlign, {
          language: 'eng',
          applySilenceSnapping: true
        });
        if (globalAlignment.length > 0) {
          const maxDur = Math.max(...globalAlignment.map(r => (r.endTime || 0) - (r.startTime || 0)));
          if (maxDur > 60) {
            console.log('[KitabooFXL] Aeneas produced ghost segment (' + maxDur.toFixed(0) + 's), falling back');
            globalAlignment = [];
          }
        }
      } catch (_) {}
    }

    if (globalAlignment.length === 0 && useWhisperAlignment) {
      try {
        const available = await whisperAlignmentService.isWhisperAvailable();
        if (available) {
          globalAlignment = await whisperAlignmentService.alignPlainSegments(singleBookAudioPath, segmentsForAlign, { language: 'eng' });
          const runRefinement = process.env.SKIP_SILENCE_SNAPPING === '0' || process.env.SKIP_SILENCE_SNAPPING === 'false';
          if (globalAlignment.length > 0 && runRefinement) {
            console.log('[KitabooFXL] Running silence refinement (30–90s for long audio)...');
            const sentenceOnly = globalAlignment.filter(r => !/_w\d+$/.test(String(r.id || '')));
            const wordLevel = globalAlignment.filter(r => /_w\d+$/.test(String(r.id || '')));
            const refined = await aeneasService.refinePlainSegmentResults(singleBookAudioPath, sentenceOnly, 0.3);
            globalAlignment = [...refined, ...wordLevel];
          } else if (globalAlignment.length > 0) {
            console.log('[KitabooFXL] Skipping silence refinement (avoids 30–90s ffmpeg step)');
          }
        }
      } catch (_) {}
    }

    if (globalAlignment.length === 0) {
      globalAlignment = await aeneasService.alignPlainSegments(singleBookAudioPath, segmentsForAlign, {
        language: 'eng',
        applySilenceSnapping: true
      });
    }

    let deduped = KitabooFxlService.keepFirstOccurrencePerZone(globalAlignment, segmentsForAlign);
    let segments = deduped.map(r => ({ id: r.id, startTime: r.startTime, endTime: r.endTime }));

    const useTwoPass = process.env.USE_TWO_PASS_ALIGNMENT === '1';
    let actualAudioDuration = 0;
    try {
      const out = execSync(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${singleBookAudioPath}"`,
        { encoding: 'utf8', timeout: 5000 }
      ).trim();
      actualAudioDuration = parseFloat(out) || 0;
      console.log(`[KitabooFXL] Actual audio duration: ${actualAudioDuration.toFixed(2)}s`);
    } catch (e) {
      console.warn('[KitabooFXL] ffprobe to get actual audio duration failed:', e.message);
    }
    const manualBoundaries = options.manualPageBoundaries;
    const useManualBoundaries = Array.isArray(manualBoundaries) && manualBoundaries.length >= 1;

    let boundaries;
    if (useManualBoundaries) {
      boundaries = manualBoundaries.map(b => ({
        page: Number(b.page) || b.page,
        start: Number(b.start) || 0,
        end: Number(b.end) || actualAudioDuration
      })).sort((a, b) => a.page - b.page);
      console.log(`[KitabooFXL] Using manual page boundaries:`, boundaries.map(b => `Page ${b.page}: ${b.start.toFixed(2)}s–${b.end.toFixed(2)}s`).join('; '));
    } else {
      const useProportionalBoundaries = process.env.USE_PROPORTIONAL_BOUNDARIES === '1' || useTwoPass;
      boundaries = useProportionalBoundaries
        ? getProportionalBoundaries(pagesWithZones, actualAudioDuration)
        : getPageBoundaries(segments, actualAudioDuration);
    }

    // Whisper sliding-window refinement: snap each boundary start to exact phrase (skip when manual)
    const refineWithWhisper = !useManualBoundaries && useTwoPass && useWhisperAlignment && boundaries.length >= 2;
    if (refineWithWhisper) {
      try {
        const whisperAvailable = await whisperAlignmentService.isWhisperAvailable();
        if (whisperAvailable) {
          const refineDir = path.join(intermediateDir, 'whisper_refine');
          await fs.mkdir(refineDir, { recursive: true });
          const ext = path.extname(singleBookAudioPath) || '.mp3';
          const refined = [];

          for (let i = 0; i < boundaries.length; i++) {
            const b = boundaries[i];
            const firstZone = pagesWithZones.find(p => p.pageNum === b.page)?.textZones?.[0];
            let firstText = (firstZone?.content || '').trim();
            if (firstText) {
              const sanitized = await sanitizeZoneText([{ id: 'anchor', text: firstText }]);
              firstText = (sanitized[0]?.text || firstText).trim();
            }
            if (!firstText || firstText.length < 3) {
              refined.push(b);
              continue;
            }

            const lookback = 65;
            const windowDuration = 50;
            const windowStart = Math.max(0, b.start - lookback);
            const actualWindowDuration = Math.min(windowDuration, actualAudioDuration - windowStart);
            if (actualWindowDuration < 2) {
              refined.push(b);
              continue;
            }

            const slicePath = path.join(refineDir, `refine_p${b.page}${ext}`);
            try {
              extractAudioSlice(singleBookAudioPath, windowStart, actualWindowDuration, slicePath);
              const alignResult = await whisperAlignmentService.alignPlainSegments(slicePath, [{ id: 'anchor', text: firstText }], { language: 'eng' });
              const r = alignResult.find(x => !/_w\d+$/.test(String(x.id || ''))) || alignResult[0];
              if (r && typeof r.startTime === 'number') {
                const snappedStart = Number((windowStart + r.startTime).toFixed(3));
                refined.push({ page: b.page, start: snappedStart, end: b.end });
                console.log(`[KitabooFXL] Whisper snap: Page ${b.page} start ${b.start.toFixed(2)}s → ${snappedStart.toFixed(2)}s`);
              } else {
                refined.push(b);
              }
            } catch (err) {
              console.warn(`[KitabooFXL] Whisper refine failed for page ${b.page}, using proportional:`, err.message);
              refined.push(b);
            }
          }
          // Chain ends: page i ends where page i+1 starts
          for (let j = 0; j < refined.length; j++) {
            refined[j].end = j < refined.length - 1
              ? Math.max(refined[j].start + 0.1, refined[j + 1].start)
              : actualAudioDuration;
          }
          boundaries = refined;
        }
      } catch (e) {
        console.warn('[KitabooFXL] Whisper boundary refinement failed, using proportional:', e.message);
      }
    }

    const MIN_CONFIDENCE = parseFloat(process.env.PAGE_ALIGNMENT_MIN_CONFIDENCE || '0.4');

    const doTwoPass = (useTwoPass || useManualBoundaries) && boundaries.length >= 1;
    if (doTwoPass) {
      try {
        const BOUNDARY_OVERLAP_SEC = parseFloat(process.env.BOUNDARY_OVERLAP_SEC || '5');
        if (!useManualBoundaries && BOUNDARY_OVERLAP_SEC > 0) {
          boundaries = boundaries.map((b, i) => ({
            ...b,
            start: Math.max(0, b.start - BOUNDARY_OVERLAP_SEC)
          }));
          console.log(`[KitabooFXL] Applied ${BOUNDARY_OVERLAP_SEC}s overlap to boundaries`);
        }
        console.log(`[KitabooFXL] Two-pass: splitting audio into ${boundaries.length} pages, re-aligning per-page`);
        const pageAudioDir = path.join(intermediateDir, 'page_audio');
        const pageClips = await splitAudioByPageBoundaries(singleBookAudioPath, boundaries, pageAudioDir);
        const merged = [];
        for (const clip of pageClips) {
          const pageNum = clip.page;
          const pageAudioPath = clip.path ? path.resolve(clip.path) : null;
          console.log(`[KitabooFXL] Processing page ${pageNum}. Path: ${pageAudioPath || '(missing)'}`);
          if (!pageAudioPath || typeof pageAudioPath !== 'string' || !pageAudioPath.trim()) {
            console.warn(`[KitabooFXL] Missing audio path for page ${pageNum}, skipping page-level alignment.`);
            continue;
          }
          const pageSegments = pagesWithZones.find(p => p.pageNum === pageNum)?.textZones.map(z => ({ id: z.id, text: z.content || '' })) || [];
          if (pageSegments.length === 0) {
            console.log(`[KitabooFXL] Page ${pageNum} has no text zones, skipping page-level alignment.`);
            continue;
          }

          let pageAlignment = [];
          let confidence = 0;

          // Try Whisper alignment for the page
          if (useWhisperAlignment) {
            try {
              const available = await whisperAlignmentService.isWhisperAvailable();
              if (available) {
                const whisperResult = await whisperAlignmentService.alignPlainSegments(pageAudioPath, pageSegments, { language: 'eng' });
                if (whisperResult.length > 0) {
                  pageAlignment = whisperResult;
                  confidence = whisperResult[0]?.confidence || 0.5; // Use actual confidence or default
                }
              }
            } catch (e) {
              console.warn(`[KitabooFXL] Whisper alignment failed for page ${pageNum}:`, e.message);
            }
          }

          // Fallback to Aeneas if Whisper fails, returns nothing, or has low confidence
          if (pageAlignment.length === 0 || confidence < MIN_CONFIDENCE) {
            try {
              const aeneasResult = await aeneasService.alignPlainSegments(pageAudioPath, pageSegments, { language: 'eng', applySilenceSnapping: true });
              if (aeneasResult.length > 0) {
                pageAlignment = aeneasResult;
                confidence = 0.7; // Aeneas forced alignment = high confidence
              }
            } catch (e) {
              console.warn(`[KitabooFXL] Aeneas alignment failed for page ${pageNum}:`, e.message);
            }
          }

          if (pageAlignment.length > 0 && confidence >= MIN_CONFIDENCE) {
            const offset = clip.start;
            for (const r of pageAlignment) {
              merged.push({
                id: r.id,
                startTime: Number((offset + (r.startTime || 0)).toFixed(3)),
                endTime: Number((offset + (r.endTime || 0)).toFixed(3))
              });
            }
            console.log(`[KitabooFXL] Page ${pageNum} aligned with confidence ${confidence.toFixed(2)}`);
          } else {
            // Fallback to Pass 1 segments for this page (first-pass full-file alignment)
            const pageIds = new Set(pageSegments.map(s => s.id));
            const pass1ForPage = segments.filter(s => pageIds.has(s.id));
            if (pass1ForPage.length > 0) {
              for (const r of pass1ForPage) {
                merged.push({ id: r.id, startTime: r.startTime, endTime: r.endTime });
              }
              console.log(`[KitabooFXL] Page ${pageNum} using Pass 1 fallback (${pass1ForPage.length} segments)`);
            } else {
              console.warn(`[KitabooFXL] Skipping page ${pageNum}: no alignment results and no Pass 1 fallback.`);
            }
          }
        }
        segments = merged.map(r => ({ id: r.id, startTime: r.startTime, endTime: r.endTime }));
      } catch (e) {
        console.warn('[KitabooFXL] Two-pass alignment failed, falling back to single-pass:', e.message);
      }
    }

    await fs.writeFile(
      path.join(intermediateDir, 'alignment.json'),
      JSON.stringify({ segments }, null, 2),
      'utf8'
    );
    return { segments };
  }

  /**
   * Build synthetic XHTML for Aeneas full pipeline (Kitaboo-style).
   * One span per zone with data-read-aloud="true" and class="sync-sentence" so
   * extractTextFragments picks them up; enables score-based mapping and refinement.
   * @param {Array<{id: string, content: string}>} textZones - Zones in reading order
   * @returns {string} XHTML fragment
   */
  static buildSyntheticXhtmlForAlignment(textZones) {
    // Validate segment IDs: only include zones with a unique id so Kitaboo player can highlight
    const zones = (textZones || []).filter(z =>
      (z.content || '').trim().length > 0 &&
      (z.id != null && String(z.id).trim() !== '')
    );
    const spans = zones
      .map(z => {
        const id = String(z.id).replace(/"/g, '&quot;');
        const escaped = (EpubGenerator.escapeXml(z.content || '')).trim();
        return `<span id="${id}" class="sync-sentence" data-read-aloud="true">${escaped}</span>`;
      })
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><div>${spans}</div></body></html>`;
  }

  /**
   * Heuristic: zone is likely a page number (e.g. "6", "7") — exclude from TTS and SMIL
   * so it is not read aloud. Content is 1–4 digits only and zone is small.
   */
  static isLikelyPageNumber(zone) {
    const content = (zone.content || '').trim();
    if (!/^\d{1,4}$/.test(content)) return false;
    const w = Number(zone.w ?? zone.width ?? 0);
    const h = Number(zone.h ?? zone.height ?? 0);
    return w > 0 && h > 0 && w < 80 && h < 60;
  }

  /**
   * Phase 3: assembly into Fixed Layout EPUB 3
   */
  static async assembleFxlEpub(jobId, pagesData, options = {}) {
    const { syncLevel = 'word', voice, useWhisperAlignment = process.env.USE_WHISPER_ALIGNMENT === '1' } = options;
    console.log(`[KitabooFXL] Phase 3: Assembling FXL EPUB for Job ${jobId} (Sync Level: ${syncLevel}, Voice: ${voice?.name ? `${voice.name} (${voice.ssmlGender || '—'})` : 'default'})`);
    
    // Helper: enforce monotonic, minimum-duration fragments (Kitaboo: 200ms floor to prevent flicker).
    // IMPORTANT: preserve input order (reading order). SMIL pars must follow document/reading order
    // so that "first 3 blocks" on the page are the first 3 played; sorting by startTime would put
    // earlier global-audio segments first and break visual top-to-bottom read-aloud.
    const enforceMonotonic = (frags, minDur = 0.2) => {
      const ordered = [...(frags || [])]; // no sort — keep reading order
      const guarded = [];
      let prevEnd = 0;
      for (const f of ordered) {
        const start = Math.max(parseFloat(f.startTime) || 0, prevEnd);
        const end = Math.max(parseFloat(f.endTime) || start, start + minDur);
        guarded.push({ ...f, startTime: Number(start.toFixed(3)), endTime: Number(end.toFixed(3)) });
        prevEnd = end;
      }
      return guarded;
    };

    const outputDir = path.join(getEpubOutputDir(), `fxl_${jobId}`);
    const tempDir = path.join(outputDir, 'temp');
    await fs.mkdir(tempDir, { recursive: true });

    const epubDir = path.join(tempDir, 'EPUB');
    const imagesDir = path.join(epubDir, 'images');
    const cssDir = path.join(epubDir, 'css');
    const audioDir = path.join(epubDir, 'audio');
    await fs.mkdir(imagesDir, { recursive: true });
    await fs.mkdir(cssDir, { recursive: true });
    await fs.mkdir(audioDir, { recursive: true });

    await fs.writeFile(path.join(cssDir, 'style.css'), EpubGenerator.generateFxlCss());

    const manifest = [];
    const spine = [];
    let totalDuration = 0;
    const smilDurations = {};
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);

    // Preliminary pass: per-page zones and human-audio detection (for Global Offset Mapping)
    const pagesWithZones = [];
    for (let i = 0; i < pagesData.length; i++) {
      const page = pagesData[i];
      const pageNum = i + 1;
      let pageZones = page.zones || [];
      if (syncLevel === 'sentence') {
        pageZones = KitabooFxlService.coalesceWordZonesToSentenceZones(pageZones);
      }
      pageZones = KitabooFxlService.expandZonesToSentenceLevel(pageZones, syncLevel);
      // Zone Properties READING ORDER drives SMIL/read-aloud order (from DB: reading_order)
      const textZones = pageZones
        .filter(z => z.type === 'text' || z.content)
        .filter(z => !KitabooFxlService.isLikelyPageNumber(z))
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
      const humanAudioPath = path.join(intermediateDir, 'human_audio', `page_${pageNum}.mp3`);
      let hasHumanAudio = false;
      try {
        await fs.access(humanAudioPath);
        hasHumanAudio = true;
      } catch {}
      pagesWithZones.push({ pageNum, page, pageZones, textZones, humanAudioPath, hasHumanAudio });
    }

    // Ensure unique zone IDs per page so global alignment 1-to-1 mapping stays in sync (no duplicate ids)
    for (const pwz of pagesWithZones) {
      const idCount = {};
      pwz.textZones.forEach(z => {
        const id = String(z.id || '').trim();
        if (id) idCount[id] = (idCount[id] || 0) + 1;
      });
      const occurrence = {};
      pwz.textZones.forEach(z => {
        const id = String(z.id || '').trim();
        if (!id) return;
        const n = occurrence[id] = (occurrence[id] || 0) + 1;
        if (idCount[id] > 1) z.id = id + '_' + (n - 1);
      });
    }

    // Kitaboo Secret #6: Global Offset Mapping — one long audio for whole book
    let useGlobalAudio = false;
    let globalAlignmentByPage = {};
    let sharedAudioFileName = null;
    let globalAudioPathForVad = null;
    const humanAudioDir = path.join(intermediateDir, 'human_audio');

    // Phase 1: Global Text Aggregation — single "source of truth" for entire book timing
    // Prefer a single book-level audio file (1 long file for all pages)
    const singleBookNames = ['narration.mp3', 'full.mp3', 'audio.mp3', 'book.mp3'];
    let singleBookAudioPath = null;
    try {
      const files = await fs.readdir(humanAudioDir);
      const audioExt = ['.mp3', '.wav', '.m4a'];
      const audioFiles = files.filter(f => audioExt.some(ext => f.toLowerCase().endsWith(ext)));
      for (const name of singleBookNames) {
        if (files.includes(name)) {
          singleBookAudioPath = path.join(humanAudioDir, name);
          break;
        }
      }
      if (!singleBookAudioPath && audioFiles.length === 1) {
        singleBookAudioPath = path.join(humanAudioDir, audioFiles[0]);
      }
    } catch (_) {}

    if (singleBookAudioPath) {
      // One long audio for all pages: mark every page as having human audio
      useGlobalAudio = true;
      const fullAudioPath = singleBookAudioPath;
      for (const pwz of pagesWithZones) {
        pwz.hasHumanAudio = true;
        pwz.humanAudioPath = fullAudioPath;
      }
      const alignmentPath = path.join(intermediateDir, 'alignment.json');
      let useExistingAlignment = false;
      try {
        const existing = await fs.readFile(alignmentPath, 'utf8');
        const parsed = JSON.parse(existing);
        const segments = parsed?.segments || parsed;
        if (Array.isArray(segments) && segments.length > 0) {
          for (const r of segments) {
            const p = KitabooFxlService.getPageNumFromZoneId(r.id);
            if (!globalAlignmentByPage[p]) globalAlignmentByPage[p] = [];
            globalAlignmentByPage[p].push({ id: r.id, startTime: r.startTime, endTime: r.endTime });
          }
          useExistingAlignment = true;
          console.log('[KitabooFXL] Using saved alignment from Sync Studio (manual or previous run).');
        }
      } catch (_) {}

      if (useExistingAlignment) {
        await fs.copyFile(fullAudioPath, path.join(audioDir, 'narration.mp3')).catch(() => {});
        sharedAudioFileName = 'narration.mp3';
        globalAudioPathForVad = fullAudioPath;
      }

      if (!useExistingAlignment) {
        const combinedSegments = [];
        for (const pwz of pagesWithZones) {
          for (const z of pwz.textZones) {
            if ((z.content || '').trim()) combinedSegments.push({ id: z.id, text: z.content || '' });
          }
        }
        if (combinedSegments.length > 0) {
          try {
            let globalAlignment = [];
            // Full Kitaboo: MFA (Montreal Forced Aligner) when USE_MFA=1 and dictionary/model paths set
            if (process.env.USE_MFA === '1') {
            try {
              const mfaAvailable = await mfaService.isMfaAvailable();
              if (mfaAvailable && process.env.MFA_DICTIONARY_PATH && process.env.MFA_ACOUSTIC_MODEL_PATH) {
                console.log('[KitabooFXL] Using MFA alignment (Kaldi acoustic model + dictionary).');
                globalAlignment = await mfaService.alignPlainSegments(fullAudioPath, combinedSegments, {
                  language: 'eng',
                  dictionaryPath: process.env.MFA_DICTIONARY_PATH,
                  acousticModelPath: process.env.MFA_ACOUSTIC_MODEL_PATH
                });
                if (globalAlignment.length > 0) {
                  const refined = await aeneasService.refinePlainSegmentResults(fullAudioPath, globalAlignment, 0.3);
                  globalAlignment = refined;
                }
              }
            } catch (mfaErr) {
              console.warn('[KitabooFXL] MFA alignment failed, falling back:', mfaErr.message);
            }
          }
          if (globalAlignment.length === 0 && useWhisperAlignment) {
            try {
              const available = await whisperAlignmentService.isWhisperAvailable();
              if (available) {
                console.log('[KitabooFXL] Using Whisper alignment (transcription + fuzzy match).');
                globalAlignment = await whisperAlignmentService.alignPlainSegments(fullAudioPath, combinedSegments, { language: 'eng' });
                if (globalAlignment.length > 0) {
                  const sentenceOnly = globalAlignment.filter(r => !/_w\d+$/.test(String(r.id || '')));
                  const wordLevel = globalAlignment.filter(r => /_w\d+$/.test(String(r.id || '')));
                  const refinedSentences = await aeneasService.refinePlainSegmentResults(fullAudioPath, sentenceOnly, 0.3);
                  globalAlignment = [...refinedSentences, ...wordLevel];
                }
              } else {
                console.log('[KitabooFXL] Whisper not available, using Aeneas.');
              }
            } catch (whisperErr) {
              console.warn('[KitabooFXL] Whisper alignment failed, using Aeneas:', whisperErr.message);
            }
          }
          if (globalAlignment.length === 0) {
            globalAlignment = await aeneasService.alignPlainSegments(fullAudioPath, combinedSegments, {
              language: 'eng',
              applySilenceSnapping: true
            });
          }
          // Only first occurrence per zone (Page 1 = first blocks only, not every occurrence in book)
          const dedupedAlignment = KitabooFxlService.keepFirstOccurrencePerZone(globalAlignment, combinedSegments);
          // Phase 4: Page-level distribution — filter by p1_, p2_, etc.
          for (const r of dedupedAlignment) {
            const p = KitabooFxlService.getPageNumFromZoneId(r.id);
            if (!globalAlignmentByPage[p]) globalAlignmentByPage[p] = [];
            globalAlignmentByPage[p].push(r);
          }
          await fs.copyFile(fullAudioPath, path.join(audioDir, 'narration.mp3')).catch(() => {});
          sharedAudioFileName = 'narration.mp3';
          globalAudioPathForVad = fullAudioPath;
          const segmentsForSyncStudio = dedupedAlignment.map(r => ({ id: r.id, startTime: r.startTime, endTime: r.endTime }));
          await fs.writeFile(path.join(intermediateDir, 'alignment.json'), JSON.stringify({ segments: segmentsForSyncStudio }, null, 2), 'utf8').catch(() => {});
          console.log(`[KitabooFXL] Single long audio for all pages: ${combinedSegments.length} segments across ${pagesWithZones.length} pages (narration.mp3).`);
        } catch (e) {
          console.warn('[KitabooFXL] Global alignment failed, falling back to per-page:', e.message);
          useGlobalAudio = false;
          for (const pwz of pagesWithZones) {
            pwz.hasHumanAudio = false;
            pwz.humanAudioPath = path.join(intermediateDir, 'human_audio', `page_${pwz.pageNum}.mp3`);
          }
        }
        }
      }
    } else {
      // Fallback: per-page files, or multiple files with same duration (legacy “same file copied” detection)
      const pagesWithHumanAudio = pagesWithZones.filter(pwz => pwz.hasHumanAudio);
      if (pagesWithHumanAudio.length >= 2) {
        const durations = [];
        for (const pwz of pagesWithHumanAudio) {
          try {
            const d = parseFloat(execSync(
              `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${pwz.humanAudioPath}"`,
              { encoding: 'utf8' }
            ).trim());
            durations.push(d);
          } catch (_) {}
        }
        const sameDuration = durations.length >= 2 && durations.every(d => Math.abs(d - durations[0]) < 0.5);
        if (sameDuration && durations[0] > 60) {
          useGlobalAudio = true;
          const fullAudioPath = pagesWithHumanAudio[0].humanAudioPath;
          const combinedSegments = [];
          for (const pwz of pagesWithZones) {
            if (!pwz.hasHumanAudio) continue;
            for (const z of pwz.textZones) {
              if ((z.content || '').trim()) combinedSegments.push({ id: z.id, text: z.content || '' });
            }
          }
          if (combinedSegments.length > 0) {
            try {
              const globalAlignment = await aeneasService.alignPlainSegments(fullAudioPath, combinedSegments, {
                language: 'eng',
                applySilenceSnapping: true
              });
              for (const r of globalAlignment) {
                const p = KitabooFxlService.getPageNumFromZoneId(r.id);
                if (!globalAlignmentByPage[p]) globalAlignmentByPage[p] = [];
                globalAlignmentByPage[p].push(r);
              }
              await fs.copyFile(fullAudioPath, path.join(audioDir, 'narration.mp3')).catch(() => {});
              sharedAudioFileName = 'narration.mp3';
              globalAudioPathForVad = fullAudioPath;
              console.log(`[KitabooFXL] Global Offset Mapping: one alignment for ${combinedSegments.length} segments across ${pagesWithHumanAudio.length} pages; Page 5+ use timestamps after previous page end.`);
            } catch (e) {
              console.warn('[KitabooFXL] Global alignment failed (same long file on multiple pages). Do NOT run Aeneas per-page with full audio.', e.message);
              useGlobalAudio = false;
              // Never run per-page Aeneas with the same long file: disable human sync for these pages
              for (const pwz of pagesWithHumanAudio) {
                pwz.hasHumanAudio = false;
              }
            }
          }
        }
      }
    }

    let addedGlobalAudioToManifest = false;
    // Full Kitaboo: Silero VAD — forbid SMIL from starting highlight inside silence (no flicker during breath)
    let globalSilencePeriods = [];
    if (useGlobalAudio && globalAudioPathForVad && process.env.USE_SILERO_VAD === '1') {
      try {
        const available = await sileroVadService.isSileroAvailable();
        if (available) {
          const vad = await sileroVadService.getSilencePeriods(globalAudioPathForVad, 0.03);
          globalSilencePeriods = vad.silence_periods || [];
          console.log(`[KitabooFXL] Silero VAD: ${globalSilencePeriods.length} silence periods (SMIL will not start highlight in silence).`);
        }
      } catch (e) {
        console.warn('[KitabooFXL] Silero VAD failed, continuing without silence constraint:', e.message);
      }
    }

    for (let i = 0; i < pagesWithZones.length; i++) {
      const { pageNum, page, pageZones, textZones, hasHumanAudio, humanAudioPath } = pagesWithZones[i];

      // Ensure every zone has a valid id so XHTML and SMIL reference the same elements (sync fix)
      pageZones.forEach((z, zi) => {
        if (z.type === 'image') return;
        const raw = z.id != null ? String(z.id).trim() : '';
        if (!raw) z.id = `p${pageNum}_z${zi}`;
      });

      const xhtmlFileName = `page${pageNum}.xhtml`;
      const webpFileName = `page${pageNum}.webp`;
      let audioFileName = `page${pageNum}.mp3`;
      const smilFileName = `page${pageNum}.smil`;
      
      const systemImagePath = page.imagePath || path.join(intermediateDir, 'webp', `page_${pageNum}.webp`);
      
      await fs.copyFile(systemImagePath, path.join(imagesDir, webpFileName)).catch(() => {});

      const pageText = textZones.map(z => z.content).join(' ');
      
      let smilFragments = [];
      let pageDuration = 0;
      const useHumanNarration = hasHumanAudio;

      if (pageText.trim() && useHumanNarration) {
        // Kitaboo Secret #6: use Global Offset Mapping when one long audio for whole book
        if (useGlobalAudio && sharedAudioFileName && globalAlignmentByPage[pageNum]?.length > 0) {
          audioFileName = sharedAudioFileName;
          const alignmentResult = globalAlignmentByPage[pageNum];
          const guardedAlignment = enforceMonotonic(alignmentResult);
          const alignmentMap = Object.fromEntries(guardedAlignment.map(r => [r.id, { startTime: r.startTime, endTime: r.endTime }]));
          pageDuration = guardedAlignment.length > 0 ? Math.max(...guardedAlignment.map(r => r.endTime)) : 0;
          
          // Warn if duration seems compressed
          if (pageDuration < 1.0 && textZones.length > 5) {
            console.warn(`[KitabooFXL] Page ${pageNum}: Suspiciously short duration ${pageDuration.toFixed(2)}s for ${textZones.length} zones. Check alignment.`);
          }
          
          smilDurations[`smil${pageNum}`] = pageDuration;

          const lineFragmentGroups = {};
          const regularZones = [];
          textZones.forEach(zone => {
            if (zone.isLineFragment && zone.baseZoneId) {
              if (!lineFragmentGroups[zone.baseZoneId]) lineFragmentGroups[zone.baseZoneId] = [];
              lineFragmentGroups[zone.baseZoneId].push(zone);
            } else {
              regularZones.push(zone);
            }
          });
          const sortedFragmentGroups = Object.entries(lineFragmentGroups)
            .map(([baseId, fragments]) => ({
              baseId,
              fragments: fragments.sort((a, b) => (a.lineIndex || 0) - (b.lineIndex || 0)),
              readingOrder: fragments[0].readingOrder || 999
            }))
            .sort((a, b) => a.readingOrder - b.readingOrder);
          const allZoneGroups = [
            ...regularZones.map(z => ({ type: 'regular', zone: z, readingOrder: z.readingOrder || 999 })),
            ...sortedFragmentGroups.map(g => ({ type: 'fragment', ...g, readingOrder: g.readingOrder }))
          ].sort((a, b) => a.readingOrder - b.readingOrder);

          const propagatedBases = new Set();
          allZoneGroups.forEach(group => {
            if (group.type === 'fragment') {
              const frags = group.fragments;
              const times = frags.map(f => alignmentMap[f.id]).filter(Boolean);
              if (times.length === 0) return;
              const startTime = Math.min(...times.map(t => t.startTime));
              const endTime = Math.max(...times.map(t => t.endTime));
              frags.forEach(frag => {
                smilFragments.push({ id: frag.id, startTime, endTime });
              });
            } else {
              const zone = group.zone;
              const t = alignmentMap[zone.id];
              if (t) {
                smilFragments.push({ id: zone.id, startTime: t.startTime, endTime: t.endTime });
                return;
              }
              const wordMatch = String(zone.id || '').match(/_w(\d+)$/);
              if (wordMatch) {
                const baseId = zone.id.replace(/_w\d+$/, '');
                const sent = alignmentMap[baseId];
                if (sent && !propagatedBases.has(baseId)) {
                  const wordZones = regularZones.filter(z => z.id && String(z.id).replace(/_w\d+$/, '') === baseId);
                  wordZones.sort((a, b) => {
                    const na = parseInt((a.id || '').match(/_w(\d+)$/)?.[1] ?? '0', 10);
                    const nb = parseInt((b.id || '').match(/_w(\d+)$/)?.[1] ?? '0', 10);
                    return na - nb;
                  });
                  const totalChars = wordZones.reduce((sum, z) => sum + (z.content || '').length, 0);
                  if (totalChars > 0) {
                    const dur = sent.endTime - sent.startTime;
                    let cumulative = 0;
                    wordZones.forEach(wz => {
                      const wordChars = (wz.content || '').length;
                      const startTime = sent.startTime + (cumulative / totalChars) * dur;
                      const endTime = startTime + (wordChars / totalChars) * dur;
                      smilFragments.push({ id: wz.id, startTime, endTime });
                      cumulative += wordChars;
                    });
                    propagatedBases.add(baseId);
                  }
                }
              }
            }
          });
          // SMIL order = reading order (no sort by startTime)
          const guardedFragments = enforceMonotonic(smilFragments, 0.001);
          smilFragments = guardedFragments;
          const smilOptions = {
            minDurationSec: 0.001,
            silencePeriods: globalSilencePeriods,
            audioDurationSec: pageDuration
          };
          const smilContent = EpubGenerator.generateFxlSmil({
            xhtmlFileName,
            audioFileName,
            jobId,
            pageNum
          }, guardedFragments, smilOptions);
          await fs.writeFile(path.join(epubDir, smilFileName), smilContent);
          if (guardedFragments.length > 0) {
            console.log(`[KitabooFXL] Page ${pageNum}: SMIL written with ${guardedFragments.length} fragments → ${xhtmlFileName}#${guardedFragments[0]?.id}…`);
          }
          manifest.push({ id: `smil${pageNum}`, href: smilFileName, mediaType: 'application/smil+xml' });
          if (!addedGlobalAudioToManifest) {
            manifest.push({ id: 'audio_narration', href: `audio/${sharedAudioFileName}`, mediaType: 'audio/mpeg' });
            addedGlobalAudioToManifest = true;
          }
          totalDuration += pageDuration;
        } else {
          // Per-page alignment: only when this page has its own SHORT clip (one clip per page).
          // When we have global audio (one long file for the book), NEVER run Aeneas per-page with that file —
          // it causes "duration stretching", fallback score -1.00, and wrong clipBegin/clipEnd.
          const useGlobalAudioButNoDataForPage = useGlobalAudio && sharedAudioFileName;
          let audioDurationSec = 0;
          try {
            audioDurationSec = parseFloat(execSync(
              `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${humanAudioPath}"`,
              { encoding: 'utf8' }
            ).trim());
          } catch (_) {}
          const FULL_BOOK_AUDIO_THRESHOLD_SEC = 90;
          const segmentCount = textZones.length;
          const skipPerPageAeneas = useGlobalAudioButNoDataForPage
            ? true
            : (audioDurationSec > FULL_BOOK_AUDIO_THRESHOLD_SEC && segmentCount <= 15);
          if (skipPerPageAeneas) {
            if (useGlobalAudioButNoDataForPage) {
              console.log(`[KitabooFXL] Page ${pageNum}: no global alignment data (e.g. image-only); skipping per-page Aeneas (Whisper-Anchor: one file only).`);
            } else {
              console.warn(`[KitabooFXL] Page ${pageNum}: SKIP per-page Aeneas — audio is ${audioDurationSec.toFixed(0)}s but page has only ${segmentCount} segments (would stretch highlights). Use "1 file (all pages)" and upload narration.mp3 for global alignment.`);
            }
          }
          if (!skipPerPageAeneas) {
          const epubAudioPath = path.join(audioDir, audioFileName);
          await fs.copyFile(humanAudioPath, epubAudioPath).catch(() => {});
          try {
            let alignmentResult = [];
            const syntheticXhtml = this.buildSyntheticXhtmlForAlignment(textZones);
            try {
              const autoSyncResult = await aeneasService.autoSync(humanAudioPath, syntheticXhtml, {
                language: 'eng',
                granularity: 'sentence',
                propagateWords: false,
                disableDefaultExclusions: true,
                detectPauses: true
              });
              if (autoSyncResult.sentences && autoSyncResult.sentences.length > 0) {
                alignmentResult = autoSyncResult.sentences.map(s => ({
                  id: s.id,
                  startTime: s.startTime,
                  endTime: s.endTime
                }));
                console.log(`[KitabooFXL] Page ${pageNum}: human narration aligned via XHTML pipeline (${alignmentResult.length} segments, with refinement)`);
              }
            } catch (xhtmlErr) {
              console.warn(`[KitabooFXL] Page ${pageNum} XHTML pipeline failed, using plain-segment alignment:`, xhtmlErr.message);
            }
            if (alignmentResult.length === 0) {
              const segments = textZones.map(z => ({ id: z.id, text: z.content || '' }));
              alignmentResult = await aeneasService.alignPlainSegments(humanAudioPath, segments, { language: 'eng' });
              console.log(`[KitabooFXL] Page ${pageNum}: human narration aligned via plain segments (${alignmentResult.length} segments)`);
            }

            let audioDurationSec = 0;
            try {
              audioDurationSec = parseFloat(execSync(
                `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${humanAudioPath}"`,
                { encoding: 'utf8' }
              ).trim());
            } catch (_) {}
            if (audioDurationSec > 120 && textZones.length <= 8) {
              console.warn(`[KitabooFXL] Page ${pageNum}: audio is ${audioDurationSec.toFixed(1)}s but page has only ${textZones.length} segments. Use one clip per page (page_${pageNum}.mp3 = narration for page ${pageNum} only).`);
            }
            if (alignmentResult.length >= 2) {
              const last = alignmentResult[alignmentResult.length - 1];
              const lastDur = last.endTime - last.startTime;
              const avgOthers = alignmentResult.slice(0, -1).reduce((s, r) => s + (r.endTime - r.startTime), 0) / (alignmentResult.length - 1);
              const GHOST_THRESHOLD_SEC = 60;
              if (lastDur > GHOST_THRESHOLD_SEC && lastDur > avgOthers * 3) {
                const capEnd = last.startTime + Math.min(GHOST_THRESHOLD_SEC, Math.max(avgOthers * 2, 10));
                console.warn(`[KitabooFXL] Page ${pageNum}: capping "ghost" last segment (was ${lastDur.toFixed(1)}s) to ${(capEnd - last.startTime).toFixed(1)}s. Use one clip per page.`);
                alignmentResult[alignmentResult.length - 1] = { ...last, endTime: capEnd };
              }
            }

            const guardedAlignment = enforceMonotonic(alignmentResult);
            const alignmentMap = Object.fromEntries(guardedAlignment.map(r => [r.id, { startTime: r.startTime, endTime: r.endTime }]));
          pageDuration = guardedAlignment.length > 0
            ? Math.max(...guardedAlignment.map(r => r.endTime))
            : 0;
          smilDurations[`smil${pageNum}`] = pageDuration;

          const lineFragmentGroups = {};
          const regularZones = [];
          textZones.forEach(zone => {
            if (zone.isLineFragment && zone.baseZoneId) {
              if (!lineFragmentGroups[zone.baseZoneId]) lineFragmentGroups[zone.baseZoneId] = [];
              lineFragmentGroups[zone.baseZoneId].push(zone);
            } else {
              regularZones.push(zone);
            }
          });
          const sortedFragmentGroups = Object.entries(lineFragmentGroups)
            .map(([baseId, fragments]) => ({
              baseId,
              fragments: fragments.sort((a, b) => (a.lineIndex || 0) - (b.lineIndex || 0)),
              readingOrder: fragments[0].readingOrder || 999
            }))
            .sort((a, b) => a.readingOrder - b.readingOrder);
          const allZoneGroups = [
            ...regularZones.map(z => ({ type: 'regular', zone: z, readingOrder: z.readingOrder || 999 })),
            ...sortedFragmentGroups.map(g => ({ type: 'fragment', ...g, readingOrder: g.readingOrder }))
          ].sort((a, b) => a.readingOrder - b.readingOrder);

          allZoneGroups.forEach(group => {
            if (group.type === 'fragment') {
              const frags = group.fragments;
              const times = frags.map(f => alignmentMap[f.id]).filter(Boolean);
              if (times.length === 0) return;
              const startTime = Math.min(...times.map(t => t.startTime));
              const endTime = Math.max(...times.map(t => t.endTime));
              frags.forEach(frag => {
                smilFragments.push({ id: frag.id, startTime, endTime });
              });
            } else {
              const t = alignmentMap[group.zone.id];
              if (t) {
                smilFragments.push({ id: group.zone.id, startTime: t.startTime, endTime: t.endTime });
              }
            }
          });
          // SMIL order = reading order (no sort by startTime)
          const guardedFragments = enforceMonotonic(smilFragments, 0.001);
          smilFragments = guardedFragments;
          const smilOptionsPerPage = {
            minDurationSec: 0.05,
            audioDurationSec: audioDurationSec > 0 ? audioDurationSec : undefined
          };
          const smilContent = EpubGenerator.generateFxlSmil({
            xhtmlFileName,
            audioFileName,
            jobId,
            pageNum
          }, guardedFragments, smilOptionsPerPage);
          await fs.writeFile(path.join(epubDir, smilFileName), smilContent);
          if (guardedFragments.length > 0) {
            console.log(`[KitabooFXL] Page ${pageNum}: SMIL (per-page) written with ${guardedFragments.length} fragments → ${xhtmlFileName}#${guardedFragments[0]?.id}…`);
          }
          manifest.push({ id: `smil${pageNum}`, href: smilFileName, mediaType: 'application/smil+xml' });
          manifest.push({ id: `audio${pageNum}`, href: `audio/${audioFileName}`, mediaType: 'audio/mpeg' });
          totalDuration += pageDuration;
        } catch (alignErr) {
          console.warn(`[KitabooFXL] Page ${pageNum} human alignment failed, falling back to TTS:`, alignErr.message);
        }
          }
      }
      }

      if (pageText.trim() && !useHumanNarration) {
        // TTS drift fix: build allZoneGroups FIRST, then pageText from it so TTS receives
        // text in the exact order we consume timings (prevents word-index drift)
        const lineFragmentGroups = {};
        const regularZones = [];
        textZones.forEach(zone => {
          if (zone.isLineFragment && zone.baseZoneId) {
            if (!lineFragmentGroups[zone.baseZoneId]) lineFragmentGroups[zone.baseZoneId] = [];
            lineFragmentGroups[zone.baseZoneId].push(zone);
          } else {
            regularZones.push(zone);
          }
        });
        const sortedFragmentGroups = Object.entries(lineFragmentGroups)
          .map(([baseId, fragments]) => ({
            baseId,
            fragments: fragments.sort((a, b) => (a.lineIndex || 0) - (b.lineIndex || 0)),
            readingOrder: fragments[0].readingOrder || 999
          }))
          .sort((a, b) => a.readingOrder - b.readingOrder);
        const allZoneGroups = [...regularZones.map(z => ({ type: 'regular', zone: z, readingOrder: z.readingOrder || 999 })),
                              ...sortedFragmentGroups.map(g => ({ type: 'fragment', ...g, readingOrder: g.readingOrder }))]
          .sort((a, b) => a.readingOrder - b.readingOrder);

        const pageTextFromGroups = allZoneGroups
          .map((g) => g.type === 'fragment' ? g.fragments.map((f) => (f.content || '').trim()).join(' ') : (g.zone.content || '').trim())
          .filter((s) => s.length > 0)
          .join(' ');

        const ttsDurationFactor = parseFloat(process.env.TTS_DURATION_SCALE_FACTOR || process.env.SMIL_AUDIO_DURATION_FACTOR || '0.92', 10);
        const ttsResult = await TtsService.synthesizePageAudio({
          text: pageTextFromGroups || pageText,
          audioOutPath: path.join(audioDir, audioFileName),
          voice: voice || {},
          durationScaleFactor: Number.isFinite(ttsDurationFactor) ? ttsDurationFactor : 0.92
        });

        if (ttsResult.audioFilePath) {
          const actualAudioDuration = TtsService.getMp3DurationSec(ttsResult.audioFilePath);
          pageDuration = actualAudioDuration != null && actualAudioDuration > 0
            ? actualAudioDuration
            : (ttsResult.timings.length > 0 ? ttsResult.timings[ttsResult.timings.length - 1].endTimeSec : 0);
          smilDurations[`smil${pageNum}`] = pageDuration;

          const totalZoneWords = allZoneGroups.reduce((sum, g) => {
            if (g.type === 'fragment') {
              return sum + g.fragments.reduce((s, f) => s + (f.content || '').split(/\s+/).filter((w) => w.length > 0).length, 0);
            }
            return sum + (g.zone.content || '').split(/\s+/).filter((w) => w.length > 0).length;
          }, 0);
          if (totalZoneWords !== ttsResult.timings.length) {
            console.warn(`[KitabooFXL] Page ${pageNum}: word count mismatch (zones: ${totalZoneWords}, TTS: ${ttsResult.timings.length}) — may cause slight sync drift`);
          }

          let timingIndex = 0;
          let lastUsedEndSec = 0;
          const remainingWordsFrom = (currentGroup) => {
            let count = 0;
            const idx = allZoneGroups.indexOf(currentGroup);
            for (let j = idx >= 0 ? idx : 0; j < allZoneGroups.length; j++) {
              const g = allZoneGroups[j];
              if (g.type === 'fragment') {
                count += g.fragments.reduce((s, f) => s + (f.content || '').split(/\s+/).filter((w) => w.length > 0).length, 0);
              } else {
                count += (g.zone.content || '').split(/\s+/).filter((w) => w.length > 0).length;
              }
            }
            return count;
          };

          allZoneGroups.forEach((group) => {
            if (group.type === 'fragment') {
              const fragments = group.fragments;
              const totalWords = fragments.reduce((sum, frag) => {
                const words = (frag.content || '').split(/\s+/).filter((w) => w.length > 0);
                return sum + words.length;
              }, 0);

              if (totalWords === 0) return;

              const firstTiming = ttsResult.timings[timingIndex];
              const lastIdx = Math.min(timingIndex + totalWords - 1, ttsResult.timings.length - 1);
              const lastTiming = ttsResult.timings[lastIdx];

              let startSec = firstTiming?.startTimeSec;
              let endSec = lastTiming?.endTimeSec;

              if (startSec == null || endSec == null) {
                const remWords = remainingWordsFrom(group);
                const remDur = Math.max(0, pageDuration - lastUsedEndSec);
                const step = remWords > 0 ? remDur / remWords : 0;
                startSec = lastUsedEndSec;
                endSec = lastUsedEndSec + totalWords * step;
              }

              if (startSec != null && endSec != null && endSec > startSec) {
                fragments.forEach((frag) => {
                  smilFragments.push({ id: frag.id, startTime: startSec, endTime: endSec });
                });
              }
              lastUsedEndSec = endSec != null ? endSec : lastUsedEndSec;
              timingIndex += totalWords;
            } else {
              const zone = group.zone;
              const zoneWords = (zone.content || '').split(/\s+/).filter((w) => w.length > 0);
              const isAlreadyWordLevel = zoneWords.length <= 1;

              if (syncLevel === 'word' && ttsResult.timings.length > 0) {
                if (isAlreadyWordLevel && zoneWords.length === 1) {
                  const timing = ttsResult.timings[Math.min(timingIndex, ttsResult.timings.length - 1)];
                  if (timing) {
                    smilFragments.push({
                      id: zone.id,
                      startTime: timing.startTimeSec,
                      endTime: timing.endTimeSec
                    });
                    lastUsedEndSec = timing.endTimeSec;
                  }
                  timingIndex++;
                } else {
                  zoneWords.forEach((word, wordIdx) => {
                    const timing = ttsResult.timings[Math.min(timingIndex, ttsResult.timings.length - 1)];
                    if (timing) {
                      smilFragments.push({
                        id: `${zone.id}_w${wordIdx}`,
                        startTime: timing.startTimeSec,
                        endTime: timing.endTimeSec
                      });
                      lastUsedEndSec = timing.endTimeSec;
                    }
                    timingIndex++;
                  });
                }
              } else {
                const firstTiming = ttsResult.timings[Math.min(timingIndex, ttsResult.timings.length - 1)];
                timingIndex += zoneWords.length;
                const lastTiming = ttsResult.timings[Math.min(timingIndex - 1, ttsResult.timings.length - 1)];

                let startSec = firstTiming?.startTimeSec;
                let endSec = lastTiming?.endTimeSec;
                if (startSec == null || endSec == null) {
                  const remWords = remainingWordsFrom(group);
                  const remDur = Math.max(0, pageDuration - lastUsedEndSec);
                  const step = remWords > 0 ? remDur / remWords : 0;
                  startSec = lastUsedEndSec;
                  endSec = lastUsedEndSec + zoneWords.length * step;
                }

                if (startSec != null && endSec != null && endSec > startSec) {
                  smilFragments.push({ id: zone.id, startTime: startSec, endTime: endSec });
                }
                lastUsedEndSec = endSec != null ? endSec : lastUsedEndSec;
              }
            }
          });
          // SMIL order = reading order (no sort by startTime)
          const guardedFragments = enforceMonotonic(smilFragments, 0.001);
          // SMIL_AUDIO_DURATION_FACTOR: 0.90 = highlights 10% faster. 1 = no change. Lower = faster.
          const durationFactor = parseFloat(process.env.SMIL_AUDIO_DURATION_FACTOR || '0.90', 10);
          const effectiveDuration = actualAudioDuration != null && !Number.isNaN(durationFactor) && durationFactor > 0 && durationFactor <= 1.5
            ? actualAudioDuration * Math.min(durationFactor, 1)
            : actualAudioDuration;
          const smilOptionsTts = {
            minDurationSec: 0.001,
            audioDurationSec: effectiveDuration
          };
          const smilContent = EpubGenerator.generateFxlSmil({
            xhtmlFileName,
            audioFileName,
            jobId,
            pageNum
          }, guardedFragments, smilOptionsTts);

          await fs.writeFile(path.join(epubDir, smilFileName), smilContent);
          
          manifest.push({ 
            id: `smil${pageNum}`, 
            href: smilFileName, 
            mediaType: 'application/smil+xml' 
          });
          manifest.push({ 
            id: `audio${pageNum}`, 
            href: `audio/${audioFileName}`, 
            mediaType: 'audio/mpeg' 
          });
          
          totalDuration += pageDuration;
        }
      }

      const xhtmlContent = EpubGenerator.generateFxlPage({
        width: page.dimensions.width,
        height: page.dimensions.height,
        imageName: webpFileName,
        pageNum: pageNum
      }, pageZones, { syncLevel });

      await fs.writeFile(path.join(epubDir, xhtmlFileName), xhtmlContent);

      manifest.push({ 
        id: `page${pageNum}`, 
        href: xhtmlFileName, 
        mediaType: 'application/xhtml+xml', 
        properties: smilFragments.length > 0 ? 'svg media-overlay' : 'svg',
        mediaOverlay: smilFragments.length > 0 ? `smil${pageNum}` : null
      });
      
      const imgProps = i === 0 ? 'cover-image' : null;
      manifest.push({ id: `img${pageNum}`, href: `images/${webpFileName}`, mediaType: 'image/webp', properties: imgProps });
      
      spine.push(`page${pageNum}`);
    }

    const opfContent = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">
        <dc:identifier id="pub-id">urn:uuid:${uuidv4()}</dc:identifier>
        <dc:title>Kitaboo FXL Export</dc:title>
        <dc:creator>Kitaboo FXL Engine</dc:creator>
        <dc:date>${new Date().toISOString().split('T')[0]}</dc:date>
        <dc:language>en</dc:language>
        <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
        <meta property="rendition:layout">pre-paginated</meta>
        <meta property="rendition:orientation">auto</meta>
        <meta property="rendition:spread">auto</meta>
        <meta property="media:duration">${totalDuration.toFixed(3)}s</meta>
        ${Object.entries(smilDurations).map(([id, dur]) => `<meta property="media:duration" refines="#${id}">${dur.toFixed(3)}s</meta>`).join('\n        ')}
        ${Object.keys(smilDurations).length > 0 ? '<meta property="media:active-class">-epub-media-overlay-active</meta>\n        <meta property="media:playback-active-class">-epub-media-overlay-playing</meta>' : ''}
        ${manifest.find(i => i.properties === 'cover-image') ? `<meta name="cover" content="${manifest.find(i => i.properties === 'cover-image').id}"/>` : ''}
    </metadata>
    <manifest>
        <item id="css" href="css/style.css" media-type="text/css"/>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        ${manifest.map(item => `<item id="${item.id}" href="${item.href}" media-type="${item.mediaType}"${item.properties ? ` properties="${item.properties}"` : ''}${item.mediaOverlay ? ` media-overlay="${item.mediaOverlay}"` : ''}/>`).join('\n        ')}
    </manifest>
    <spine>
        ${spine.map(id => `<itemref idref="${id}"/>`).join('\n        ')}
    </spine>
</package>`;

    await fs.writeFile(path.join(epubDir, 'content.opf'), opfContent);

    const navContent = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Table of Contents</title></head>
<body>
    <nav epub:type="toc">
        <h1>Table of Contents</h1>
        <ol>
            ${spine.map((id, idx) => `<li><a href="page${idx+1}.xhtml">Page ${idx+1}</a></li>`).join('\n            ')}
        </ol>
    </nav>
</body>
</html>`;
    await fs.writeFile(path.join(epubDir, 'nav.xhtml'), navContent);

    const metaInfDir = path.join(tempDir, 'META-INF');
    await fs.mkdir(metaInfDir, { recursive: true });
    await fs.writeFile(path.join(metaInfDir, 'container.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
    <rootfiles>
        <rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/>
    </rootfiles>
</container>`);
    await fs.writeFile(path.join(tempDir, 'mimetype'), 'application/epub+zip');

    const epubFileName = `kitaboo_fxl_${jobId}.epub`;
    const finalPath = path.join(outputDir, epubFileName);
    await new Promise((resolve, reject) => {
      const output = createWriteStream(finalPath);
      const archive = archiver('zip', { zlib: { level: 9 } });
      output.on('close', () => resolve());
      archive.on('error', reject);
      archive.pipe(output);
      archive.file(path.join(tempDir, 'mimetype'), { name: 'mimetype', store: true });
      archive.directory(metaInfDir, 'META-INF');
      archive.directory(epubDir, 'EPUB');
      archive.finalize();
    });

    // Post-assembly check: verify generated EPUB structure
    const checkResult = await KitabooFxlService.checkGeneratedEpub(finalPath);
    if (checkResult.ok) {
      console.log(`[KitabooFXL] FXL EPUB assembled at ${finalPath} (${checkResult.pages} pages, ${checkResult.smilCount} SMIL, ${checkResult.audioCount} audio)`);
    } else {
      console.warn(`[KitabooFXL] FXL EPUB written at ${finalPath} but validation reported: ${checkResult.error}`);
    }
    return finalPath;
  }

  /**
   * Check generated FXL EPUB: required entries and basic structure.
   * @param {string} epubPath - Path to kitaboo_fxl_<jobId>.epub
   * @returns {Promise<{ok: boolean, pages?: number, smilCount?: number, audioCount?: number, error?: string}>}
   */
  static async checkGeneratedEpub(epubPath) {
    try {
      const JSZip = (await import('jszip')).default;
      const buf = await fs.readFile(epubPath);
      const zip = await JSZip.loadAsync(buf);
      const names = Object.keys(zip.files);

      const has = (p) => names.some(n => n === p || n.startsWith(p + '/'));

      if (!names.includes('mimetype')) return { ok: false, error: 'missing mimetype' };
      const mimetypeEntry = zip.files['mimetype'];
      // JSZip internal compression method 0 is STORE (uncompressed)
      const isUncompressed = mimetypeEntry._data?.compression?.method === 0 || 
                             mimetypeEntry.options?.compression === 'STORE' ||
                             mimetypeEntry.compression === 'STORE';
      
      if (!isUncompressed && mimetypeEntry._data?.compression?.method !== undefined) {
        return { ok: false, error: 'mimetype must be uncompressed' };
      }

      if (!has('META-INF/container.xml')) return { ok: false, error: 'missing META-INF/container.xml' };
      if (!has('EPUB/content.opf')) return { ok: false, error: 'missing EPUB/content.opf' };
      if (!has('EPUB/nav.xhtml')) return { ok: false, error: 'missing EPUB/nav.xhtml' };
      if (!has('EPUB/css/style.css')) return { ok: false, error: 'missing EPUB/css/style.css' };

      const pageXhtml = names.filter(n => n.startsWith('EPUB/page') && n.endsWith('.xhtml')).length;
      const smilCount = names.filter(n => n.startsWith('EPUB/') && n.endsWith('.smil')).length;
      const audioCount = names.filter(n => n.startsWith('EPUB/audio/')).length;

      if (pageXhtml < 1) return { ok: false, error: 'no page XHTML files (EPUB/pageN.xhtml)' };

      return { ok: true, pages: pageXhtml, smilCount, audioCount };
    } catch (e) {
      return { ok: false, error: e.message || 'failed to read EPUB' };
    }
  }
}
