import pool from '../config/database.js';

/** Build zone row for response (shared by getZonesByPdfId and getZonesByJobId). */
function rowToZone(row) {
  const zone = {
    id: row.zone_id,
    type: row.type,
    x: row.x,
    y: row.y,
    w: row.width,
    h: row.height,
    readingOrder: row.reading_order,
    content: row.content,
    enrichmentType: row.enrichment_type,
    enrichmentValue: row.enrichment_value
  };
  const meta = KitabooZoneModel._inferLineFragmentMeta(row.zone_id);
  if (meta) {
    zone.isLineFragment = true;
    zone.baseZoneId = meta.baseZoneId;
    zone.lineIndex = meta.lineIndex;
  }
  return zone;
}

export class KitabooZoneModel {
  /** Save zones for a job (job-scoped). Use this for studio when URL is by jobId. */
  static async saveZonesForJob(jobId, pdfId, pageNumber, zones) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        'DELETE FROM kitaboo_zones WHERE job_id = ? AND page_number = ?',
        [String(jobId), pageNumber]
      );
      if (zones.length > 0) {
        const values = zones.map((z, index) => [
          String(jobId),
          pdfId,
          pageNumber,
          z.id,
          z.type,
          z.x,
          z.y,
          z.w,
          z.h,
          z.readingOrder || index + 1,
          z.content || null,
          z.enrichmentType || null,
          z.enrichmentValue || null
        ]);
        await connection.query(
          `INSERT INTO kitaboo_zones 
          (job_id, pdf_document_id, page_number, zone_id, type, x, y, width, height, reading_order, content, enrichment_type, enrichment_value) 
          VALUES ?`,
          [values]
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async saveZones(pdfId, pageNumber, zones) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        'DELETE FROM kitaboo_zones WHERE pdf_document_id = ? AND page_number = ? AND (job_id IS NULL OR job_id = "")',
        [pdfId, pageNumber]
      );
      if (zones.length > 0) {
        const values = zones.map((z, index) => [
          pdfId,
          pageNumber,
          z.id,
          z.type,
          z.x,
          z.y,
          z.w,
          z.h,
          z.readingOrder || index + 1,
          z.content || null,
          z.enrichmentType || null,
          z.enrichmentValue || null
        ]);
        await connection.query(
          `INSERT INTO kitaboo_zones 
          (pdf_document_id, page_number, zone_id, type, x, y, width, height, reading_order, content, enrichment_type, enrichment_value) 
          VALUES ?`,
          [values]
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Infer line-fragment metadata from zone id (for multi-line shrink-wrapped highlighting).
   * Persisted zones don't store isLineFragment/baseZoneId/lineIndex; we derive from id pattern.
   */
  static _inferLineFragmentMeta(zoneId) {
    if (!zoneId || typeof zoneId !== 'string') return null;
    // Sentence-level: p1_z1_s0_frag0 -> baseZoneId p1_z1_s0, lineIndex 0
    const sentFrag = zoneId.match(/^(.+_s\d+)_frag(\d+)$/);
    if (sentFrag) {
      return { isLineFragment: true, baseZoneId: sentFrag[1], lineIndex: parseInt(sentFrag[2], 10) };
    }
    // Word-level: p1_z1_frag0 -> baseZoneId p1_z1, lineIndex 0
    const wordFrag = zoneId.match(/^(.+)_frag(\d+)$/);
    if (wordFrag) {
      return { isLineFragment: true, baseZoneId: wordFrag[1], lineIndex: parseInt(wordFrag[2], 10) };
    }
    return null;
  }

  static async getZonesByJobId(jobId) {
    const [rows] = await pool.execute(
      'SELECT * FROM kitaboo_zones WHERE job_id = ? ORDER BY page_number, reading_order',
      [String(jobId)]
    );
    const grouped = {};
    rows.forEach(row => {
      if (!grouped[row.page_number]) grouped[row.page_number] = [];
      grouped[row.page_number].push(rowToZone(row));
    });
    return grouped;
  }

  static async getZonesByPdfId(pdfId) {
    const [rows] = await pool.execute(
      'SELECT * FROM kitaboo_zones WHERE pdf_document_id = ? AND (job_id IS NULL OR job_id = "") ORDER BY page_number, reading_order',
      [pdfId]
    );
    const grouped = {};
    rows.forEach(row => {
      if (!grouped[row.page_number]) grouped[row.page_number] = [];
      grouped[row.page_number].push(rowToZone(row));
    });
    return grouped;
  }

  /** List distinct FXL jobs that have zones in DB (for recovering jobs after server restart). */
  static async getDistinctJobs() {
    const [rows] = await pool.execute(
      `SELECT DISTINCT job_id, pdf_document_id 
       FROM kitaboo_zones 
       WHERE job_id IS NOT NULL AND job_id != '' 
       ORDER BY job_id`
    );
    return rows.map(r => ({ jobId: String(r.job_id), pdfId: r.pdf_document_id }));
  }

  /** Get one FXL job by jobId from DB (for recovering when opening studio). Returns { jobId, pdfId } or null. */
  static async getJobByJobId(jobId) {
    const [rows] = await pool.execute(
      'SELECT job_id, pdf_document_id FROM kitaboo_zones WHERE job_id = ? LIMIT 1',
      [String(jobId)]
    );
    if (rows.length === 0) return null;
    return { jobId: String(rows[0].job_id), pdfId: rows[0].pdf_document_id };
  }

  /** Delete all zones for a specific job ID */
  static async deleteZonesByJobId(jobId) {
    await pool.execute(
      'DELETE FROM kitaboo_zones WHERE job_id = ?',
      [String(jobId)]
    );
  }
}

