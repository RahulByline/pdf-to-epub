import express from 'express';
import multer from 'multer';
import { KitabooFxlService } from '../services/KitabooFxlService.js';
import { kitabooFxlJobStore } from '../services/kitabooFxlJobStore.js';
import { PdfDocumentModel } from '../models/PdfDocument.js';
import { KitabooZoneModel } from '../models/KitabooZone.js';
import { successResponse, errorResponse } from '../utils/responseHandler.js';
import { getHtmlIntermediateDir, getEpubOutputDir } from '../config/fileStorage.js';
import path from 'path';
import fs from 'fs/promises';
import { execSync } from 'child_process';
import sharp from 'sharp';

const router = express.Router();

const kitabooHumanAudioUpload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, cb) => {
      const dir = path.join(getHtmlIntermediateDir(), `kitaboo_${req.params.jobId}`, 'human_audio');
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, `page_${req.params.pageNumber}.mp3`);
    }
  }),
  limits: { fileSize: 150 * 1024 * 1024 }
});

/** Single long audio for all pages: save as narration.mp3 */
const kitabooSingleBookAudioUpload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, cb) => {
      const dir = path.join(getHtmlIntermediateDir(), `kitaboo_${req.params.jobId}`, 'human_audio');
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      cb(null, dir);
    },
    filename: (_req, _file, cb) => cb(null, 'narration.mp3')
  }),
  limits: { fileSize: 150 * 1024 * 1024 }
});

/**
 * GET /api/kitaboo/ready/:jobId
 * Check if this job has WebP assets; if so return { ready: true, pages } so frontend can load without re-running.
 * If job is not in memory (e.g. after restart), recover from DB and hydrate store so studio can open.
 */
