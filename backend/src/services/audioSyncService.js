import { AudioSyncModel } from '../models/AudioSync.js';
import { ConversionJobModel } from '../models/ConversionJob.js';
import { PdfDocumentModel } from '../models/PdfDocument.js';
import { AiConfigurationModel } from '../models/AiConfiguration.js';
import fs from 'fs/promises';
import path from 'path';
import { getTtsOutputDir } from '../config/fileStorage.js';
import { v4 as uuidv4 } from 'uuid';

export class AudioSyncService {
  static async getAudioSyncsByPdfId(pdfId) {
    return await AudioSyncModel.findByPdfId(pdfId);
  }

  static async getAudioSyncsByJobId(jobId) {
    const syncs = await AudioSyncModel.findByJobId(jobId);
    return syncs.map(sync => ({
      id: sync.id,
      pdfDocumentId: sync.pdf_document_id,
      conversionJobId: sync.conversion_job_id,
      pageNumber: sync.page_number,
      blockId: sync.block_id,
      startTime: sync.start_time,
      endTime: sync.end_time,
      audioFilePath: sync.audio_file_path,
      notes: sync.notes,
      customText: sync.custom_text,
      isCustomSegment: sync.is_custom_segment,
      audioUrl: `/api/audio-sync/${sync.id}/audio`
    }));
  }

  static async getAudioSyncs(pdfId, jobId) {
    return await AudioSyncModel.findByPdfAndJob(pdfId, jobId);
  }

  static async saveAudioSync(syncData) {
    // Validate required fields
    if (!syncData.pdfDocumentId || !syncData.conversionJobId || 
        syncData.startTime === undefined || syncData.endTime === undefined) {
      throw new Error('Missing required fields for audio sync: pdfDocumentId, conversionJobId, startTime, and endTime are required');
    }

    // pageNumber and audioFilePath are optional (can be null)
    // audioFilePath can be null initially and set later when audio is generated
    // pageNumber can be derived from blockId or defaulted if not provided

    return await AudioSyncModel.create(syncData);
  }

  static async updateAudioSync(id, syncData) {
    const existing = await AudioSyncModel.findById(id);
    if (!existing) {
      throw new Error('Audio sync not found with id: ' + id);
    }

    return await AudioSyncModel.update(id, syncData);
  }

  static async deleteAudioSync(id) {
    const existing = await AudioSyncModel.findById(id);
    if (!existing) {
      throw new Error('Audio sync not found with id: ' + id);
    }

    await AudioSyncModel.delete(id);
  }

  static async deleteAudioSyncsByJobId(jobId) {
    await AudioSyncModel.deleteByJobId(jobId);
  }

  static async getConversionJob(jobId) {
    const job = await ConversionJobModel.findById(jobId);
    if (!job) {
      throw new Error('Conversion job not found with id: ' + jobId);
    }
    return job;
  }

  static async getPdfDocument(pdfId) {
    const pdf = await PdfDocumentModel.findById(pdfId);
    if (!pdf) {
      throw new Error('PDF document not found with id: ' + pdfId);
    }
    return pdf;
  }

  // Extract text from PDF (simplified - in production would use pdf-parse)
  static async extractTextFromPdf(pdfId) {
    const pdf = await this.getPdfDocument(pdfId);
    
    // TODO: Implement actual PDF text extraction using pdf-parse or similar
    // For now, return placeholder text chunks
    const textChunks = [
      { id: 1, pageNumber: 1, text: 'This is a sample text chunk from page 1 of the PDF document.', startTime: 0, endTime: 5 },
      { id: 2, pageNumber: 1, text: 'Another paragraph from the same page that continues the content.', startTime: 5, endTime: 10 },
      { id: 3, pageNumber: 2, text: 'Text from page 2 of the document.', startTime: 10, endTime: 13 },
      { id: 4, pageNumber: 2, text: 'More content from page 2.', startTime: 13, endTime: 16 }
    ];

    return textChunks;
  }

  // Extract text from EPUB sections (for audio syncing)
  static async extractTextFromEpub(jobId) {
    const { EpubService } = await import('./epubService.js');
    const textContent = await EpubService.getEpubTextContent(jobId);
    
    // Convert EPUB text content to chunks format
    const textChunks = [];
    let chunkId = 1;
    
    textContent.forEach(section => {
      // Split section text into paragraphs
      const paragraphs = section.text.split('\n').filter(p => p.trim());
      paragraphs.forEach((paragraph, idx) => {
        textChunks.push({
          id: chunkId++,
          pageNumber: section.sectionId,
          sectionId: section.sectionId,
          sectionTitle: section.title,
          text: paragraph.trim(),
          xhtml: section.xhtml
        });
      });
    });
    
    return textChunks;
  }

