import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import * as fabric from 'fabric';
import api, { API_BASE_URL } from '../services/api';
import './KitabooZoningStudio.css';

const KitabooZoningStudio = () => {
  const { jobId: routeJobId } = useParams();
  const navigate = useNavigate();
  const canvasRef = useRef(null);
  const isInitialMount = useRef(true);
  const processingStarted = useRef(false);
  const [fabricCanvas, setFabricCanvas] = useState(null);
  const [pages, setPages] = useState([]);
  const [currentPage, setCurrentPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [selectedZone, setSelectedZone] = useState(null);
  const [selectedObjects, setSelectedObjects] = useState([]); // multiple selection for Merge
  const [jobId, setJobId] = useState(routeJobId || null);
  const [syncLevel, setSyncLevel] = useState(''); // '' = not selected, 'word' or 'sentence'
  const useAI = true; // Always use AI for exact word/sentence box positions (backend default)
  const [splitting, setSplitting] = useState(false);
  const [progressPercentage, setProgressPercentage] = useState(0);
  const [currentStep, setCurrentStep] = useState('');
  const [loadError, setLoadError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const [zonePropsVersion, setZonePropsVersion] = useState(0); // bump to force Zone Properties panel to re-render after edits
  const [exporting, setExporting] = useState(false);
  const [applyingToAllPages, setApplyingToAllPages] = useState(false);
  const [toolbarHidden, setToolbarHidden] = useState(true); // hide page header/toolbar by default for focus on canvas
  const [ttsVoices, setTtsVoices] = useState([]); // { name, gender, description }[]
  const [ttsVoice, setTtsVoice] = useState(null); // selected voice for FXL export
  const [ttsLanguageCode, setTtsLanguageCode] = useState('en-US');
  const [ttsStatus, setTtsStatus] = useState(null); // { clientStatus: 'free-tts' | 'google-cloud' | 'disabled', message }
  const [humanAudioPages, setHumanAudioPages] = useState([]); // page numbers that have human narration
  const [singleBookAudio, setSingleBookAudio] = useState(false); // one long audio for all pages (narration.mp3)
  const [uploadingHumanPage, setUploadingHumanPage] = useState(null); // page number being uploaded
  const [uploadingSingleBook, setUploadingSingleBook] = useState(false);
  const pollTimerRef = useRef(null);
  const skipCanvasReinitUntil = useRef(0);
  const canvasInitScheduled = useRef(false);

  // Derive backend origin from API_BASE_URL (e.g., http://localhost:8081)
  const backendOrigin = API_BASE_URL.replace('/api', '');

  useEffect(() => {
    let cancelled = false;

    const pollJobStatus = async () => {
      if (cancelled) return;
      try {
        const res = await api.get(`/kitaboo/job/${routeJobId}`);
        const d = res.data?.data || res.data;
        setProgressPercentage(d.progressPercentage ?? 0);
        setCurrentStep(d.currentStep ?? '');
        if (d.status === 'COMPLETED' && Array.isArray(d.pages) && d.pages.length > 0) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setPages(d.pages);
          setJobId(d.jobId);
          setLoading(false);
          setLoadError(null);
          return;
        }
        if (d.status === 'FAILED') {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setLoadError(d.error || 'Conversion failed');
          setLoading(false);
        }
      } catch (e) {
        if (e.response?.status === 404) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setLoadError('Job not found');
          setLoading(false);
        }
      }
    };

    const initWorkflow = async () => {
      if (processingStarted.current || !routeJobId) return;
      processingStarted.current = true;
      setLoadError(null);
      setProgressPercentage(0);
      setCurrentStep('Checking...');

      try {
        setLoading(true);
        const readyRes = await api.get(`/kitaboo/ready/${routeJobId}`).catch(() => null);
        const readyData = readyRes?.data?.data ?? readyRes?.data;
        if (readyData?.ready && Array.isArray(readyData.pages) && readyData.pages.length > 0) {
          setPages(readyData.pages);
          setJobId(readyData.jobId || routeJobId);
          setLoading(false);
          return;
        }

        const jobRes = await api.get(`/kitaboo/job/${routeJobId}`).catch((e) => (e.response?.status === 404 ? null : Promise.reject(e)));
        if (jobRes) {
          const jobData = jobRes.data?.data ?? jobRes.data;
          if (jobData.status === 'COMPLETED' && Array.isArray(jobData.pages) && jobData.pages.length > 0) {
            setPages(jobData.pages);
            setJobId(jobData.jobId);
            setLoading(false);
            return;
          }
          if (jobData.status === 'IN_PROGRESS' || jobData.status === 'PENDING') {
            setProgressPercentage(jobData.progressPercentage ?? 0);
            setCurrentStep(jobData.currentStep ?? 'In progress...');
            pollTimerRef.current = setInterval(pollJobStatus, 1500);
            return;
          }
          if (jobData.status === 'FAILED') {
            setLoadError(jobData.error || 'Conversion failed');
            setLoading(false);
            return;
          }
        }

        setLoadError('Job not found');
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to load FXL job:', err);
        setLoadError(err.response?.data?.message || err.message || 'Failed to load job');
        setLoading(false);
      }
    };

    initWorkflow();

    return () => {
      cancelled = true;
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    };
  }, [routeJobId, retryKey]);

  useEffect(() => {
    if (!loading && pages.length > 0) {
      if (Date.now() < skipCanvasReinitUntil.current) return;
      setSelectedZone(null);
      setSelectedObjects([]);
      initCanvas(pages[currentPage]);
    }
  }, [loading, currentPage, pages]);

  // Restore saved Sync dropdown value when job has loaded
  useEffect(() => {
    if (!jobId || loading) return;
    try {
      const saved = localStorage.getItem(`kitaboo_syncLevel_${jobId}`);
      if (saved === 'word' || saved === 'sentence') setSyncLevel(saved);
    } catch (e) {
      // ignore
    }
  }, [jobId, loading]);

  // Fetch TTS status and voices when studio is ready
  useEffect(() => {
    let cancelled = false;
    const loadTtsStatus = async () => {
      try {
        const statusRes = await api.get('/tts/status').catch(() => null);
        const statusData = statusRes?.data?.data ?? statusRes?.data;
        if (!cancelled && statusData) setTtsStatus(statusData);
      } catch (e) {
        if (!cancelled) setTtsStatus(null);
      }
    };
    const loadVoices = async () => {
      try {
        const res = await api.get('/tts/voices', { params: { languageCode: ttsLanguageCode } });
        const data = res.data?.data ?? res.data;
        const list = Array.isArray(data) ? data : (data?.voices ?? []);
        if (!cancelled) setTtsVoices(list);
        if (!cancelled && list.length > 0 && !ttsVoice) {
          const first = list[0];
          setTtsVoice({ name: first.name, gender: first.gender, description: first.description });
        }
      } catch (e) {
        if (!cancelled) setTtsVoices([]);
      }
    };
    if (!loading) {
      loadTtsStatus();
      loadVoices();
    }
    return () => { cancelled = true; };
  }, [loading, ttsLanguageCode]);

  // Restore saved TTS voice when job has loaded
  useEffect(() => {
    if (!jobId || loading || ttsVoices.length === 0) return;
    try {
      const saved = localStorage.getItem(`kitaboo_ttsVoice_${jobId}`);
      if (saved) {
        const parsed = JSON.parse(saved);
        const match = ttsVoices.find(v => v.name === parsed.name);
        if (match) setTtsVoice({ name: match.name, gender: match.gender, description: match.description });
      }
    } catch (e) {
      // ignore
    }
  }, [jobId, loading, ttsVoices]);

  // Fetch which pages have human narration and whether single book audio exists
  useEffect(() => {
    if (!jobId || loading) return;
    let cancelled = false;
    api.get(`/kitaboo/human-audio/${jobId}`)
      .then(res => {
        const data = res.data?.data ?? res.data;
        if (cancelled) return;
        if (data?.pages) setHumanAudioPages(Array.isArray(data.pages) ? data.pages : []);
        setSingleBookAudio(!!data?.singleBookAudio);
      })
      .catch(() => { if (!cancelled) { setHumanAudioPages([]); setSingleBookAudio(false); } });
    return () => { cancelled = true; };
  }, [jobId, loading]);

  const saveCurrentPageToState = () => {
    if (!fabricCanvas) return;
    const canvasZones = fabricCanvas.getObjects()
      .filter(obj => obj.type === 'group')
      .map(group => {
        const rect = group.item(0);
        const data = group.get('data') || group.data || {};
        return {
          ...data,
          x: Math.round(group.left),
          y: Math.round(group.top),
          w: Math.round((rect?.width || 0) * (group.scaleX || 1)),
          h: Math.round((rect?.height || 0) * (group.scaleY || 1)),
          readingOrder: data.readingOrder
        };
      })
      .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
    setPages(prev => {
      const newPages = [...prev];
      newPages[currentPage] = { ...newPages[currentPage], zones: canvasZones };
      return newPages;
    });
  };

  const handlePageChange = (direction) => {
    saveCurrentPageToState();
    if (direction === 'next') {
      setCurrentPage(prev => Math.min(pages.length - 1, prev + 1));
    } else {
      setCurrentPage(prev => Math.max(0, prev - 1));
    }
  };

  const initCanvas = (pageData) => {
    if (canvasInitScheduled.current) return;
    canvasInitScheduled.current = true;
    const doInit = () => {
      if (fabricCanvas) {
        try {
          fabricCanvas.dispose();
        } catch (e) {
          console.warn('[Studio] Canvas dispose:', e?.message);
        }
        setFabricCanvas(null);
      }
      requestAnimationFrame(() => createCanvas(pageData));
    };
    const createCanvas = (pageData) => {
      try {
    // 1. Lock canvas to the ACTUAL image dimensions from the backend
    // This ensures saved coordinates (x, y, w, h) match the EPUB viewport 1:1
    const canvas = new fabric.Canvas('kitaboo-canvas', {
      width: pageData.dimensions.width,
      height: pageData.dimensions.height,
      backgroundColor: '#ffffff',
      selection: true,
      preserveObjectStacking: true
    });

    const imageUrl = `${backendOrigin}${pageData.imagePath}`;
    console.log('[Studio] Loading background:', imageUrl);
    
    fabric.Image.fromURL(imageUrl, {
      crossOrigin: 'anonymous'
    }).then((img) => {
      // 1. Force the canvas to match the image dimensions exactly
      canvas.setDimensions({ 
        width: img.width, 
        height: img.height 
      }, { backstoreOnly: false });

      // 2. Ensure image is at 0,0 and origin is top-left
      img.set({
        left: 0,
        top: 0,
        originX: 'left',
        originY: 'top',
        scaleX: 1,
        scaleY: 1
      });
      
      canvas.backgroundImage = img;
      canvas.renderAll();
      console.log('[Studio] Background applied 1:1:', img.width, 'x', img.height);
    }).catch(err => {
      console.error('[Studio] Background load failed:', err);
    });

    // Render Gemini Zones
    pageData.zones.forEach((zone, index) => {
      const rOrder = zone.readingOrder || index + 1;
      
      const rect = new fabric.Rect({
        width: zone.w,
        height: zone.h,
        fill: 'rgba(0, 120, 255, 0.2)',
        stroke: '#0078ff',
        strokeWidth: 2,
        // Make corners more visible for resizing
        cornerColor: '#0078ff',
        cornerSize: 10,
        transparentCorners: false
      });

      const text = new fabric.IText(rOrder.toString(), {
        left: 5,
        top: 5,
        fontSize: 16,
        fill: '#fff',
        backgroundColor: '#0078ff',
        selectable: false,
      });

      const group = new fabric.Group([rect, text], {
        left: zone.x,
        top: zone.y,
        id: zone.id,
        originX: 'left',
        originY: 'top',
        data: {
          ...zone,
          readingOrder: rOrder,
          altText: zone.altText || '',
          syncId: zone.syncId || `${zone.id}_sync`
        }
      });

      canvas.add(group);
    });

    canvas.on('selection:created', (e) => {
      const sel = e.selected || [];
      setSelectedObjects(sel);
      setSelectedZone(sel[0] || null);
    });
    canvas.on('selection:cleared', () => {
      setSelectedObjects([]);
      setSelectedZone(null);
    });

    setFabricCanvas(canvas);
      } finally {
        canvasInitScheduled.current = false;
      }
    };
    requestAnimationFrame(doInit);
  };

  const handleEnrichmentUpdate = (field, value) => {
    if (!selectedZone) return;
    const currentData = selectedZone.get('data') || selectedZone.data;
    
    let newData = { ...currentData };
    
    if (['Audio', 'Video', 'Popup'].includes(field)) {
      newData.enrichmentType = field;
      newData.enrichmentValue = value;
    } else {
      // Handle base fields like altText, syncId, etc.
      newData[field] = value;
    }
    
    selectedZone.set('data', newData);
    if (newData.enrichmentValue || newData.altText) {
      selectedZone.item(0).set('stroke', '#4caf50');
    }
    fabricCanvas.renderAll();
    setZonePropsVersion(v => v + 1); // force Zone Properties panel to re-render and show new values
  };

  const handleSave = async () => {
    try {
      if (!fabricCanvas) return;
      setSaving(true);
      
      const currentZones = fabricCanvas.getObjects()
        .filter(obj => obj.type === 'group')
        .map(group => {
          const rect = group.item(0);
          const data = group.get('data') || group.data || {};
          
          return {
            ...data,
            x: Math.round(group.left),
            y: Math.round(group.top),
            w: Math.round(rect.width * group.scaleX),
            h: Math.round(rect.height * group.scaleY),
            readingOrder: data.readingOrder
          };
        })
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));

      console.log(`Saving ${currentZones.length} sorted zones for page ${currentPage + 1}`);

      const res = await api.post(`/kitaboo/save-zones/${jobId}/${currentPage + 1}`, {
        zones: currentZones
      });
      const savedZones = res.data?.data?.zones ?? res.data?.zones ?? currentZones;

      if (fabricCanvas && savedZones.length > 0) {
        const groups = fabricCanvas.getObjects().filter(obj => obj.type === 'group');
        groups.sort((a, b) => ((a.get?.('data') || a.data)?.readingOrder ?? 0) - ((b.get?.('data') || b.data)?.readingOrder ?? 0));
        savedZones.forEach((z, i) => {
          if (groups[i]) {
            const data = groups[i].get?.('data') || groups[i].data || {};
            groups[i].set?.('data', { ...data, id: z.id });
          }
        });
      }

      setPages(prev => {
        const newPages = [...prev];
        newPages[currentPage] = { ...newPages[currentPage], zones: savedZones };
        return newPages;
      });

      alert('Page zones saved successfully!');
    } catch (err) {
      console.error('Failed to save zones:', err);
      alert('Error saving zones: ' + (err.response?.data?.message || err.message));
    } finally {
      setSaving(false);
    }
  };

  const publishEpub = async () => {
    try {
      setExporting(true);
      const voicePayload = ttsVoice
        ? { languageCode: ttsLanguageCode, name: ttsVoice.name, ssmlGender: ttsVoice.gender }
        : undefined;
      console.log(`[Publish] Triggering export with Sync Level: ${syncLevel}, Voice: ${ttsVoice?.name ?? 'default'}`);
      const response = await api.post(`/kitaboo/publish/${jobId}`, {
        syncLevel: syncLevel || 'sentence',
        voice: voicePayload
      });
      const data = response.data?.data ?? response.data;
      const epubPath = data?.epubPath ?? `kitaboo_fxl_${jobId}.epub`;
      const usedSyncLevel = (data?.syncLevel || syncLevel || 'word').toUpperCase();
      const downloadUrl = data?.downloadUrl ?? `/api/kitaboo/download/${jobId}`;
      const baseUrl = api.defaults.baseURL ?? '';
      const pathOnly = downloadUrl.startsWith('/api') ? downloadUrl.slice(4) : downloadUrl.replace(/^\//, '');
      const fullDownloadUrl = downloadUrl.startsWith('http') ? downloadUrl : `${baseUrl.replace(/\/$/, '')}/${pathOnly.replace(/^\//, '')}`;
      const blobRes = await api.get(fullDownloadUrl, { responseType: 'blob' });
      if (blobRes.status < 200 || blobRes.status >= 300) throw new Error(blobRes.status === 404 ? 'EPUB file not found' : `Download failed (${blobRes.status})`);
      const blob = blobRes.data;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = epubPath;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      skipCanvasReinitUntil.current = Date.now() + 1500;
      alert(`FXL EPUB published (${usedSyncLevel} sync). Download started: ${epubPath}`);
      navigate('/');
    } catch (err) {
      console.error('Publish failed:', err);
      alert('Failed to publish EPUB');
    } finally {
      setExporting(false);
    }
  };

  const drawAtSelectedLevel = async () => {
    if (!fabricCanvas || pages.length === 0) return;
    try {
      setSplitting(true);
      const page = pages[currentPage];
      let selectedIdsToSend = undefined;
      // If 2+ zones are selected, merge them first so one zone covers the phrase, then split by word/sentence
      if (selectedObjects.length >= 2) {
        mergeZones();
        const active = fabricCanvas.getActiveObject();
        const activeData = active?.get?.('data') || active?.data;
        if (activeData?.id) selectedIdsToSend = [activeData.id];
      } else if (selectedObjects.length === 1) {
        const id = (selectedObjects[0].get?.('data') || selectedObjects[0].data)?.id;
        if (id) selectedIdsToSend = [id];
      }
      // Use zones currently on canvas (same format as Save) so positions match what you see
      const zonesToSplit = fabricCanvas.getObjects()
        .filter(obj => obj.type === 'group')
        .map(group => {
          const rect = group.item(0);
          const data = group.get('data') || group.data || {};
          return {
            ...data,
            x: Math.round(group.left),
            y: Math.round(group.top),
            w: Math.round((rect?.width || 0) * (group.scaleX || 1)),
            h: Math.round((rect?.height || 0) * (group.scaleY || 1)),
            content: data.content,
            id: data.id,
            type: data.type || 'text',
            readingOrder: data.readingOrder
          };
        })
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
      const res = await api.post(
        `/kitaboo/split-zones-by-level/${jobId}/${currentPage + 1}`,
        { syncLevel, useAI, zones: zonesToSplit, selectedIds: selectedIdsToSend },
        { timeout: useAI ? 300000 : 10000 }
      );
      const newZones = res.data?.data?.zones ?? res.data?.zones ?? [];
      const newPage = { ...page, zones: newZones };
      setPages(prev => {
        const next = [...prev];
        next[currentPage] = newPage;
        return next;
      });
      initCanvas(newPage);
    } catch (err) {
      console.error('Draw at level failed:', err);
      alert((useAI ? 'AI could not draw boxes. ' : '') + (err.response?.data?.message || err.message));
    } finally {
      setSplitting(false);
    }
  };

  const getZonesInBackendFormat = (pageIndex) => {
    if (pageIndex === currentPage && fabricCanvas) {
      return fabricCanvas.getObjects()
        .filter(obj => obj.type === 'group')
        .map(group => {
          const rect = group.item(0);
          const data = group.get('data') || group.data || {};
          return {
            ...data,
            x: Math.round(group.left),
            y: Math.round(group.top),
            w: Math.round((rect?.width || 0) * (group.scaleX || 1)),
            h: Math.round((rect?.height || 0) * (group.scaleY || 1)),
            content: data.content,
            id: data.id,
            type: data.type || 'text',
            readingOrder: data.readingOrder
          };
        })
        .sort((a, b) => (a.readingOrder || 0) - (b.readingOrder || 0));
    }
    return pages[pageIndex]?.zones || [];
  };

  const applyToAllPages = async (newLevel) => {
    if (!jobId || pages.length === 0) return;
    try {
      setApplyingToAllPages(true);
      const nextPages = [...pages];
      for (let i = 0; i < pages.length; i++) {
        const zonesToSend = getZonesInBackendFormat(i);
        const res = await api.post(
          `/kitaboo/split-zones-by-level/${jobId}/${i + 1}`,
          { syncLevel: newLevel, useAI, zones: zonesToSend },
          { timeout: useAI ? 300000 : 10000 }
        );
        const newZones = res.data?.data?.zones ?? res.data?.zones ?? [];
        await api.post(`/kitaboo/save-zones/${jobId}/${i + 1}`, { zones: newZones });
        nextPages[i] = { ...nextPages[i], zones: newZones };
      }
      setPages(nextPages);
      initCanvas(nextPages[currentPage]);
      alert(`${newLevel === 'sentence' ? 'Sentence' : 'Word'} level applied to all ${pages.length} page(s) and saved.`);
    } catch (err) {
      console.error('Apply to all pages failed:', err);
      alert('Failed to apply to all pages: ' + (err.response?.data?.message || err.message));
    } finally {
      setApplyingToAllPages(false);
    }
  };

  const handleHumanAudioUpload = async (e, pageNumber) => {
    const file = e?.target?.files?.[0];
    if (!file || !jobId) return;
    if (!file.name.toLowerCase().endsWith('.mp3')) {
      alert('Please upload an MP3 file.');
      return;
    }
    try {
      setUploadingHumanPage(pageNumber);
      const formData = new FormData();
      formData.append('audio', file);
      await api.post(`/kitaboo/human-audio/${jobId}/${pageNumber}`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      const listRes = await api.get(`/kitaboo/human-audio/${jobId}`);
      const listData = listRes.data?.data ?? listRes.data;
      if (listData?.pages) setHumanAudioPages(Array.isArray(listData.pages) ? listData.pages : []);
      setSingleBookAudio(!!listData?.singleBookAudio);
      alert(`Human narration uploaded for page ${pageNumber}. Export FXL EPUB will use forced alignment for this page.`);
    } catch (err) {
      console.error('Human audio upload failed:', err);
      alert('Upload failed: ' + (err.response?.data?.message || err.message));
    } finally {
      setUploadingHumanPage(null);
      e.target.value = '';
    }
  };

  const handleSingleBookAudioUpload = async (e) => {
    const file = e?.target?.files?.[0];
    if (!file || !jobId) return;
    if (!file.name.toLowerCase().endsWith('.mp3')) {
      alert('Please upload an MP3 file.');
      return;
    }
    try {
      setUploadingSingleBook(true);
      const formData = new FormData();
      formData.append('audio', file);
      await api.post(`/kitaboo/human-audio/${jobId}/full`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      const listRes = await api.get(`/kitaboo/human-audio/${jobId}`);
      const listData = listRes.data?.data ?? listRes.data;
      setSingleBookAudio(!!listData?.singleBookAudio);
      if (listData?.pages) setHumanAudioPages(Array.isArray(listData.pages) ? listData.pages : []);
      alert('Single long audio uploaded for all pages. Export FXL EPUB will use global offset mapping.');
    } catch (err) {
      console.error('Single book audio upload failed:', err);
      alert('Upload failed: ' + (err.response?.data?.message || err.message));
    } finally {
      setUploadingSingleBook(false);
      e.target.value = '';
    }
  };

  const handleSyncLevelChange = (e) => {
    const newLevel = e.target.value;
    if (newLevel === syncLevel) return;
    setSyncLevel(newLevel);
    if (jobId) {
      try {
        if (newLevel === 'word' || newLevel === 'sentence') {
          localStorage.setItem(`kitaboo_syncLevel_${jobId}`, newLevel);
        } else {
          localStorage.removeItem(`kitaboo_syncLevel_${jobId}`);
        }
      } catch (e) {
        // ignore
      }
    }
    if (newLevel === 'word' || newLevel === 'sentence') {
      applyToAllPages(newLevel);
    }
  };

  const mergeZones = () => {
    if (!fabricCanvas || selectedObjects.length < 2) return;
    const pageNum = currentPage + 1;
    const groups = [...selectedObjects]
      .filter(obj => obj.type === 'group' && (obj.get?.('data') || obj.data))
      .sort((a, b) => (a.get?.('data')?.readingOrder ?? a.data?.readingOrder ?? 999) - (b.get?.('data')?.readingOrder ?? b.data?.readingOrder ?? 999));
    if (groups.length < 2) return;

    let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
    const contents = [];
    const existingId = groups[0].get?.('data')?.id ?? groups[0].data?.id;
    let baseId = existingId ? String(existingId) : `p${pageNum}_z1`;
    baseId = String(baseId).replace(/_w\d+$/, '').replace(/_s\d+$/, '');
    const readingOrder = Math.min(...groups.map(g => g.get?.('data')?.readingOrder ?? g.data?.readingOrder ?? 999));

    groups.forEach(g => {
      const d = g.get?.('data') || g.data || {};
      const rect = g.item?.(0);
      const l = g.left ?? 0, t = g.top ?? 0;
      const w = (rect?.width ?? d.w ?? 0) * (g.scaleX ?? 1);
      const h = (rect?.height ?? d.h ?? 0) * (g.scaleY ?? 1);
      xMin = Math.min(xMin, l);
      yMin = Math.min(yMin, t);
      xMax = Math.max(xMax, l + w);
      yMax = Math.max(yMax, t + h);
      if ((d.content || '').trim()) contents.push((d.content || '').trim());
    });

    const mergedW = Math.max(1, Math.round(xMax - xMin));
    const mergedH = Math.max(1, Math.round(yMax - yMin));
    const mergedX = Math.round(xMin);
    const mergedY = Math.round(yMin);
    const mergedContent = contents.join(' ');

    const rect = new fabric.Rect({
      width: mergedW,
      height: mergedH,
      fill: 'rgba(0, 120, 255, 0.2)',
      stroke: '#0078ff',
      strokeWidth: 2,
      cornerColor: '#0078ff',
      cornerSize: 10,
      transparentCorners: false
    });
    const text = new fabric.IText(readingOrder.toString(), {
      left: 5, top: 5, fontSize: 16, fill: '#fff', backgroundColor: '#0078ff', selectable: false
    });
    const mergedGroup = new fabric.Group([rect, text], {
      left: mergedX,
      top: mergedY,
      originX: 'left',
      originY: 'top',
      data: {
        id: baseId,
        x: mergedX, y: mergedY, w: mergedW, h: mergedH,
        content: mergedContent,
        type: 'text',
        readingOrder,
        altText: '', syncId: `${baseId}_sync`
      }
    });

    groups.forEach(g => fabricCanvas.remove(g));
    fabricCanvas.add(mergedGroup);
    fabricCanvas.setActiveObject(mergedGroup);
    setSelectedZone(mergedGroup);
    setSelectedObjects([mergedGroup]);
    fabricCanvas.renderAll();
  };

  const addZone = () => {
    if (!fabricCanvas) return;
    const pageNum = currentPage + 1;
    const groups = fabricCanvas.getObjects().filter(obj => obj.type === 'group');
    const ids = groups.map(g => (g.get?.('data') || g.data)?.id).filter(Boolean);
    const zIndices = ids.map(id => {
      const m = String(id).match(/^p(\d+)_z(\d+)/);
      return m && parseInt(m[1], 10) === pageNum ? parseInt(m[2], 10) : 0;
    });
    const nextZ = zIndices.length ? Math.max(0, ...zIndices) + 1 : 1;
    const maxOrder = groups.length === 0 ? 0 : Math.max(...groups.map(g => (g.get?.('data') || g.data)?.readingOrder ?? 0));
    const nextOrder = maxOrder + 1;
    const baseId = `p${pageNum}_z${nextZ}`;
    const newId = syncLevel === 'word'
      ? `${baseId}_w0`
      : syncLevel === 'sentence'
        ? `${baseId}_s0`
        : baseId;
    const defaultW = 180;
    const defaultH = 32;
    const rect = new fabric.Rect({
      width: defaultW,
      height: defaultH,
      fill: 'rgba(0, 120, 255, 0.2)',
      stroke: '#0078ff',
      strokeWidth: 2,
      cornerColor: '#0078ff',
      cornerSize: 10,
      transparentCorners: false
    });
    const text = new fabric.IText(nextOrder.toString(), {
      left: 5,
      top: 5,
      fontSize: 16,
      fill: '#fff',
      backgroundColor: '#0078ff',
      selectable: false
    });
    const zoneData = {
      id: newId,
      type: 'text',
      content: '',
      readingOrder: nextOrder,
      altText: '',
      syncId: `${newId}_sync`
    };
    const group = new fabric.Group([rect, text], {
      left: 40 + (groups.length % 4) * (defaultW + 20),
      top: 40 + Math.floor(groups.length / 4) * (defaultH + 16),
      originX: 'left',
      originY: 'top',
      data: zoneData
    });
    fabricCanvas.add(group);
    fabricCanvas.setActiveObject(group);
    setSelectedZone(group);
    setSelectedObjects([group]);
    fabricCanvas.renderAll();
    setZonePropsVersion(v => v + 1);
  };

  const deleteSelectedZones = useCallback(() => {
    if (!fabricCanvas) return;
    const toRemove = fabricCanvas.getActiveObjects?.()?.length > 0
      ? fabricCanvas.getActiveObjects()
      : selectedObjects.length > 0
        ? selectedObjects
        : fabricCanvas.getActiveObject()
          ? [fabricCanvas.getActiveObject()]
          : [];
    if (toRemove.length === 0) return;
    toRemove.forEach(obj => fabricCanvas.remove(obj));
    fabricCanvas.discardActiveObject();
    setSelectedZone(null);
    setSelectedObjects([]);
    fabricCanvas.renderAll();
    setZonePropsVersion(v => v + 1);
  }, [fabricCanvas, selectedObjects]);

  // Delete selected zone(s) on Delete or Backspace (when not typing in an input)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (!fabricCanvas || selectedObjects.length === 0) return;
      e.preventDefault();
      deleteSelectedZones();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [fabricCanvas, selectedObjects.length, deleteSelectedZones]);

  if (loading) {
    return (
      <div className="kitaboo-loading kitaboo-loading-progress">
        <h3>Converting PDF to FXL (WebP)</h3>
        <p className="kitaboo-loading-step">{currentStep || 'Starting...'}</p>
        <div className="kitaboo-progress-bar-container">
          <div
            className="kitaboo-progress-bar-fill"
            style={{ width: `${progressPercentage}%` }}
          />
        </div>
        <span className="kitaboo-progress-percent">{progressPercentage}%</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="kitaboo-loading kitaboo-loading-error">
        <h3>Conversion failed</h3>
        <p>{loadError}</p>
        <button className="btn-back" onClick={() => navigate('/conversions')}>← Back to Conversions</button>
        <button className="btn-back" style={{ marginLeft: 8 }} onClick={() => { processingStarted.current = false; setLoadError(null); setRetryKey(k => k + 1); }}>Retry</button>
      </div>
    );
  }

  return (
    <div className="kitaboo-studio">
      {!toolbarHidden && (
        <>
          <div className="kitaboo-header">
            <div className="kitaboo-header-row">
              <button className="btn-back" onClick={() => navigate('/conversions')}>← Back</button>
              <h2 style={{ margin: 0, whiteSpace: 'nowrap', fontSize: '1.15rem' }}>FXL Zoning Studio</h2>
              <button className="publish-btn" style={{ margin: 0 }} onClick={handleSave} disabled={saving}>
                {saving ? 'Saving...' : 'Save Current Page'}
              </button>
              <div className="kitaboo-controls" style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <button onClick={() => handlePageChange('prev')} disabled={currentPage === 0}>Prev</button>
                <span className="page-indicator" style={{ margin: '0 8px' }}>Page {currentPage + 1} of {pages.length}</span>
                <button onClick={() => handlePageChange('next')} disabled={currentPage === pages.length - 1}>Next</button>
              </div>
              <div className="kitaboo-sync-settings" style={{ color: '#333' }}>
                <label style={{ fontSize: '13px', marginRight: 4 }}>Sync:</label>
                <select 
                  value={syncLevel} 
                  onChange={handleSyncLevelChange}
                  disabled={applyingToAllPages}
                  style={{ padding: '5px 8px', borderRadius: '4px', border: '1px solid #ddd', fontSize: '13px' }}
                  title={applyingToAllPages ? 'Applying to all pages…' : 'Select Word or Sentence to apply level to all pages and save'}
                >
                  <option value="">Select...</option>
                  <option value="word">Word</option>
                  <option value="sentence">Sentence</option>
                </select>
                <label style={{ fontSize: '13px', marginLeft: 12, marginRight: 4 }}>TTS Voice:</label>
                <select
                  value={ttsVoice ? ttsVoice.name : ''}
                  onChange={(e) => {
                    const name = e.target.value;
                    const v = ttsVoices.find(x => x.name === name);
                    if (v) {
                      setTtsVoice({ name: v.name, gender: v.gender, description: v.description });
                      if (jobId) {
                        try {
                          localStorage.setItem(`kitaboo_ttsVoice_${jobId}`, JSON.stringify({ name: v.name, gender: v.gender }));
                        } catch (err) { /* ignore */ }
                      }
                    } else {
                      setTtsVoice(null);
                      if (jobId) {
                        try { localStorage.removeItem(`kitaboo_ttsVoice_${jobId}`); } catch (err) { /* ignore */ }
                      }
                    }
                  }}
                  style={{ padding: '5px 8px', borderRadius: '4px', border: '1px solid #ddd', fontSize: '13px', minWidth: 160 }}
                  title="Voice used for read-aloud when exporting FXL EPUB"
                >
                  <option value="">Default</option>
                  {ttsVoices.map((v) => (
                    <option key={v.name} value={v.name}>
                      {v.description || v.name} ({v.gender || '—'})
                    </option>
                  ))}
                </select>
                {ttsStatus?.clientStatus === 'free-tts' && (
                  <span style={{ fontSize: '11px', color: '#e65100', marginLeft: 8 }} title={ttsStatus?.clientMessage}>
                    Voice selection requires Google Cloud TTS (currently using free TTS).
                  </span>
                )}
                <span style={{ marginLeft: 12, fontSize: '13px' }}>Human narration:</span>
                <input
                  type="file"
                  accept=".mp3,audio/mpeg"
                  style={{ display: 'none' }}
                  id="kitaboo-single-book-audio-input"
                  onChange={handleSingleBookAudioUpload}
                />
                <button
                  type="button"
                  onClick={() => document.getElementById('kitaboo-single-book-audio-input')?.click()}
                  disabled={!jobId || uploadingSingleBook}
                  style={{ padding: '5px 10px', borderRadius: '4px', border: '1px solid #7b1fa2', background: singleBookAudio ? '#4a148c' : '#7b1fa2', color: '#fff', fontSize: '13px', cursor: jobId ? 'pointer' : 'not-allowed' }}
                  title="Upload one long MP3 for all pages. Export uses global offset mapping (single narration.mp3)."
                >
                  {uploadingSingleBook ? 'Uploading…' : singleBookAudio ? '1 file (all pages)' : '1 file (all pages)'}
                </button>
                <input
                  type="file"
                  accept=".mp3,audio/mpeg"
                  style={{ display: 'none' }}
                  id="kitaboo-human-audio-input"
                  onChange={(e) => handleHumanAudioUpload(e, currentPage + 1)}
                />
                <button
                  type="button"
                  onClick={() => document.getElementById('kitaboo-human-audio-input')?.click()}
                  disabled={!jobId || uploadingHumanPage !== null}
                  style={{ padding: '5px 10px', borderRadius: '4px', border: '1px solid #9c27b0', background: '#9c27b0', color: '#fff', fontSize: '13px', cursor: jobId ? 'pointer' : 'not-allowed' }}
                  title="Upload human-narrated MP3 for current page only. Export will use forced alignment (Aeneas) for synced highlights."
                >
                  {uploadingHumanPage === currentPage + 1 ? 'Uploading…' : `Page ${currentPage + 1}`}
                </button>
                {singleBookAudio && (
                  <span style={{ fontSize: '11px', color: '#4a148c', marginLeft: 8 }}>
                    Single long audio for all pages (narration.mp3)
                  </span>
                )}
                {!singleBookAudio && humanAudioPages.length > 0 && (
                  <span style={{ fontSize: '11px', color: '#6a1b9a', marginLeft: 8 }}>
                    Per-page: {humanAudioPages.join(', ')}
                  </span>
                )}
                {applyingToAllPages && <span style={{ fontSize: '12px', color: '#2196f3', marginLeft: 6 }}>Applying to all pages…</span>}
                <button
                  type="button"
                  onClick={mergeZones}
                  disabled={!fabricCanvas || selectedObjects.length < 2 || applyingToAllPages}
                  style={{ padding: '6px 10px', borderRadius: '4px', border: '1px solid #ddd', background: selectedObjects.length >= 2 ? '#1976d2' : '#ccc', color: selectedObjects.length >= 2 ? '#fff' : '#666', fontWeight: 500, cursor: selectedObjects.length >= 2 ? 'pointer' : 'not-allowed', fontSize: '13px' }}
                  title="Select 2+ zones, then Merge. Change Sync (Word/Sentence) to apply level to all pages."
                >
                  Merge ({selectedObjects.length >= 2 ? selectedObjects.length : 0})
                </button>
                <button
                  type="button"
                  onClick={addZone}
                  disabled={!fabricCanvas}
                  style={{ padding: '6px 10px', borderRadius: '4px', border: '1px solid #28a745', background: '#28a745', color: '#fff', fontWeight: 500, cursor: fabricCanvas ? 'pointer' : 'not-allowed', fontSize: '13px' }}
                  title="Add a new zone to the current page"
                >
                  Add zone
                </button>
                <button
                  type="button"
                  onClick={deleteSelectedZones}
                  disabled={!fabricCanvas || selectedObjects.length === 0}
                  style={{ padding: '6px 10px', borderRadius: '4px', border: '1px solid #dc3545', background: selectedObjects.length > 0 ? '#dc3545' : '#ccc', color: '#fff', fontWeight: 500, cursor: selectedObjects.length > 0 ? 'pointer' : 'not-allowed', fontSize: '13px' }}
                  title="Delete selected zone(s). Keyboard: Delete or Backspace."
                >
                  Delete zone{selectedObjects.length !== 1 ? 's' : ''} {selectedObjects.length > 0 ? `(${selectedObjects.length})` : ''}
                </button>
              </div>
              {(singleBookAudio || humanAudioPages.length > 0) && (
                <button
                  type="button"
                  onClick={() => navigate(`/fxl-sync-studio/${jobId}`)}
                  style={{ marginLeft: 'auto', padding: '8px 14px', borderRadius: '6px', border: '1px solid #4A7B54', background: '#4A7B54', color: '#fff', fontWeight: 500, cursor: 'pointer', fontSize: '13px', flexShrink: 0 }}
                  title="Edit audio–text sync (waveform, regions, Run alignment, Save). Same as Sync Studio for reflowable."
                >
                  Sync Studio
                </button>
              )}
              <button className="publish-btn-top" onClick={publishEpub} disabled={exporting} style={{ marginLeft: '8px', flexShrink: 0 }}>
                {exporting ? 'Exporting…' : 'Export FXL EPUB 3'}
              </button>
              <button
                type="button"
                onClick={() => setToolbarHidden(true)}
                title="Hide toolbar for full canvas"
                style={{ marginLeft: '8px', padding: '6px 10px', borderRadius: '4px', border: '1px solid #ddd', background: '#f5f5f5', cursor: 'pointer', fontSize: '12px' }}
              >
                Hide toolbar
              </button>
            </div>
          </div>
          {syncLevel === 'sentence' && (
            <div style={{ padding: '6px 20px', fontSize: '12px', color: '#666', background: '#f8f9fa', borderBottom: '1px solid #eee' }}>
              Put the full paragraph in <strong>Text Content (OCR)</strong> of one zone. Change <strong>Sync</strong> to Word or Sentence to split at <code>. ! ? ;</code> or newlines into one box per sentence (applies to all pages and saves).
            </div>
          )}
        </>
      )}
      {toolbarHidden && (
        <div style={{ position: 'fixed', top: 12, left: 12, zIndex: 1000 }}>
          <button
            type="button"
            onClick={() => setToolbarHidden(false)}
            title="Show toolbar"
            style={{ padding: '8px 12px', borderRadius: '4px', border: '1px solid #ddd', background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,0.15)', cursor: 'pointer', fontSize: '13px' }}
          >
            Show toolbar
          </button>
        </div>
      )}

      <div className="kitaboo-workspace">
        <div className="kitaboo-canvas-container">
          <canvas id="kitaboo-canvas" />
        </div>

        <div className="kitaboo-sidebar">
          <h3>Zone Properties</h3>
          {selectedZone ? (
            <div className="tagging-panel">
              {syncLevel === 'word' && selectedObjects.length === 1 && (
                <div className="word-level-tip" style={{ fontSize: '12px', color: '#81d4fa', background: 'rgba(0,0,0,0.2)', padding: '8px', borderRadius: '6px', marginBottom: '12px' }}>
                  <strong>Word-level:</strong> Enter all words in <em>Text Content (OCR)</em> below. Set <strong>Sync</strong> to Word to split into one highlight per word (applies to all pages).
                </div>
              )}
              {syncLevel === 'sentence' && selectedObjects.length === 1 && (
                <div className="sentence-level-tip" style={{ fontSize: '12px', color: '#81d4fa', background: 'rgba(0,0,0,0.2)', padding: '8px', borderRadius: '6px', marginBottom: '12px' }}>
                  <strong>Sentence-level:</strong> Put the full paragraph in <em>Text Content (OCR)</em> below. Set <strong>Sync</strong> to Sentence to split at <code>. ! ? ;</code> or newlines into one box per sentence (applies to all pages). Click a box on the canvas to select it.
                </div>
              )}
              <div className="prop-group" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={deleteSelectedZones}
                  style={{ padding: '6px 12px', borderRadius: '4px', border: '1px solid #dc3545', background: '#dc3545', color: '#fff', fontWeight: 500, cursor: 'pointer', fontSize: '13px' }}
                  title="Delete selected zone(s)"
                >
                  Delete zone
                </button>
              </div>
              <div className="prop-group">
                <label>Zone ID</label>
                <input type="text" value={selectedZone.get('data')?.id || ''} readOnly />
              </div>
              
              <div className="prop-group">
                <label>Reading Order</label>
                <input 
                  type="number" 
                  value={selectedZone.get('data')?.readingOrder || ''} 
                  onChange={(e) => {
                    const val = parseInt(e.target.value) || 0;
                    const newData = { ...selectedZone.get('data'), readingOrder: val };
                    selectedZone.set('data', newData);
                    const label = selectedZone.item(1);
                    if (label) label.set('text', val.toString());
                    fabricCanvas.renderAll();
                    setZonePropsVersion(v => v + 1);
                  }}
                />
              </div>

              <div className="prop-group">
                <label>Type</label>
                <select 
                  value={selectedZone.get('data')?.type || 'text'}
                  onChange={(e) => {
                    const newData = { ...selectedZone.get('data'), type: e.target.value };
                    selectedZone.set('data', newData);
                    fabricCanvas.renderAll();
                    setZonePropsVersion(v => v + 1);
                  }}
                >
                  <option value="text">Text Block</option>
                  <option value="image">Image Asset</option>
                  <option value="button">Interactive Hotspot</option>
                  <option value="header">Heading/Header</option>
                </select>
              </div>

              <div className="prop-group">
                <label>Alt Text (Accessibility)</label>
                <input 
                  type="text" 
                  placeholder="Describe this element..."
                  value={selectedZone.get('data')?.altText || ''} 
                  onChange={(e) => handleEnrichmentUpdate('altText', e.target.value)}
                />
              </div>

              <div className="prop-group">
                <label>Sync-ID (Read-Aloud)</label>
                <input 
                  type="text" 
                  placeholder="e.g., p1_w20"
                  value={selectedZone.get('data')?.syncId || ''} 
                  onChange={(e) => handleEnrichmentUpdate('syncId', e.target.value)}
                />
              </div>

              <div className="prop-group">
                <label>Text Content (OCR)</label>
                {syncLevel === 'word' && (
                  <div className="prop-hint" style={{ fontSize: '11px', color: '#b0bec5', marginBottom: '4px' }}>
                    For word-level sync, enter all words in order (e.g. <em>TIME FOR KIDS</em>). Merge zones if needed, then set <strong>Sync</strong> to Word to get one box per word on all pages.
                  </div>
                )}
                {syncLevel === 'sentence' && (
                  <div className="prop-hint" style={{ fontSize: '11px', color: '#b0bec5', marginBottom: '4px' }}>
                    For sentence-level sync, put the full paragraph here. Set <strong>Sync</strong> to Sentence to split at <code>. ! ? ;</code> or newlines into one box per sentence on all pages. Click a box on the canvas to select it.
                  </div>
                )}
                <textarea 
                  placeholder="Actual text in this zone..."
                  value={selectedZone.get('data')?.content || ''} 
                  onChange={(e) => handleEnrichmentUpdate('content', e.target.value)}
                />
              </div>

              <hr />
              <h4>Enrichments</h4>
              
              <div className="prop-group">
                <label>Audio URL (Read-Aloud)</label>
                <input 
                  type="text" 
                  placeholder="audio_track_1.mp3"
                  value={selectedZone.get('data')?.enrichmentType === 'Audio' ? (selectedZone.get('data')?.enrichmentValue || '') : ''}
                  onChange={(e) => {
                    const newData = { ...selectedZone.get('data'), enrichmentType: 'Audio', enrichmentValue: e.target.value };
                    selectedZone.set('data', newData);
                    selectedZone.item(0).set('stroke', '#4caf50');
                    fabricCanvas.renderAll();
                    setZonePropsVersion(v => v + 1);
                  }}
                />
              </div>

              <div className="prop-group">
                <label>Video URL (Overlay)</label>
                <input 
                  type="text" 
                  placeholder="video_asset.mp4"
                  value={selectedZone.get('data')?.enrichmentType === 'Video' ? (selectedZone.get('data')?.enrichmentValue || '') : ''}
                  onChange={(e) => {
                    const newData = { ...selectedZone.get('data'), enrichmentType: 'Video', enrichmentValue: e.target.value };
                    selectedZone.set('data', newData);
                    selectedZone.item(0).set('stroke', '#4caf50');
                    fabricCanvas.renderAll();
                    setZonePropsVersion(v => v + 1);
                  }}
                />
              </div>

              <div className="prop-group">
                <label>Popup Content</label>
                <textarea 
                  placeholder="Enter text for popup..."
                  value={selectedZone.get('data')?.enrichmentType === 'Popup' ? (selectedZone.get('data')?.enrichmentValue || '') : ''}
                  onChange={(e) => {
                    const newData = { ...selectedZone.get('data'), enrichmentType: 'Popup', enrichmentValue: e.target.value };
                    selectedZone.set('data', newData);
                    selectedZone.item(0).set('stroke', '#4caf50');
                    fabricCanvas.renderAll();
                    setZonePropsVersion(v => v + 1);
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="empty-state">
              <p>Select a zone on the canvas to configure properties and enrichments.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default KitabooZoningStudio;

