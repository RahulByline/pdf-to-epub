/**
 * FXL Sync Studio — same UX as reflowable Sync Studio, for FXL + human narration.
 * Loads pages/zones, single-book audio, and alignment; waveform + regions; edit timings; Run alignment; Save.
 */
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import WaveSurfer from 'wavesurfer.js';
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.esm.js';
import TimelinePlugin from 'wavesurfer.js/dist/plugins/timeline.esm.js';
import { HiOutlineSave, HiOutlinePlay, HiOutlineCalculator, HiOutlineChevronLeft, HiOutlineDocument, HiOutlineCheck, HiOutlineTrash, HiOutlineCursorClick, HiOutlineZoomIn, HiOutlineZoomOut, HiOutlineStop } from 'react-icons/hi';
import api, { API_BASE_URL } from '../services/api';
import './FxlSyncStudio.css';

const backendOrigin = API_BASE_URL.replace(/\/api\/?$/, '');

export default function FxlSyncStudio() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const waveformRef = useRef(null);
  const wavesurferRef = useRef(null);
  const regionsPluginRef = useRef(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [pages, setPages] = useState([]);
  const [currentPageIndex, setCurrentPageIndex] = useState(0);
  const [audioUrl, setAudioUrl] = useState(null);
  const [audioDuration, setAudioDuration] = useState(0);
  const [segments, setSegments] = useState([]);
  const [isReady, setIsReady] = useState(false);
  const [aligning, setAligning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [selectedZoneId, setSelectedZoneId] = useState(null);
  const [zoom, setZoom] = useState(50);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showManualConfig, setShowManualConfig] = useState(false);
  const [manualConfig, setManualConfig] = useState({ skipPages: [], pageBoundaries: {} });

  const tapSyncStartRef = useRef(null);
  const segmentsRef = useRef(segments);
  const selectedZoneIdRef = useRef(selectedZoneId);
  segmentsRef.current = segments;
  selectedZoneIdRef.current = selectedZoneId;

  const currentPage = pages[currentPageIndex] || null;
  const currentPageZones = currentPage?.zones || [];
  const alignmentMap = useMemo(() => {
    const m = {};
    segments.forEach(s => { m[s.id] = s; });
    return m;
  }, [segments]);

  const loadSyncStudioData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.get(`/kitaboo/sync-studio/${jobId}`);
      const data = res.data?.data ?? res.data;
      setPages(data.pages || []);
      if (data.pages?.length) setCurrentPageIndex(0);
      if (data.audioUrl) {
        const url = data.audioUrl.startsWith('http') ? data.audioUrl : `${backendOrigin}${data.audioUrl}`;
        setAudioUrl(url);
      } else {
        setAudioUrl(null);
      }
      setAudioDuration(Number(data.audioDuration) || 0);
      setSegments(data.alignment || []);
    } catch (e) {
      setError(e.response?.data?.message || e.message || 'Failed to load Sync Studio data');
      setPages([]);
      setSegments([]);
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => { loadSyncStudioData(); }, [loadSyncStudioData]);

  useEffect(() => {
    if (!audioUrl || !waveformRef.current) return;
    const regionsPlugin = RegionsPlugin.create();
    regionsPluginRef.current = regionsPlugin;
    const timelinePlugin = TimelinePlugin.create({ height: 24, insertPosition: 'beforebegin' });
    const ws = WaveSurfer.create({
      container: waveformRef.current,
      waveColor: '#4a7b54',
      progressColor: '#ffd43b',
      cursorColor: '#ffd43b',
      height: 120,
      plugins: [regionsPlugin, timelinePlugin],
      url: audioUrl
    });
    wavesurferRef.current = ws;
    ws.on('ready', () => setIsReady(true));
    ws.on('error', e => setError(e.message || 'Audio load failed'));
    ws.on('play', () => setIsPlaying(true));
    ws.on('pause', () => setIsPlaying(false));
    ws.on('finish', () => setIsPlaying(false));
    return () => {
      ws.destroy();
      wavesurferRef.current = null;
      regionsPluginRef.current = null;
    };
  }, [audioUrl]);

  useEffect(() => {
    if (wavesurferRef.current && isReady && typeof wavesurferRef.current.zoom === 'function') {
      try {
        wavesurferRef.current.zoom(zoom);
      } catch (_) {}
    }
  }, [zoom, isReady]);

  useEffect(() => {
    const ws = wavesurferRef.current;
    const regionsPlugin = regionsPluginRef.current;
    if (!ws || !regionsPlugin || !isReady) return;
    regionsPlugin.clearRegions();
    if (!segments.length) return;
    segments.forEach(seg => {
      const start = Number(seg.startTime) || 0;
      const end = Number(seg.endTime) || start + 0.2;
      regionsPlugin.addRegion({
        id: seg.id,
        start,
        end,
        color: 'rgba(74, 123, 84, 0.4)',
        drag: true,
        resize: true
      });
    });
    regionsPlugin.on('region-updated', (region) => {
      setSegments(prev => {
        const next = prev.map(s => s.id === region.id ? { ...s, startTime: region.start, endTime: region.end } : s);
        return next;
      });
    });
  }, [isReady, segments]);

  const handleRunAlignment = async (useManual = false, config = null) => {
    setAligning(true);
    setError('');
    try {
      const body = {};
      if (useManual && config) {
        body.skipPages = config.skipPages || [];
        body.pageBoundaries = (config.pageBoundaries || [])
          .filter(b => b.page != null && !config.skipPages.includes(b.page) && Number(b.start) >= 0)
          .map(b => ({ page: Number(b.page), start: Number(b.start), end: Number(b.end) || audioDuration }));
      }
      const res = await api.post(`/kitaboo/sync-studio/${jobId}/align`, body, { timeout: 600000 });
      const data = res.data?.data ?? res.data;
      setSegments(data.segments || []);
      setSuccess('Alignment complete. Adjust regions if needed, then Save.');
      setShowManualConfig(false);
    } catch (e) {
      setError(e.response?.data?.message || e.message || 'Alignment failed');
    } finally {
      setAligning(false);
    }
  };

  const openManualConfig = () => {
    const pageBoundaries = {};
    pages.forEach((p, i) => {
      const pageNum = p.pageNumber;
      const pageSegs = segments.filter(s => {
        const m = String(s.id || '').match(/^p(\d+)_/);
        return m && parseInt(m[1], 10) === pageNum;
      });
      let start = pageSegs.length ? Math.min(...pageSegs.map(s => Number(s.startTime) || 0)) : null;
      let end = pageSegs.length ? Math.max(...pageSegs.map(s => Number(s.endTime) || 0)) : null;
      if (start == null) start = i === 0 ? 0 : '';
      if (end == null) end = (i === pages.length - 1 && audioDuration > 0) ? audioDuration : '';
      pageBoundaries[pageNum] = { start, end };
    });
    setManualConfig({ skipPages: [], pageBoundaries });
    setShowManualConfig(true);
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      await api.put(`/kitaboo/sync-studio/${jobId}`, { segments });
      setSaveSuccess(true);
      setSuccess('Alignment saved. Re-export FXL EPUB in Zoning Studio to apply.');
    } catch (e) {
      setError(e.response?.data?.message || e.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleClearAll = async () => {
    if (!window.confirm('Clear all alignment data? You can run alignment again anytime.')) return;
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      await api.put(`/kitaboo/sync-studio/${jobId}`, { segments: [] });
      setSegments([]);
      setSuccess('All alignment data cleared.');
    } catch (e) {
      setError(e.response?.data?.message || e.message || 'Clear failed');
    } finally {
      setSaving(false);
    }
  };

  const getCurrentTime = () => wavesurferRef.current?.getCurrentTime() ?? 0;

  const setStartAtPlayhead = () => {
    if (!selectedZoneId || !audioUrl) return;
    const t = getCurrentTime();
    const existing = segments.find(s => s.id === selectedZoneId);
    const MIN_DUR = 0.2;
    if (existing) {
      setSegments(prev => prev.map(s =>
        s.id === selectedZoneId
          ? { ...s, startTime: t, endTime: Math.max(Number(s.endTime) || t + MIN_DUR, t + MIN_DUR) }
          : s
      ));
    } else {
      setSegments(prev => [...prev, { id: selectedZoneId, startTime: t, endTime: t + 2 }]);
    }
    setSuccess(`Start set to ${t.toFixed(2)}s for ${selectedZoneId}`);
    tapSyncStartRef.current = null;
  };

  const setEndAtPlayhead = () => {
    if (!selectedZoneId || !audioUrl) return;
    const t = getCurrentTime();
    const existing = segments.find(s => s.id === selectedZoneId);
    const MIN_DUR = 0.2;
    if (existing) {
      setSegments(prev => prev.map(s =>
        s.id === selectedZoneId
          ? { ...s, endTime: t, startTime: Math.min(Number(s.startTime) ?? 0, Math.max(0, t - MIN_DUR)) }
          : s
      ));
    } else {
      setSegments(prev => [...prev, { id: selectedZoneId, startTime: Math.max(0, t - 2), endTime: t }]);
    }
    setSuccess(`End set to ${t.toFixed(2)}s for ${selectedZoneId}`);
    tapSyncStartRef.current = null;
  };

  const handleManualTap = useCallback(() => {
    const zoneId = selectedZoneIdRef.current;
    const segs = segmentsRef.current;
    if (!zoneId || !audioUrl) return;
    const t = wavesurferRef.current?.getCurrentTime() ?? 0;
    if (tapSyncStartRef.current === null) {
      tapSyncStartRef.current = t;
      setSuccess(`Start marked at ${t.toFixed(2)}s. Press Space again to set end.`);
      return;
    }
    const startTime = tapSyncStartRef.current;
    const endTime = t;
    tapSyncStartRef.current = null;
    if (endTime <= startTime) {
      setError('End must be after start. Try again.');
      return;
    }
    if (endTime - startTime < 0.2) {
      setError('Duration too short (min 0.2s). Try again.');
      return;
    }
    const existing = segs.find(s => s.id === zoneId);
    if (existing) {
      setSegments(prev => prev.map(s =>
        s.id === zoneId ? { ...s, startTime, endTime } : s
      ));
    } else {
      setSegments(prev => [...prev, { id: zoneId, startTime, endTime }]);
    }
    setSuccess(`Manual sync: ${zoneId} ${startTime.toFixed(2)}s – ${endTime.toFixed(2)}s`);
  }, [audioUrl]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      const target = e.target;
      if (target?.closest?.('input') || target?.closest?.('textarea')) return;
      e.preventDefault();
      handleManualTap();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleManualTap]);

  const playSegment = (seg) => {
    const ws = wavesurferRef.current;
    if (!ws) return;
    ws.setTime(seg.startTime);
    ws.play();
    ws.once('pause', () => {});
    setTimeout(() => {
      if (wavesurferRef.current) wavesurferRef.current.setTime(seg.endTime);
      wavesurferRef.current?.pause();
    }, (seg.endTime - seg.startTime) * 1000 + 50);
  };

  const displaySegments = currentPage
    ? segments.filter(s => {
        const p = String(s.id).match(/^p(\d+)_/);
        const pageNum = p ? parseInt(p[1], 10) : 1;
        return pageNum === currentPage.pageNumber;
      })
    : segments;

  if (loading && pages.length === 0) {
    return (
      <div className="fxl-sync-studio-loading">
        <div className="spinner" />
        <p>Loading FXL Sync Studio...</p>
      </div>
    );
  }

  return (
    <div className="fxl-sync-studio">
      <header className="studio-header">
        <div className="header-left">
          <button type="button" onClick={() => navigate(`/kitaboo-studio/${jobId}`)} className="btn-back">
            <HiOutlineChevronLeft size={18} /> Back to Zoning Studio
          </button>
          <h1>FXL Sync Studio</h1>
          <span className="job-badge">Job #{jobId}</span>
        </div>
        <div className="header-right">
          {!audioUrl && (
            <span className="no-audio-hint">Upload narration.mp3 in Zoning Studio (one file for all pages).</span>
          )}
          <button
            type="button"
            onClick={() => handleRunAlignment(false)}
            disabled={!audioUrl || aligning}
            className="btn-align"
            title="Run automatic alignment"
          >
            <HiOutlineCalculator size={18} /> {aligning ? 'Aligning...' : 'Run alignment (auto)'}
          </button>
          <button
            type="button"
            onClick={openManualConfig}
            disabled={!audioUrl || !pages.length}
            className="btn-align btn-manual-config"
            title="Configure page boundaries and run alignment"
          >
            Configure page boundaries
          </button>
          <button type="button" onClick={handleSave} disabled={saving || !segments.length} className="btn-save">
            <HiOutlineSave size={18} /> {saving ? 'Saving...' : 'Save alignment'}
          </button>
          <button type="button" onClick={handleClearAll} disabled={saving || !segments.length} className="btn-clear" title="Clear all alignment data">
            <HiOutlineTrash size={18} /> Clear all data
          </button>
          <div className="manual-sync-group">
            <span className="manual-sync-label"><HiOutlineCursorClick size={18} /> Manual sync</span>
            <button type="button" onClick={setStartAtPlayhead} disabled={!audioUrl || !selectedZoneId} className="btn-manual" title="Set selected zone start to current playhead">
              Set start
            </button>
            <button type="button" onClick={setEndAtPlayhead} disabled={!audioUrl || !selectedZoneId} className="btn-manual" title="Set selected zone end to current playhead">
              Set end
            </button>
            <span className="manual-sync-hint">or Space ×2</span>
          </div>
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}
      {success && <div className="success-banner"><HiOutlineCheck size={18} /> {success}</div>}

      <div className="studio-layout">
        <aside className="viewer-panel left-panel">
          <div className="panel-header">
            <h3><HiOutlineDocument size={18} /> Pages</h3>
          </div>
          <div className="page-list">
            {pages.map((p, i) => (
              <button
                key={p.pageNumber}
                type="button"
                className={`page-item ${i === currentPageIndex ? 'active' : ''}`}
                onClick={() => setCurrentPageIndex(i)}
              >
                Page {p.pageNumber} ({p.zones?.length || 0} zones)
              </button>
            ))}
          </div>
          {currentPage && (
            <>
              <div className="panel-header zones-header">Zones (Page {currentPage.pageNumber}) — click to select for manual sync</div>
              <ul className="zone-list">
                {currentPageZones.map(z => {
                  const seg = (segments || []).find(s => s.id === z.id);
                  return (
                    <li
                      key={z.id}
                      className={`zone-item ${selectedZoneId === z.id ? 'selected' : ''}`}
                      onClick={() => {
                        const selecting = selectedZoneId !== z.id;
                        setSelectedZoneId(prev => prev === z.id ? null : z.id);
                        if (selecting && seg && wavesurferRef.current && audioUrl) playSegment(seg);
                      }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          const selecting = selectedZoneId !== z.id;
                          setSelectedZoneId(prev => prev === z.id ? null : z.id);
                          if (selecting && seg && wavesurferRef.current && audioUrl) playSegment(seg);
                        }
                      }}
                    >
                      <span className="zone-id">{z.id}</span>
                      <span className="zone-text">{String(z.content || '').trim().slice(0, 40)}{(z.content || '').length > 40 ? '…' : ''}</span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </aside>

        <main className="waveform-panel">
          <div className="waveform-panel-header">
            <span className="panel-header">Timeline</span>
            <div className="waveform-toolbar">
              <div className="playback-controls">
                <button type="button" onClick={() => wavesurferRef.current?.play()} disabled={!audioUrl || !isReady || isPlaying} className="btn-playback" title="Play">
                  <HiOutlinePlay size={20} />
                </button>
                <button type="button" onClick={() => wavesurferRef.current?.pause()} disabled={!audioUrl || !isReady || !isPlaying} className="btn-playback" title="Stop">
                  <HiOutlineStop size={20} />
                </button>
              </div>
              <div className="zoom-controls">
                <button type="button" onClick={() => setZoom(z => Math.max(10, z - 20))} disabled={!audioUrl || zoom <= 10} className="btn-zoom" title="Zoom out">
                  <HiOutlineZoomOut size={18} />
                </button>
                <span className="zoom-label">{zoom}×</span>
                <button type="button" onClick={() => setZoom(z => Math.min(200, z + 20))} disabled={!audioUrl || zoom >= 200} className="btn-zoom" title="Zoom in">
                  <HiOutlineZoomIn size={18} />
                </button>
              </div>
            </div>
          </div>
          {audioUrl ? (
            <div ref={waveformRef} className="waveform-container" />
          ) : (
            <div className="no-audio">Upload narration.mp3 in Zoning Studio to see waveform.</div>
          )}
        </main>

        <aside className="right-panel">
          <div className="panel-header">Segments {currentPage ? `(Page ${currentPage.pageNumber})` : ''}</div>
          <div className="segment-list">
            {displaySegments.length === 0 ? (
              <p className="no-segments">No segments. Run alignment first.</p>
            ) : (
              displaySegments.map(seg => (
                <div key={seg.id} className="segment-row">
                  <span className="segment-id" title={seg.id}>{seg.id}</span>
                  <span className="segment-time">
                    {Number(seg.startTime).toFixed(2)}s – {Number(seg.endTime).toFixed(2)}s
                  </span>
                  <button type="button" className="btn-play-segment" onClick={() => playSegment(seg)} title="Play">
                    <HiOutlinePlay size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>

      {showManualConfig && (
        <div className="manual-config-overlay" onClick={() => setShowManualConfig(false)}>
          <div className="manual-config-modal" onClick={e => e.stopPropagation()}>
            <h3>Manual Page Boundaries</h3>
            <p className="manual-config-hint">
              Specify which pages to skip and start/end times (seconds) for each page. Auto-sync will run per page within the given clip.
            </p>
            <p className="manual-config-audio">Audio duration: {audioDuration.toFixed(1)}s</p>
            <div className="manual-config-table-wrap">
              <table className="manual-config-table">
                <thead>
                  <tr>
                    <th>Page</th>
                    <th>Skip</th>
                    <th>Start (s)</th>
                    <th>End (s)</th>
                  </tr>
                </thead>
                <tbody>
                  {pages.map(p => (
                    <tr key={p.pageNumber}>
                      <td>Page {p.pageNumber} ({p.zones?.length || 0} zones)</td>
                      <td>
                        <input
                          type="checkbox"
                          checked={(manualConfig.skipPages || []).includes(p.pageNumber)}
                          onChange={e => {
                            const skip = manualConfig.skipPages || [];
                            setManualConfig(prev => ({
                              ...prev,
                              skipPages: e.target.checked
                                ? [...skip, p.pageNumber]
                                : skip.filter(n => n !== p.pageNumber)
                            }));
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder="0"
                          value={manualConfig.pageBoundaries?.[p.pageNumber]?.start ?? ''}
                          onChange={e => setManualConfig(prev => ({
                            ...prev,
                            pageBoundaries: {
                              ...(prev.pageBoundaries || {}),
                              [p.pageNumber]: {
                                ...(prev.pageBoundaries?.[p.pageNumber] || {}),
                                start: e.target.value
                              }
                            }
                          }))}
                          disabled={(manualConfig.skipPages || []).includes(p.pageNumber)}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder={p.pageNumber === pages[pages.length - 1]?.pageNumber ? audioDuration.toFixed(1) : 'next start'}
                          value={manualConfig.pageBoundaries?.[p.pageNumber]?.end ?? ''}
                          onChange={e => setManualConfig(prev => ({
                            ...prev,
                            pageBoundaries: {
                              ...(prev.pageBoundaries || {}),
                              [p.pageNumber]: {
                                ...(prev.pageBoundaries?.[p.pageNumber] || {}),
                                end: e.target.value
                              }
                            }
                          }))}
                          disabled={(manualConfig.skipPages || []).includes(p.pageNumber)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="manual-config-actions">
              <button type="button" onClick={() => setShowManualConfig(false)}>Cancel</button>
              <button
                type="button"
                className="btn-align"
                disabled={aligning}
                onClick={() => {
                  const included = pages.filter(p => !(manualConfig.skipPages || []).includes(p.pageNumber));
                  const lastPageNum = pages[pages.length - 1]?.pageNumber;
                  const pageBoundaries = included.map((p, i) => {
                    const b = manualConfig.pageBoundaries?.[p.pageNumber] || {};
                    const start = Number(b.start);
                    let end = Number(b.end);
                    if (!end || end <= start) {
                      end = i < included.length - 1
                        ? Number(manualConfig.pageBoundaries?.[included[i + 1]?.pageNumber]?.start) || start + 1
                        : audioDuration || start + 10;
                    }
                    return { page: p.pageNumber, start: isNaN(start) ? 0 : start, end };
                  }).filter(b => b.start >= 0 && b.end > b.start);
                  handleRunAlignment(true, { skipPages: manualConfig.skipPages || [], pageBoundaries });
                }}
              >
                {aligning ? 'Aligning...' : 'Run alignment with these boundaries'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