  // Build voice config for TtsService from voice id or object
  static _voiceConfig(voice) {
    if (voice && typeof voice === 'object' && (voice.languageCode || voice.name || voice.ssmlGender)) {
      return {
        languageCode: voice.languageCode || 'en-US',
        name: voice.name,
        ssmlGender: voice.ssmlGender || 'NEUTRAL'
      };
    }
    const id = String(voice || 'standard');
    return { languageCode: 'en-US', ssmlGender: 'NEUTRAL' };
  }

  // Generate TTS audio for text chunks. Uses TtsService (Google Cloud) when available for speakingRate support; else gtts.
  static async generateAudioForText(text, voice = 'standard', pdfId, chunkId, options = {}) {
    await fs.mkdir(getTtsOutputDir(), { recursive: true }).catch(() => {});

    const audioFileName = `audio_${pdfId}_${chunkId}_${uuidv4()}.mp3`;
    const audioFilePath = path.join(getTtsOutputDir(), audioFileName);
    const estimatedDuration = this.estimateAudioDurationIntelligent(text);
    const speakingRate = options.speakingRate != null ? Number(options.speakingRate) : null;

    // Prefer Google Cloud TTS (TtsService) when available — supports speakingRate for faster voice
    const { TtsService } = await import('./TtsService.js');
    const client = TtsService.getClient();
    if (client && typeof client === 'object') {
      const voiceConfig = this._voiceConfig(voice);
      const result = await TtsService.synthesizePageAudio({
        text,
        audioOutPath: audioFilePath,
        voice: voiceConfig,
        speakingRate: speakingRate ?? 1.0,
        durationScaleFactor: undefined
      });
      if (result.audioFilePath && (result.timings?.length || result.audioFilePath)) {
        const duration = result.timings?.length
          ? result.timings[result.timings.length - 1].endTimeSec
          : TtsService.getMp3DurationSec(result.audioFilePath) ?? estimatedDuration;
        return {
          audioFilePath: result.audioFilePath,
          audioFileName,
          duration: Number(duration)
        };
      }
    }

    // Fallback: gtts (no speakingRate; use playback speed in UI for faster listening)
    const { AiConfigService } = await import('./aiConfigService.js');
    const aiConfig = await AiConfigService.getActiveConfiguration();
    if (!aiConfig || !aiConfig.apiKey) {
      throw new Error('No active AI configuration found. Please configure AI settings first.');
    }

    try {
      const gttsModule = await import('gtts');
      const Gtts = gttsModule.default || gttsModule.gtts;
      const gttsInstance = new Gtts(text, 'en');
      await new Promise((resolve, reject) => {
        gttsInstance.save(audioFilePath, (err) => {
          if (err) {
            console.warn(`[Audio] Google TTS failed for block ${chunkId}, using estimation: ${err.message}`);
            AudioSyncService.createSilentAudioFile(audioFilePath, estimatedDuration).then(() => resolve()).catch(() => resolve());
          } else {
            console.log(`[Audio] Generated TTS audio: ${audioFilePath} (${estimatedDuration}s)`);
            resolve();
          }
        });
      });
    } catch (ttsError) {
      console.warn(`[Audio] TTS library not available, using estimation: ${ttsError.message}`);
      await this.createSilentAudioFile(audioFilePath, estimatedDuration);
    }

    return {
      audioFilePath,
      audioFileName,
      duration: estimatedDuration
    };
  }

  // Intelligent audio duration estimation (like Java app - KITABOO-style)
  static estimateAudioDurationIntelligent(text) {
    if (!text || text.trim().length === 0) {
      return 0.5;
    }
    
    const trimmedText = text.trim();
    
    // Count words
    const wordCount = trimmedText.split(/\s+/).length;
    
    // Count sentences (periods, exclamation, question marks)
    const sentenceCount = trimmedText.split(/[.!?]+/).filter(s => s.trim().length > 0).length || 1;
    
    // Count punctuation (adds pauses)
    const punctuationCount = (trimmedText.match(/[.,!?;:]/g) || []).length;
    
    // Base reading speed: 200 words per minute = 3.33 words per second
    const wordsPerSecond = 3.33;
    
    // Calculate base duration
    const baseDuration = wordCount / wordsPerSecond;
    
    // Add pause time for punctuation (0.3s per punctuation mark)
    const pauseTime = punctuationCount * 0.3;
    
    // Add pause time for sentence breaks (0.5s per sentence break)
    const sentencePauseTime = (sentenceCount - 1) * 0.5;
    
    // Total estimated duration
    let estimatedDuration = baseDuration + pauseTime + sentencePauseTime;
    
    // Minimum duration
    if (estimatedDuration < 0.5) {
      estimatedDuration = 0.5;
    }
    
    return Math.ceil(estimatedDuration);
  }