router.get('/ready/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) {
        const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
        const webpDir = path.join(intermediateDir, 'webp');
        try {
          await fs.access(webpDir);
          kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
          job = kitabooFxlJobStore.get(jobId);
        } catch {
          return successResponse(res, { ready: false });
        }
      }
    }
    if (!job) return successResponse(res, { ready: false });
    const pdfId = job.pdfId;
    const pdfDoc = await PdfDocumentModel.findById(pdfId);
    if (!pdfDoc) return successResponse(res, { ready: false });

    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const webpDir = path.join(intermediateDir, 'webp');
    try {
      await fs.access(webpDir);
    } catch {
      return successResponse(res, { ready: false });
    }

    const pdfPageCount = await KitabooFxlService.getPdfPageCount(pdfDoc.file_path);
    const existingWebps = await fs.readdir(webpDir).catch(() => []);
    const webpFiles = existingWebps.filter(f => f.endsWith('.webp'));
    webpFiles.sort((a, b) => {
      const na = parseInt(a.match(/page_?(\d+)/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/page_?(\d+)/i)?.[1] || '0', 10);
      return na - nb;
    });
    if (pdfPageCount <= 0 || webpFiles.length !== pdfPageCount) {
      return successResponse(res, { ready: false });
    }

    const normalizedAssets = await KitabooFxlService.loadExistingWebpAssets(webpDir);
    const existingZones = await KitabooZoneModel.getZonesByJobId(jobId);
    const finalZones = normalizedAssets.map((_, index) => existingZones[index + 1] || []);

    const pages = normalizedAssets.map((asset, index) => {
      const pageNum = index + 1;
      const rawZones = finalZones[index] || [];
      const zones = KitabooFxlService.normalizeZoneIdsForPage(pageNum, rawZones);
      return {
        pageNumber: pageNum,
        imagePath: `/html_intermediate/kitaboo_${jobId}/webp/${asset.fileName}`,
        dimensions: asset.dimensions,
        zones
      };
    });

    return successResponse(res, { ready: true, pages, jobId, pdfId });
  } catch (error) {
    console.error('[KitabooRoute] Ready check error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/jobs
 * List all FXL conversion jobs (for Conversions page). In-memory jobs are merged with
 * jobs recovered from kitaboo_zones so completed FXL jobs survive server restart.
 */
router.get('/jobs', async (req, res) => {
  try {
    const inMemory = kitabooFxlJobStore.listAll();
    const inMemoryIds = new Set(inMemory.map(j => String(j.jobId)));
    const fromDb = await KitabooZoneModel.getDistinctJobs();
    const recovered = fromDb
      .filter(({ jobId }) => !inMemoryIds.has(String(jobId)))
      .map(({ jobId, pdfId }) => ({
        jobId,
        pdfId: String(pdfId),
        pdfDocumentId: parseInt(pdfId, 10),
        jobType: 'FXL',
        id: jobId,
        status: 'COMPLETED',
        progressPercentage: 100,
        currentStep: 'Complete',
        createdAt: null,
        completedAt: null
      }));
    const jobs = [...inMemory, ...recovered].sort((a, b) => {
      const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return dateB - dateA;
    });
    return successResponse(res, jobs);
  } catch (error) {
    console.error('[KitabooRoute] List jobs error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/job/:jobId
 * Get FXL job status and progress (for polling). If job not in memory, recover from DB so studio can open.
 */
router.get('/job/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) {
        kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
        job = kitabooFxlJobStore.get(jobId);
      }
    }
    if (!job) return errorResponse(res, 'No job found', 404);
    return successResponse(res, {
      jobId: job.jobId,
      pdfId: job.pdfId,
      status: job.status,
      progressPercentage: job.progressPercentage,
      currentStep: job.currentStep,
      error: job.error || undefined,
      pages: job.pages || undefined
    });
  } catch (error) {
    console.error('[KitabooRoute] Job status error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/process/:pdfId
 * Start the Kitaboo FXL workflow for a PDF. Runs in background; returns 202 with jobId. Client should poll GET /job/:pdfId for progress.
 */
router.post('/process/:pdfId', async (req, res) => {
  try {
    const { pdfId } = req.params;
    const pdfDoc = await PdfDocumentModel.findById(pdfId);

    if (!pdfDoc) {
      return errorResponse(res, 'PDF document not found', 404);
    }

    const jobId = Date.now().toString();
    kitabooFxlJobStore.start(pdfId, jobId);

    KitabooFxlService.processPdf(jobId, pdfDoc.file_path, pdfId, (progress, currentStep) => {
      kitabooFxlJobStore.updateProgress(jobId, { progressPercentage: progress, currentStep });
    })
      .then((result) => {
        kitabooFxlJobStore.complete(jobId, result.pages);
      })
      .catch((err) => {
        console.error('[KitabooRoute] FXL process error:', err);
        kitabooFxlJobStore.fail(jobId, err.message);
      });

    res.status(202).json({
      success: true,
      data: {
        jobId,
        pdfId,
        status: 'IN_PROGRESS',
        progressPercentage: 0,
        currentStep: 'Starting...',
        message: 'FXL conversion started. Poll GET /api/kitaboo/job/' + jobId + ' for progress.'
      }
    });
  } catch (error) {
    console.error('[KitabooRoute] Error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/split-zones-by-level/:jobId/:pageNumber
 * Body: { syncLevel: 'word' | 'sentence', useAI?: boolean, zones?: Array, selectedIds?: string[] }
 */
router.post('/split-zones-by-level/:jobId/:pageNumber', async (req, res) => {
  try {
    const { jobId, pageNumber } = req.params;
    const { syncLevel, useAI: useAIFromBody, zones: zonesFromClient, selectedIds } = req.body;
    const level = (syncLevel === 'sentence' ? 'sentence' : 'word');
    const useAI = useAIFromBody !== false;
    const result = await KitabooFxlService.splitZonesBySyncLevel(
      jobId,
      parseInt(pageNumber, 10),
      level,
      useAI,
      Array.isArray(zonesFromClient) ? zonesFromClient : undefined,
      Array.isArray(selectedIds) ? selectedIds : undefined
    );
    return successResponse(res, result);
  } catch (error) {
    console.error('[KitabooRoute] Split zones error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/save-zones/:jobId/:pageNumber
 * Save manual zone adjustments for a specific page (job-scoped).
 * If job not in memory (e.g. recovered job), restore from DB so save succeeds.
 */
router.post('/save-zones/:jobId/:pageNumber', async (req, res) => {
  try {
    const { jobId, pageNumber } = req.params;
    const { zones } = req.body;
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) {
        kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
        job = kitabooFxlJobStore.get(jobId);
      }
    }
    if (!job) return errorResponse(res, 'Job not found', 404);
    const pdfId = parseInt(job.pdfId, 10);
    const result = await KitabooFxlService.saveManualZones(jobId, pdfId, parseInt(pageNumber, 10), zones);
    return successResponse(res, result);
  } catch (error) {
    console.error('[KitabooRoute] Save Error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/human-audio/:jobId/full
 * Upload one long audio file for all pages (single narration for whole book).
 * Saved as narration.mp3; assembly uses global offset mapping.
 */
router.post('/human-audio/:jobId/full', kitabooSingleBookAudioUpload.single('audio'), async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!req.file) return errorResponse(res, 'No audio file uploaded', 400);
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
      job = kitabooFxlJobStore.get(jobId);
    }
    if (!job) return errorResponse(res, 'Job not found', 404);
    return successResponse(res, {
      jobId,
      path: req.file.path,
      message: 'Single long audio uploaded for all pages (narration.mp3). Export FXL EPUB 3 will use global offset mapping.'
    });
  } catch (error) {
    console.error('[KitabooRoute] Single book audio upload error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/human-audio/:jobId/:pageNumber
 * Upload human-narrated audio for one page (for forced alignment / Kitaboo-style sync).
 */
router.post('/human-audio/:jobId/:pageNumber', kitabooHumanAudioUpload.single('audio'), async (req, res) => {
  try {
    const { jobId, pageNumber } = req.params;
    if (!req.file) return errorResponse(res, 'No audio file uploaded', 400);
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
      job = kitabooFxlJobStore.get(jobId);
    }
    if (!job) return errorResponse(res, 'Job not found', 404);
    return successResponse(res, {
      jobId,
      pageNumber: parseInt(pageNumber, 10),
      path: req.file.path,
      message: `Human narration uploaded for page ${pageNumber}. Use "Export FXL EPUB 3" with human narration to sync.`
    });
  } catch (error) {
    console.error('[KitabooRoute] Human audio upload error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/human-audio/:jobId
 * List which pages have human narration uploaded, and whether single book audio exists.
 */
router.get('/human-audio/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const dir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`, 'human_audio');
    let files = [];
    try {
      files = await fs.readdir(dir);
    } catch {
      return successResponse(res, { jobId, pages: [], singleBookAudio: false });
    }
    const singleBookNames = ['narration.mp3', 'full.mp3', 'audio.mp3', 'book.mp3'];
    const singleBookAudio = singleBookNames.some(name => files.includes(name)) ||
      (files.filter(f => /\.(mp3|wav|m4a)$/i.test(f)).length === 1);
    const pages = files
      .filter(f => /^page_(\d+)\.mp3$/i.test(f))
      .map(f => parseInt(f.match(/^page_(\d+)\.mp3$/i)[1], 10))
      .sort((a, b) => a - b);
    return successResponse(res, { jobId, pages, singleBookAudio: !!singleBookAudio });
  } catch (error) {
    console.error('[KitabooRoute] Human audio list error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/publish/:jobId
 * Generate the final FXL EPUB for this job.
 * If job not in memory (e.g. recovered job), restore from DB so publish succeeds.
 */
router.post('/publish/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { syncLevel, voice, useWhisperAlignment } = req.body;
    if (voice?.name) {
      console.log(`[Kitaboo] Publish requested with TTS voice: ${voice.name} (${voice.ssmlGender || '—'})`);
    }
    if (useWhisperAlignment === true || useWhisperAlignment === 'true' ||
        (useWhisperAlignment == null && process.env.USE_WHISPER_ALIGNMENT === '1')) {
      console.log('[Kitaboo] Publish requested with Whisper alignment (transcription + fuzzy match).');
    }
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) {
        kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
        job = kitabooFxlJobStore.get(jobId);
      }
    }
    if (!job) return errorResponse(res, 'Job not found', 404);
    const pdfId = job.pdfId;

    const zonesByPage = await KitabooZoneModel.getZonesByJobId(jobId);
    const pdfDoc = await PdfDocumentModel.findById(pdfId);
    if (!pdfDoc) return errorResponse(res, 'PDF document not found', 404);

    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const webpDir = path.join(intermediateDir, 'webp');
    try {
      await fs.access(webpDir);
    } catch (e) {
      throw new Error(`Asset directory not found for job ${jobId}. Re-run conversion.`);
    }
    
    // Read webp files to get dimensions and sort them correctly
    const files = await fs.readdir(webpDir);
    const webpFiles = files.filter(f => f.endsWith('.webp'));
    
    // Sort files by page number to ensure correct sequence in EPUB
    webpFiles.sort((a, b) => {
      const numA = parseInt(a.match(/page_(\d+)/)?.[1] || "0");
      const numB = parseInt(b.match(/page_(\d+)/)?.[1] || "0");
      return numA - numB;
    });

    const pagesData = [];
    for (const file of webpFiles) {
      const pageNum = parseInt(file.match(/page_(\d+)/)?.[1] || "0");
      if (pageNum === 0) continue;
      
      const metadata = await sharp(path.join(webpDir, file)).metadata();
      let zones = zonesByPage[pageNum] || [];
      // Fix: correct zone IDs on-the-fly (bug: frontend merge defaulted to p1_ on all pages)
      zones = zones.map(z => {
        if (!z.id || typeof z.id !== 'string') return z;
        const match = z.id.match(/^p(\d+)_/);
        const idPageNum = match ? parseInt(match[1], 10) : null;
        if (idPageNum && idPageNum !== pageNum) {
          const correctedId = z.id.replace(/^p\d+_/, `p${pageNum}_`);
          console.log(`[KitabooRoute] Correcting zone ID on page ${pageNum}: ${z.id} → ${correctedId}`);
          return { ...z, id: correctedId };
        }
        return z;
      });
      pagesData.push({
        imagePath: path.join(webpDir, file),
        dimensions: { width: metadata.width, height: metadata.height },
        zones
      });
    }

    // When frontend doesn't send useWhisperAlignment, use .env USE_WHISPER_ALIGNMENT
    const useWhisper = useWhisperAlignment === true || useWhisperAlignment === 'true' ||
      (useWhisperAlignment == null && process.env.USE_WHISPER_ALIGNMENT === '1');
    const epubPath = await KitabooFxlService.assembleFxlEpub(jobId, pagesData, {
      syncLevel: syncLevel || 'word',
      voice: voice || undefined,
      useWhisperAlignment: useWhisper
    });
    
    return successResponse(res, { 
      epubPath: path.basename(epubPath),
      fullPath: epubPath,
      downloadUrl: `/api/kitaboo/download/${jobId}`,
      syncLevel: syncLevel || 'word'
    });
  } catch (error) {
    console.error('[KitabooRoute] Publish Error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/download/:jobId
 * Stream the FXL EPUB file for direct download (same path as publish output).
 */
router.get('/download/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const outputDir = path.join(getEpubOutputDir(), `fxl_${jobId}`);
    const epubFileName = `kitaboo_fxl_${jobId}.epub`;
    const epubPath = path.join(outputDir, epubFileName);
    try {
      await fs.access(epubPath);
    } catch {
      return errorResponse(res, 'EPUB not found. Export FXL EPUB 3 first.', 404);
    }
    res.setHeader('Content-Type', 'application/epub+zip');
    res.setHeader('Content-Disposition', `attachment; filename="${epubFileName}"`);
    res.sendFile(path.resolve(epubPath));
  } catch (error) {
    console.error('[KitabooRoute] Download Error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/debug-smil/:jobId
 * Extract and return SMIL file contents from the generated EPUB for drift debugging.
 * Query: ?page=1 (default 1) to pick which page's SMIL.
 */
router.get('/debug-smil/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const pageNum = parseInt(req.query.page || '1', 10);
    const outputDir = path.join(getEpubOutputDir(), `fxl_${jobId}`);
    const epubPath = path.join(outputDir, `kitaboo_fxl_${jobId}.epub`);
    try {
      await fs.access(epubPath);
    } catch {
      return errorResponse(res, 'EPUB not found. Publish FXL EPUB first.', 404);
    }
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await fs.readFile(epubPath));
    const smilNames = Object.keys(zip.files).filter(n => n.endsWith('.smil'));
    const targetName = smilNames.find(n => n.includes(`page${pageNum}.smil`));
    const name = targetName || smilNames.sort()[pageNum - 1];
    if (!name) {
      return successResponse(res, { smilFiles: smilNames, message: 'No SMIL files in EPUB' });
    }
    const entry = zip.files[name];
    const content = await entry.async('string');
    const audioRefs = [...content.matchAll(/clipBegin="([^"]+)"\s+clipEnd="([^"]+)"/g)];
    return successResponse(res, {
      fileName: name,
      content,
      clipCount: audioRefs.length,
      clips: audioRefs.slice(0, 20).map((m, i) => ({ index: i + 1, clipBegin: m[1], clipEnd: m[2] })),
      totalDuration: content.match(/dtb:totalElapsedTime"\s+content="([^"]+)"/)?.[1]
    });
  } catch (error) {
    console.error('[KitabooRoute] Debug SMIL error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/epub/:jobId/check
 * Validate generated FXL EPUB structure (mimetype, container, OPF, pages, SMIL, audio).
 */
router.get('/epub/:jobId/check', async (req, res) => {
  try {
    const { jobId } = req.params;
    const outputDir = path.join(getEpubOutputDir(), `fxl_${jobId}`);
    const epubPath = path.join(outputDir, `kitaboo_fxl_${jobId}.epub`);
    try {
      await fs.access(epubPath);
    } catch {
      return errorResponse(res, 'EPUB not found. Export FXL EPUB 3 first.', 404);
    }
    const result = await KitabooFxlService.checkGeneratedEpub(epubPath);
    return successResponse(res, { jobId, path: epubPath, ...result });
  } catch (error) {
    console.error('[KitabooRoute] EPUB check error:', error);
    return errorResponse(res, error.message, 500);
  }
});

// ---------------------------------------------------------------------------
// FXL Sync Studio (same UX as reflowable Sync Studio, for human narration)
// ---------------------------------------------------------------------------

/**
 * GET /api/kitaboo/sync-studio/:jobId
 * Load FXL Sync Studio data: pages with zones, audio URL, and alignment (if any).
 */
router.get('/sync-studio/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    let job = kitabooFxlJobStore.get(jobId);
    if (!job) {
      const fromDb = await KitabooZoneModel.getJobByJobId(jobId);
      if (fromDb) kitabooFxlJobStore.restore(jobId, fromDb.pdfId);
      job = kitabooFxlJobStore.get(jobId);
    }
    if (!job) return errorResponse(res, 'Job not found', 404);

    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    const humanAudioDir = path.join(intermediateDir, 'human_audio');
    const zonesByPage = await KitabooZoneModel.getZonesByJobId(jobId);
    const pageNumbers = Object.keys(zonesByPage).map(k => parseInt(k, 10)).filter(n => n > 0).sort((a, b) => a - b);

    const pages = pageNumbers.map(pageNum => {
      const zones = (zonesByPage[pageNum] || [])
        .filter(z => (z.type === 'text' || z.content) && (z.id != null && String(z.id).trim()))
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
      return { pageNumber: pageNum, zones };
    }).filter(p => p.zones.length > 0);

    let audioUrl = null;
    let audioDuration = 0;
    try {
      const files = await fs.readdir(humanAudioDir);
      const singleBookNames = ['narration.mp3', 'full.mp3', 'audio.mp3', 'book.mp3'];
      const found = singleBookNames.find(n => files.includes(n)) || (files.filter(f => /\.(mp3|wav|m4a)$/i.test(f)).length === 1 ? files.find(f => /\.(mp3|wav|m4a)$/i.test(f)) : null);
      if (found) {
        audioUrl = `/api/kitaboo/sync-studio/${jobId}/audio`;
        try {
          const audioPath = path.join(humanAudioDir, found);
          const out = execSync(`ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${audioPath}"`, { encoding: 'utf8', timeout: 5000 }).trim();
          audioDuration = parseFloat(out) || 0;
        } catch (_) {}
      }
    } catch (_) {}

    let alignment = [];
    try {
      const alignmentPath = path.join(intermediateDir, 'alignment.json');
      const raw = await fs.readFile(alignmentPath, 'utf8');
      const data = JSON.parse(raw);
      alignment = (data.segments || []).slice();
      // Show segments in audio order so list matches playback (first in list = first in audio)
      alignment.sort((a, b) => (Number(a.startTime) || 0) - (Number(b.startTime) || 0) || String(a.id || '').localeCompare(String(b.id || '')));
    } catch (_) {}

    return successResponse(res, { jobId, pages, audioUrl, audioDuration, alignment });
  } catch (error) {
    console.error('[KitabooRoute] Sync studio load error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * GET /api/kitaboo/sync-studio/:jobId/audio
 * Stream the single-book narration audio for FXL Sync Studio.
 */
router.get('/sync-studio/:jobId/audio', async (req, res) => {
  try {
    const { jobId } = req.params;
    const dir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`, 'human_audio');
    const singleBookNames = ['narration.mp3', 'full.mp3', 'audio.mp3', 'book.mp3'];
    let file = null;
    const files = await fs.readdir(dir).catch(() => []);
    for (const name of singleBookNames) {
      if (files.includes(name)) { file = name; break; }
    }
    if (!file && files.filter(f => /\.(mp3|wav|m4a)$/i.test(f)).length === 1) {
      file = files.find(f => /\.(mp3|wav|m4a)$/i.test(f));
    }
    if (!file) return errorResponse(res, 'No narration audio found. Upload narration.mp3 in Zoning Studio.', 404);
    const filePath = path.join(dir, file);
    await fs.access(filePath);
    const ext = path.extname(file).toLowerCase();
    const mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.wav' ? 'audio/wav' : 'audio/mpeg';
    res.setHeader('Content-Type', mime);
    res.sendFile(path.resolve(filePath));
  } catch (error) {
    if (error.code === 'ENOENT') return errorResponse(res, 'Audio not found', 404);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * POST /api/kitaboo/sync-studio/:jobId/align
 * Run global alignment (Whisper/Aeneas) and save alignment.json. Returns segments.
 */
router.post('/sync-studio/:jobId/align', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { skipPages, pageBoundaries } = req.body || {};
    const options = {};
    if (Array.isArray(skipPages) && skipPages.length > 0) options.skipPages = skipPages;
    if (Array.isArray(pageBoundaries) && pageBoundaries.length > 0) options.manualPageBoundaries = pageBoundaries;
    const result = await KitabooFxlService.runGlobalAlignmentForSyncStudio(jobId, options);
    return successResponse(res, result);
  } catch (error) {
    console.error('[KitabooRoute] Sync studio align error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * PUT /api/kitaboo/sync-studio/:jobId
 * Save alignment (segments with id, startTime, endTime). Writes alignment.json.
 */
router.put('/sync-studio/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { segments } = req.body || {};
    if (!Array.isArray(segments)) return errorResponse(res, 'Body must include segments array', 400);
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    await fs.mkdir(intermediateDir, { recursive: true });
    const normalized = segments.map(s => ({
      id: s.id,
      startTime: Number(s.startTime) || 0,
      endTime: Number(s.endTime) || 0
    }));
    await fs.writeFile(
      path.join(intermediateDir, 'alignment.json'),
      JSON.stringify({ segments: normalized }, null, 2),
      'utf8'
    );
    return successResponse(res, { segments: normalized });
  } catch (error) {
    console.error('[KitabooRoute] Sync studio save error:', error);
    return errorResponse(res, error.message, 500);
  }
});

/**
 * DELETE /api/kitaboo/job/:jobId
 * Delete an FXL conversion job and all associated data:
 * - Remove from in-memory store
 * - Delete zones from database
 * - Delete intermediate files (html_intermediate/kitaboo_${jobId})
 * - Delete output EPUB files (epub_output/fxl_${jobId})
 */
router.delete('/job/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    
    // Remove from in-memory store
    kitabooFxlJobStore.remove(jobId);
    
    // Delete zones from database
    try {
      await KitabooZoneModel.deleteZonesByJobId(jobId);
      console.log(`[KitabooRoute] Deleted zones for job ${jobId}`);
    } catch (dbError) {
      console.warn(`[KitabooRoute] Error deleting zones from DB:`, dbError.message);
    }
    
    // Delete intermediate files
    const intermediateDir = path.join(getHtmlIntermediateDir(), `kitaboo_${jobId}`);
    try {
      await fs.rm(intermediateDir, { recursive: true, force: true });
      console.log(`[KitabooRoute] Deleted intermediate directory: ${intermediateDir}`);
    } catch (fsError) {
      if (fsError.code !== 'ENOENT') {
        console.warn(`[KitabooRoute] Error deleting intermediate directory:`, fsError.message);
      }
    }
    
    // Delete output EPUB files
    const outputDir = path.join(getEpubOutputDir(), `fxl_${jobId}`);
    try {
      await fs.rm(outputDir, { recursive: true, force: true });
      console.log(`[KitabooRoute] Deleted output directory: ${outputDir}`);
    } catch (fsError) {
      if (fsError.code !== 'ENOENT') {
        console.warn(`[KitabooRoute] Error deleting output directory:`, fsError.message);
      }
    }
    
    return successResponse(res, { 
      jobId, 
      message: `FXL job ${jobId} and all associated data deleted successfully` 
    });
  } catch (error) {
    console.error('[KitabooRoute] Delete job error:', error);
    return errorResponse(res, error.message, 500);
  }
});

export default router;