  // Create a silent audio file with estimated duration
  static createSilentAudioFile(filePath, durationSeconds) {
    // Create a minimal valid MP3 file (silent)
    // This is a minimal MP3 frame header
    const mp3Header = Buffer.from([
      0xFF, 0xFB, 0x90, 0x00, // MP3 sync word and header
    ]);
    
    fs.writeFile(filePath, mp3Header).catch(err => {
      console.error(`[Audio] Error creating silent audio file:`, err);
    });
  }

  /**
   * Generate one continuous TTS stream for all chunks (same as FXL: natural flow, one voice).
   * Maps word-level timings back to each block. Used when Google Cloud TTS is available.
   */
  static async _generateNaturalCompleteAudio(textChunks, voice, pdfId, jobId, combinedAudioFilePath, options = {}) {
    const { TtsService } = await import('./TtsService.js');
    const fullText = textChunks.map(c => (c.text || '').trim()).filter(Boolean).join(' ');
    if (!fullText) return null;

    const voiceConfig = this._voiceConfig(voice);
    const durationScaleFactor = parseFloat(process.env.TTS_DURATION_SCALE_FACTOR || process.env.SMIL_AUDIO_DURATION_FACTOR || '0.92', 10);
    const speakingRate = options.speakingRate != null ? Number(options.speakingRate) : 1.0;

    const ttsResult = await TtsService.synthesizePageAudio({
      text: fullText,
      audioOutPath: combinedAudioFilePath,
      voice: voiceConfig,
      durationScaleFactor: Number.isFinite(durationScaleFactor) ? durationScaleFactor : 0.92,
      speakingRate
    });

    if (!ttsResult.audioFilePath || !ttsResult.timings?.length) return null;

    const timings = ttsResult.timings;
    let wordIndex = 0;
    const audioSegments = [];

    for (const chunk of textChunks) {
      const blockText = (chunk.text || '').trim();
      if (!blockText) continue;

      const blockWords = blockText.match(/\S+/g) || [];
      const wordCount = blockWords.length;
      if (wordCount === 0) continue;

      const startWordIdx = wordIndex;
      const endWordIdx = Math.min(wordIndex + wordCount - 1, timings.length - 1);
      if (startWordIdx >= timings.length) break;

      const firstWordTiming = timings[startWordIdx];
      const lastWordTiming = timings[endWordIdx];
      const startTime = firstWordTiming.startTimeSec ?? 0;
      const endTime = (lastWordTiming.endTimeSec ?? lastWordTiming.startTimeSec ?? 0) + 0.05;

      const audioSync = await AudioSyncModel.create({
        pdfDocumentId: pdfId,
        conversionJobId: jobId,
        pageNumber: chunk.pageNumber ?? 1,
        blockId: chunk.id,
        startTime: Number(startTime.toFixed(3)),
        endTime: Number(endTime.toFixed(3)),
        audioFilePath: combinedAudioFilePath,
        notes: `Natural TTS (single stream), voice: ${typeof voice === 'object' ? voice?.name || 'default' : voice}`,
        customText: chunk.text,
        isCustomSegment: false
      });

      audioSegments.push({
        id: audioSync.id,
        pdfDocumentId: audioSync.pdf_document_id,
        conversionJobId: audioSync.conversion_job_id,
        pageNumber: audioSync.page_number,
        blockId: audioSync.block_id,
        startTime: audioSync.start_time,
        endTime: audioSync.end_time,
        audioFilePath: audioSync.audio_file_path,
        notes: audioSync.notes,
        customText: audioSync.custom_text,
        isCustomSegment: audioSync.is_custom_segment,
        text: chunk.text,
        audioUrl: `/api/audio-sync/${audioSync.id}/audio`
      });

      wordIndex = endWordIdx + 1;
    }

    return audioSegments;
  }

  /**
   * One continuous gtts generation for full text, then assign block times by word proportion.
   * Avoids "word ... word ... word" staccato when using free gtts (no per-word clips).
   */
  static async _generateNaturalCompleteAudioWithGtts(textChunks, voice, pdfId, jobId, combinedAudioFilePath) {
    const fullText = textChunks.map(c => (c.text || '').trim()).filter(Boolean).join(' ');
    if (!fullText) return null;

    const { AiConfigService } = await import('./aiConfigService.js');
    const aiConfig = await AiConfigService.getActiveConfiguration();
    if (!aiConfig || !aiConfig.apiKey) return null;

    let gtts;
    try {
      const gttsModule = await import('gtts');
      gtts = gttsModule.default || gttsModule.gtts;
    } catch (e) {
      console.warn('[Audio] gtts not available for natural fallback:', e?.message);
      return null;
    }

    await fs.mkdir(path.dirname(combinedAudioFilePath), { recursive: true }).catch(() => {});

    return new Promise((resolve, reject) => {
      const gttsInstance = new gtts(fullText, 'en');
      gttsInstance.save(combinedAudioFilePath, async (err) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          const { TtsService } = await import('./TtsService.js');
          let durationSec = TtsService.getMp3DurationSec(combinedAudioFilePath);
          if (durationSec == null || durationSec <= 0) {
            const wordCount = fullText.split(/\s+/).filter(Boolean).length;
            durationSec = Math.max(1, (wordCount / 150) * 60);
          }

          const totalWords = fullText.split(/\s+/).filter(Boolean).length;
          let currentTime = 0;
          const audioSegments = [];

          for (const chunk of textChunks) {
            const blockText = (chunk.text || '').trim();
            if (!blockText) continue;
            const blockWords = blockText.match(/\S+/g) || [];
            const wordCount = blockWords.length;
            if (wordCount === 0) continue;

            const chunkDuration = totalWords > 0 ? (durationSec * wordCount) / totalWords : durationSec / textChunks.length;
            const startTime = Number(currentTime.toFixed(3));
            const endTime = Number((currentTime + chunkDuration).toFixed(3));
            currentTime += chunkDuration;

            const audioSync = await AudioSyncModel.create({
              pdfDocumentId: pdfId,
              conversionJobId: jobId,
              pageNumber: chunk.pageNumber ?? 1,
              blockId: chunk.id,
              startTime,
              endTime,
              audioFilePath: combinedAudioFilePath,
              notes: 'Natural TTS (gtts single stream)',
              customText: chunk.text,
              isCustomSegment: false
            });

            audioSegments.push({
              id: audioSync.id,
              pdfDocumentId: audioSync.pdf_document_id,
              conversionJobId: audioSync.conversion_job_id,
              pageNumber: audioSync.page_number,
              blockId: audioSync.block_id,
              startTime: audioSync.start_time,
              endTime: audioSync.end_time,
              audioFilePath: audioSync.audio_file_path,
              notes: audioSync.notes,
              customText: audioSync.custom_text,
              isCustomSegment: audioSync.is_custom_segment,
              text: chunk.text,
              audioUrl: `/api/audio-sync/${audioSync.id}/audio`
            });
          }
          console.log(`[Audio] Natural gtts: one continuous stream, ${audioSegments.length} blocks`);
          resolve(audioSegments);
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  // Generate complete audio for all text chunks
  static async generateCompleteAudio(textChunks, voice, pdfId, jobId, options = {}) {
    const { getTtsOutputDir } = await import('../config/fileStorage.js');
    const combinedAudioFileName = `combined_audio_${jobId}.mp3`;
    const combinedAudioFilePath = path.join(getTtsOutputDir(), combinedAudioFileName);
    await fs.mkdir(path.dirname(combinedAudioFilePath), { recursive: true }).catch(() => {});

    // 1) Prefer one continuous TTS call (natural flow, same as FXL) when Google Cloud TTS is available
    const { TtsService } = await import('./TtsService.js');
    const client = TtsService.getClient();
    if (client && typeof client === 'object' && textChunks.length > 0) {
      const naturalSegments = await this._generateNaturalCompleteAudio(
        textChunks, voice, pdfId, jobId, combinedAudioFilePath, options
      );
      if (naturalSegments && naturalSegments.length > 0) {
        console.log(`[Audio] Natural TTS: one continuous stream, ${naturalSegments.length} blocks (same as FXL)`);
        return naturalSegments;
      }
    }

    // 2) One continuous gtts for full text (no per-word clips → natural flow)
    try {
      const gttsSegments = await this._generateNaturalCompleteAudioWithGtts(
        textChunks, voice, pdfId, jobId, combinedAudioFilePath
      );
      if (gttsSegments && gttsSegments.length > 0) return gttsSegments;
    } catch (e) {
      console.warn('[Audio] Natural gtts path failed, using per-chunk fallback:', e?.message);
    }

    // 3) Fallback: per-chunk generation then concatenate (only if natural paths unavailable)
    const audioSegments = [];
    let currentTime = 0;
    const individualAudioFiles = [];
    const ttsOptions = { speakingRate: options.speakingRate };

    for (const chunk of textChunks) {
      try {
        const audio = await this.generateAudioForText(chunk.text, voice, pdfId, chunk.id, ttsOptions);
        individualAudioFiles.push(audio.audioFilePath);

        const audioSync = await AudioSyncModel.create({
          pdfDocumentId: pdfId,
          conversionJobId: jobId,
          pageNumber: chunk.pageNumber,
          blockId: chunk.id,
          startTime: currentTime,
          endTime: currentTime + audio.duration,
          audioFilePath: combinedAudioFilePath,
          notes: `Generated with voice: ${voice}`,
          customText: chunk.text,
          isCustomSegment: false
        });

        audioSegments.push({
          id: audioSync.id,
          pdfDocumentId: audioSync.pdf_document_id,
          conversionJobId: audioSync.conversion_job_id,
          pageNumber: audioSync.page_number,
          blockId: audioSync.block_id,
          startTime: audioSync.start_time,
          endTime: audioSync.end_time,
          audioFilePath: audioSync.audio_file_path,
          notes: audioSync.notes,
          customText: audioSync.custom_text,
          isCustomSegment: audioSync.is_custom_segment,
          text: chunk.text,
          audioUrl: `/api/audio-sync/${audioSync.id}/audio`
        });

        currentTime += audio.duration;
      } catch (error) {
        console.error(`Error generating audio for chunk ${chunk.id}:`, error);
      }
    }

    // Concatenate all individual audio files into one combined file
    if (individualAudioFiles.length > 0) {
      try {
        const fluentFfmpeg = await import('fluent-ffmpeg');
        const ffmpeg = fluentFfmpeg.default;
        const ffmpegStatic = await import('ffmpeg-static');
        if (ffmpegStatic.default) ffmpeg.setFfmpegPath(ffmpegStatic.default);

        const concatListPath = path.join(path.dirname(combinedAudioFilePath), `concat_list_${jobId}.txt`);
        const concatListContent = individualAudioFiles
          .map(filePath => `file '${filePath.replace(/'/g, "'\\''")}'`)
          .join('\n');
        await fs.writeFile(concatListPath, concatListContent, 'utf8');

        await new Promise((resolve, reject) => {
          ffmpeg(concatListPath)
            .inputOptions(['-f', 'concat', '-safe', '0'])
            .outputOptions(['-c', 'copy'])
            .output(combinedAudioFilePath)
            .on('end', async () => {
              await fs.unlink(concatListPath).catch(() => {});
              resolve();
            })
            .on('error', async (err) => {
              console.error(`[Audio] FFmpeg concatenation error:`, err);
              if (individualAudioFiles.length > 0) {
                try {
                  await fs.copyFile(individualAudioFiles[0], combinedAudioFilePath);
                  await fs.unlink(concatListPath).catch(() => {});
                } catch (e) { await fs.unlink(concatListPath).catch(() => {}); }
                resolve();
              } else reject(err);
            })
            .run();
        });
      } catch (error) {
        console.error(`[Audio] Error creating combined audio file:`, error);
        if (individualAudioFiles.length > 0) {
          try { await fs.copyFile(individualAudioFiles[0], combinedAudioFilePath); } catch (_) {}
        }
      }
    }

    return audioSegments;
  }

  // Get available voices
  static getAvailableVoices() {
    return [
      { id: 'standard', name: 'Standard Voice', type: 'adult' },
      { id: 'child', name: 'Child Voice', type: 'child' },
      { id: 'female', name: 'Female Voice', type: 'adult' },
      { id: 'male', name: 'Male Voice', type: 'adult' },
      { id: 'neural', name: 'Neural Voice', type: 'adult' }
    ];
  }
}

