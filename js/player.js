/**
 * Trove Media Vault - Media Player & Audio/Video Controller
 * Playback engine, queue, scrubber, lock screen MediaSession, and Expanded Sheet.
 */
(function() {
  window.Trove = window.Trove || {};

  const CONFIG = window.APP_CONFIG || {};
  const repo = CONFIG.repo || {};
  const api = CONFIG.api || {};
  const storage = CONFIG.storage || {};
  const MAX_MEDIA_CACHE = storage.maxMediaBlobs || 10;
  const PLAYBACK_STATE_KEY = storage.playbackStateKey || 'trove_playback_state';

  const {
    formatBytes,
    formatTime,
    showToast,
    MotionAnim,
    getThumbnailBlobFromIDB,
    saveThumbnailBlobToIDB,
    getMediaFromIDB,
    saveMediaToIDB
  } = window.Trove.utils || {};

  function refreshLucide(rootEl = null) {
    if (!window.lucide || typeof window.lucide.createIcons !== 'function') return;
    try {
      if (rootEl) {
        window.lucide.createIcons({ root: rootEl });
      } else {
        window.lucide.createIcons();
      }
    } catch (_) {}
  }

  function updateVolumeUI(vol, isMuted = false) {
    const effectiveVol = isMuted ? 0 : vol;
    const pctText = isMuted ? 'Muted' : `${Math.round(vol * 100)}%`;

    const volumePercentageLabel = document.getElementById('volume-percentage-label');
    const volumePopoverPct = document.getElementById('volume-popover-pct');
    const volumeSlider = document.getElementById('volume-slider');
    const volumeIcon = document.getElementById('volume-icon');
    const popoverMuteIcon = document.getElementById('popover-mute-icon');

    if (volumePercentageLabel) volumePercentageLabel.innerText = pctText;
    if (volumePopoverPct) volumePopoverPct.innerText = pctText;
    if (volumeSlider) volumeSlider.value = effectiveVol;

    const iconName = isMuted || effectiveVol === 0 ? 'volume-x' : (effectiveVol < 0.5 ? 'volume-1' : 'volume-2');
    if (volumeIcon) {
      volumeIcon.setAttribute('data-lucide', iconName);
      refreshLucide(volumeIcon.parentElement);
    }
    if (popoverMuteIcon) {
      popoverMuteIcon.setAttribute('data-lucide', iconName);
      refreshLucide(popoverMuteIcon.parentElement);
    }
  }

  function captureVideoFrame(videoEl) {
    try {
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return null;
      const canvas = document.createElement('canvas');
      const width = Math.min(videoEl.videoWidth, 640);
      const height = Math.round(width * (videoEl.videoHeight / videoEl.videoWidth));
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(videoEl, 0, 0, width, height);
      return canvas.toDataURL('image/jpeg', 0.85);
    } catch (e) {
      console.warn('Video frame capture failed:', e);
      return null;
    }
  }

  async function getDedicatedCover(item) {
    if (!item || !item.name) return null;
    const baseName = item.name.replace(/\.[a-zA-Z0-9]+$/, '');
    const encodedBase = encodeURIComponent(baseName);
    const isBucket = repo.isBucket !== false;
    const state = window.Trove.state || {};

    // Prioritize standard .jpg first (1 fast request), with fallback extensions
    const exts = ['jpg', 'png', 'webp'];
    for (const ext of exts) {
      const fileName = `${encodedBase}.${ext}`;
      const candidateUrls = isBucket ? [
        `https://huggingface.co/buckets/${repo.id}/resolve/covers/${fileName}`,
        `https://huggingface.co/api/buckets/${repo.id}/raw/covers/${fileName}`
      ] : [
        `https://huggingface.co/datasets/${repo.id}/resolve/${repo.branch || 'main'}/covers/${fileName}`,
        `https://huggingface.co/datasets/${repo.id}/raw/${repo.branch || 'main'}/covers/${fileName}`
      ];

      for (const url of candidateUrls) {
        try {
          const headers = state.token ? { 'Authorization': `Bearer ${state.token}` } : {};
          const res = await fetch(url, { headers });
          if (res.ok) {
            const blob = await res.blob();
            if (blob && blob.size > 0) {
              const thumbUrl = URL.createObjectURL(blob);
              saveThumbnailBlobToIDB(item.path, blob);
              return thumbUrl;
            }
          }
        } catch (_) {}
      }
    }
    return null;
  }

  async function getSidecarThumbnail(item) {
    if (!item || !item.name) return null;
    const baseName = item.name.replace(/\.[a-zA-Z0-9]+$/, '');
    const encodedName = encodeURIComponent(baseName + '.json');
    const isBucket = repo.isBucket !== false;
    const state = window.Trove.state || {};

    const candidateUrls = isBucket ? [
      `https://huggingface.co/buckets/${repo.id}/resolve/metadata/${encodedName}`,
      `https://huggingface.co/buckets/${repo.id}/raw/metadata/${encodedName}`,
      `${api.bucketsBase}/${repo.id}/raw/metadata/${encodedName}`,
      `${api.bucketsBase}/${repo.id}/resolve/metadata/${encodedName}`,
      `https://huggingface.co/api/buckets/${repo.id}/raw/metadata/${encodedName}`
    ] : [
      `https://huggingface.co/datasets/${repo.id}/resolve/${repo.branch || 'main'}/metadata/${encodedName}`,
      `https://huggingface.co/datasets/${repo.id}/raw/${repo.branch || 'main'}/metadata/${encodedName}`,
      `${api.datasetsBase}/${repo.id}/resolve/${repo.branch || 'main'}/metadata/${encodedName}`
    ];

    for (const url of candidateUrls) {
      try {
        const headers = state.token ? { 'Authorization': `Bearer ${state.token}` } : {};
        const res = await fetch(url, { headers });
        if (res.ok) {
          const meta = await res.json();
          if (meta && meta.thumbnail && typeof meta.thumbnail === 'string') {
            return meta.thumbnail;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  const Player = {
    currentTrack: null,
    activeLoadId: 0,
    currentLoadAbortController: null,
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    isLoading: false,
    isExpanded: false,
    isSeeking: false,
    shuffle: false,
    repeat: 'off', // 'off' | 'all' | 'one'
    repeatAB: {
      enabled: false,
      pointA: null,
      pointB: null
    },
    playbackRates: [0.75, 1.0, 1.25, 1.5, 2.0],
    speedIndex: 1,
    volume: 1.0,
    crossfadeSeconds: parseInt(localStorage.getItem('trove_crossfade_sec') || '0', 10),
    _isCrossfading: false,
    sleepTimerRemaining: null,
    sleepTimerMode: 'off',
    sleepTimerInterval: null,
    savedStartTime: 0,
    blobCache: new Map(),
    thumbnailCache: new Map(),
    _isSwitchingTrack: false,
    _lastPositionSyncAt: 0,
    _lastMediaMetaKey: '',
    _mediaHandlersRegistered: false,
    elements: {},

    setMediaCache(path, entry) {
      if (this.blobCache.has(path)) {
        this.blobCache.delete(path);
      }

      const maxBlobs = window.Trove?.utils?.getDeviceMaxMediaCache ? window.Trove.utils.getDeviceMaxMediaCache() : MAX_MEDIA_CACHE;
      while (this.blobCache.size >= maxBlobs) {
        const oldestKey = this.blobCache.keys().next().value;
        const oldEntry = this.blobCache.get(oldestKey);
        if (oldEntry && oldEntry.url) {
          try {
            URL.revokeObjectURL(oldEntry.url);
          } catch (e) {}
        }
        this.blobCache.delete(oldestKey);
      }

      this.blobCache.set(path, entry);
    },

    getActiveElement() {
      if (!this.currentTrack) return this.elements.playerAudio;
      return this.currentTrack.category === 'video' ? this.elements.playerVideo : this.elements.playerAudio;
    },

    getInactiveElement() {
      if (!this.currentTrack) return this.elements.playerVideo;
      return this.currentTrack.category === 'video' ? this.elements.playerAudio : this.elements.playerVideo;
    },

    updateQueue(clickedItem = null) {
      if (clickedItem && this.queue && this.queue.length > 0) {
        const existingIdx = this.queue.findIndex(i => i.path === clickedItem.path);
        if (existingIdx !== -1) {
          this.currentIndex = existingIdx;
          this.updateQueueCounter();
          return;
        }
      }

      if (!this.isCustomContextActive) {
        let playable = [];
        if (window.Trove.explorer && typeof window.Trove.explorer.getDisplayItems === 'function') {
          const displayItems = window.Trove.explorer.getDisplayItems();
          playable = displayItems.filter(i => !i.isDir && (i.category === 'music' || i.category === 'video'));
        }
        if (playable.length === 0) {
          const state = window.Trove.state || {};
          playable = (state.allItems || []).filter(i => !i.isDir && (i.category === 'music' || i.category === 'video'));
        }
        this.queue = playable;
      }

      if (clickedItem) {
        this.currentIndex = this.queue.findIndex(i => i.path === clickedItem.path);
        if (this.currentIndex === -1) {
          const state = window.Trove.state || {};
          this.queue = (state.allItems || []).filter(i => !i.isDir && (i.category === 'music' || i.category === 'video'));
          this.currentIndex = this.queue.findIndex(i => i.path === clickedItem.path);
        }
      }
      this.updateQueueCounter();
    },

    setCustomContext(items, startIndex = 0) {
      this.isCustomContextActive = true;
      this.queue = Array.isArray(items) ? items : [];
      this.currentIndex = startIndex >= 0 && startIndex < this.queue.length ? startIndex : 0;
      this.updateQueueCounter();
      if (this.queue.length > 0) {
        this.playTrack(this.queue[this.currentIndex]);
      }
    },

    setCustomQueue(newQueue, startIndex = 0) {
      this.setCustomContext(newQueue, startIndex);
    },

    updateQueueCounter() {
      if (!this.elements.activeQueueCounter) return;
      const playlists = window.Trove.playlists;
      const userQueue = (playlists && typeof playlists.getQueue === 'function') ? playlists.getQueue() : [];
      let label = 'Queue empty';
      if (userQueue.length > 0) {
        label = `${userQueue.length} in queue`;
      } else if (this.queue.length > 0 && this.currentIndex >= 0) {
        label = `${this.currentIndex + 1} / ${this.queue.length} in folder`;
      }
      this.elements.activeQueueCounter.innerText = label;
      const btnQueue = document.getElementById('btn-queue-toggle');
      if (btnQueue) {
        btnQueue.title = `Queue: ${label} (Click to open list)`;
      }
    },

    recordMetricsPlay(item, duration = 0) {
      if (!item || !item.path) return;
      try {
        const config = window.APP_CONFIG || {};
        const storage = config.storage || {};
        const endpoint = (config.getWorkerEndpoint ? config.getWorkerEndpoint('/metrics/play') : null) ||
          (localStorage.getItem(storage.workerMetricsUrlKey) ? localStorage.getItem(storage.workerMetricsUrlKey).replace(/\/+$/, '') + '/play' : null);
        const workerToken = config.getWorkerToken
          ? config.getWorkerToken()
          : (localStorage.getItem(storage.workerTokenKey || 'trove_worker_token') || '').trim();
        if (!endpoint || !workerToken) return;

        const headers = config.getWorkerAuthHeaders
          ? config.getWorkerAuthHeaders({ 'Content-Type': 'application/json' })
          : {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${workerToken}`,
              'X-API-Key': workerToken
            };

        fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            path: item.path,
            title: item.name || '',
            artist: item.parentDir || '',
            duration: Math.round(duration || item.duration || 0)
          })
        }).catch(() => {});
      } catch (_) {}
    },

    recordMetricsComplete(item, secondsListened = 0) {
      if (!item || !item.path) return;
      try {
        const config = window.APP_CONFIG || {};
        const storage = config.storage || {};
        const endpoint = (config.getWorkerEndpoint ? config.getWorkerEndpoint('/metrics/complete') : null) ||
          (localStorage.getItem(storage.workerMetricsUrlKey) ? localStorage.getItem(storage.workerMetricsUrlKey).replace(/\/+$/, '') + '/complete' : null);
        const workerToken = config.getWorkerToken
          ? config.getWorkerToken()
          : (localStorage.getItem(storage.workerTokenKey || 'trove_worker_token') || '').trim();
        if (!endpoint || !workerToken) return;

        const headers = config.getWorkerAuthHeaders
          ? config.getWorkerAuthHeaders({ 'Content-Type': 'application/json' })
          : {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${workerToken}`,
              'X-API-Key': workerToken
            };

        fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            path: item.path,
            secondsListened: Math.round(secondsListened)
          })
        }).catch(() => {});
      } catch (_) {}
    },

    async getCoverThumbnail(item) {
      if (!item) return null;
      if (this.thumbnailCache.has(item.path)) {
        return this.thumbnailCache.get(item.path);
      }

      try {
        const idbBlob = await getThumbnailBlobFromIDB(item.path);
        if (idbBlob) {
          const thumbUrl = URL.createObjectURL(idbBlob);
          this.thumbnailCache.set(item.path, thumbUrl);
          return thumbUrl;
        }
      } catch (_) {}

      // 1. Try dedicated cover in covers/ folder (Fastest, ~30KB)
      try {
        const dedicatedCover = await getDedicatedCover(item);
        if (dedicatedCover) {
          this.thumbnailCache.set(item.path, dedicatedCover);
          return dedicatedCover;
        }
      } catch (_) {}

      // 2. Try sidecar metadata JSON (metadata/<name>.json)
      try {
        const sidecarThumb = await getSidecarThumbnail(item);
        if (sidecarThumb) {
          this.thumbnailCache.set(item.path, sidecarThumb);
          return sidecarThumb;
        }
      } catch (_) {}

      return null;
    },

    async extractThumbnail(blob, item) {
      if (this.thumbnailCache.has(item.path)) {
        return this.thumbnailCache.get(item.path);
      }

      try {
        const idbBlob = await getThumbnailBlobFromIDB(item.path);
        if (idbBlob) {
          const thumbUrl = URL.createObjectURL(idbBlob);
          this.thumbnailCache.set(item.path, thumbUrl);
          return thumbUrl;
        }
      } catch (_) {}

      // Check dedicated covers first before parsing large blob
      try {
        const dedicatedCover = await getDedicatedCover(item);
        if (dedicatedCover) {
          this.thumbnailCache.set(item.path, dedicatedCover);
          return dedicatedCover;
        }
      } catch (_) {}

      if (item.category === 'music' && window.jsmediatags) {
        try {
          const thumbBlob = await new Promise((resolve) => {
            window.jsmediatags.read(blob, {
              onSuccess: (tag) => {
                const picture = tag.tags?.picture;
                if (picture && picture.data && picture.data.length > 0) {
                  try {
                    const byteArray = new Uint8Array(picture.data);
                    const mimeType = picture.format || 'image/jpeg';
                    const imgBlob = new Blob([byteArray], { type: mimeType });
                    resolve(imgBlob);
                    return;
                  } catch (e) {
                    console.warn('Error creating picture blob:', e);
                  }
                }
                resolve(null);
              },
              onError: () => resolve(null)
            });
          });

          if (thumbBlob) {
            const thumbUrl = URL.createObjectURL(thumbBlob);
            this.thumbnailCache.set(item.path, thumbUrl);
            saveThumbnailBlobToIDB(item.path, thumbBlob);
            return thumbUrl;
          }
        } catch (e) {
          console.warn('jsmediatags extraction failed:', e);
        }
      }

      try {
        const sidecarThumb = await getSidecarThumbnail(item);
        if (sidecarThumb) {
          this.thumbnailCache.set(item.path, sidecarThumb);
          return sidecarThumb;
        }
      } catch (e) {}

      return null;
    },

    resetArtworkToBase(item) {
      const isVideo = item && item.category === 'video';
      if (this.elements.expandedCoverImg) {
        this.elements.expandedCoverImg.classList.add('hidden');
        this.elements.expandedCoverImg.style.transition = 'none';
        this.elements.expandedCoverImg.style.opacity = '0';
        this.elements.expandedCoverImg.removeAttribute('src');
      }
      if (this.elements.expandedCoverFallback) {
        this.elements.expandedCoverFallback.classList.remove('hidden');
        this.elements.expandedCoverFallback.style.transition = 'none';
        this.elements.expandedCoverFallback.style.opacity = '1';
        const liveExpandedIcon = document.getElementById('expanded-cover-icon');
        if (liveExpandedIcon) {
          liveExpandedIcon.setAttribute('data-lucide', isVideo ? 'video' : 'music');
          refreshLucide(this.elements.expandedCoverFallback);
        }
      }
      if (this.elements.expandedCoverArt) {
        this.elements.expandedCoverArt.style.transition = '';
        this.elements.expandedCoverArt.style.transform = '';
        this.elements.expandedCoverArt.style.opacity = '';
      }
      if (this.elements.barThumbImg) {
        this.elements.barThumbImg.classList.add('hidden');
        this.elements.barThumbImg.removeAttribute('src');
      }
      const liveBarIcon = document.getElementById('bar-type-icon');
      if (liveBarIcon) {
        liveBarIcon.classList.remove('hidden');
        liveBarIcon.setAttribute('data-lucide', isVideo ? 'video' : 'music');
        refreshLucide(liveBarIcon.parentElement);
      }
    },

    updateThumbnailUI(thumbUrl, item) {
      if (!item || !this.currentTrack || this.currentTrack.path !== item.path) return;
      const isVideo = item.category === 'video';

      if (thumbUrl && !isVideo) {
        const img = new Image();
        img.onload = () => {
          if (!this.currentTrack || this.currentTrack.path !== item.path) return;
          const coverImg = this.elements.expandedCoverImg;
          const fallback = this.elements.expandedCoverFallback;

          if (coverImg) {
            coverImg.src = thumbUrl;
            coverImg.classList.remove('hidden');
            coverImg.style.transition = 'opacity 0.2s ease-out';
            coverImg.style.opacity = '1';
            if (fallback) fallback.classList.add('hidden');
          }

          if (this.elements.barThumbImg) {
            this.elements.barThumbImg.src = thumbUrl;
            this.elements.barThumbImg.classList.remove('hidden');
            if (this.elements.barTypeIcon) this.elements.barTypeIcon.classList.add('hidden');
          }
        };
        img.src = thumbUrl;
      } else if (!thumbUrl) {
        this.resetArtworkToBase(item);
      }

      if (thumbUrl && this.currentTrack && this.currentTrack.path === item.path) {
        this.updateMediaSession(thumbUrl);
      }
    },

    async getMediaBlobAndUrl(item, onProgress = null, signal = null) {
      if (this.blobCache.has(item.path)) {
        return this.blobCache.get(item.path);
      }

      const cachedBlob = await getMediaFromIDB(item.path);
      if (cachedBlob) {
        const mimeType = item.category === 'music' ? 'audio/mpeg' : 'video/mp4';
        const typedBlob = cachedBlob.type ? cachedBlob : new Blob([cachedBlob], { type: mimeType });
        const blobUrl = URL.createObjectURL(typedBlob);
        const entry = { blob: typedBlob, url: blobUrl };
        this.setMediaCache(item.path, entry);
        return entry;
      }

      const encodedPath = item.path.split('/').map(seg => encodeURIComponent(seg)).join('/');
      const candidateUrls = [
        `https://huggingface.co/buckets/${repo.id}/resolve/${encodedPath}`,
        `https://huggingface.co/buckets/${repo.id}/raw/${encodedPath}`,
        `${api.bucketsBase}/${repo.id}/raw/${encodedPath}`,
        `${api.bucketsBase}/${repo.id}/resolve/${encodedPath}`,
        `https://huggingface.co/api/buckets/${repo.id}/raw/${encodedPath}`,
        `https://huggingface.co/datasets/${repo.id}/resolve/main/${encodedPath}`,
        `https://huggingface.co/datasets/${repo.id}/raw/main/${encodedPath}`,
        `${api.datasetsBase}/${repo.id}/resolve/main/${encodedPath}`
      ];

      const state = window.Trove.state || {};
      let lastErr = null;
      for (const url of candidateUrls) {
        if (signal && signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        try {
          const fetchOptions = {
            headers: {
              'Authorization': `Bearer ${state.token}`
            }
          };
          if (signal) fetchOptions.signal = signal;

          const res = await fetch(url, fetchOptions);
          if (res.ok) {
            const contentLength = parseInt(res.headers.get('content-length') || '', 10) || item.size || 0;
            let typedBlob;

            if (res.body && typeof res.body.getReader === 'function') {
              const reader = res.body.getReader();
              let received = 0;
              const chunks = [];
              if (typeof onProgress === 'function') {
                onProgress(0, contentLength);
              }

              while (true) {
                if (signal && signal.aborted) {
                  try { await reader.cancel(); } catch (_) {}
                  throw new DOMException('Aborted', 'AbortError');
                }
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                received += value.length;
                if (typeof onProgress === 'function') {
                  onProgress(received, contentLength);
                }
              }

              const mimeType = item.category === 'music' ? 'audio/mpeg' : 'video/mp4';
              typedBlob = new Blob(chunks, { type: mimeType });
            } else {
              if (typeof onProgress === 'function') {
                onProgress(0, contentLength);
              }
              const blob = await res.blob();
              if (typeof onProgress === 'function') {
                onProgress(blob.size || contentLength, contentLength || blob.size);
              }
              const mimeType = item.category === 'music' ? 'audio/mpeg' : 'video/mp4';
              typedBlob = blob.type ? blob : new Blob([blob], { type: mimeType });
            }

            const blobUrl = URL.createObjectURL(typedBlob);
            const entry = { blob: typedBlob, url: blobUrl };
            this.setMediaCache(item.path, entry);
            saveMediaToIDB(item.path, typedBlob);
            return entry;
          }
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          lastErr = e;
        }
      }
      throw lastErr || new Error('Failed to load media file from bucket.');
    },

    async playTrack(item, startAtSeconds = 0) {
      if (!item || item.isDir) return;

      // Abort any prior in-flight track loading
      if (this.currentLoadAbortController) {
        try {
          this.currentLoadAbortController.abort();
        } catch (_) {}
        this.currentLoadAbortController = null;
      }
      const abortController = new AbortController();
      this.currentLoadAbortController = abortController;
      const myLoadId = ++this.activeLoadId;

      this._isSwitchingTrack = true;
      try {
        const activeEl = this.getActiveElement();
        if (activeEl) {
          activeEl.pause();
          activeEl.currentTime = 0;
          if (activeEl.getAttribute('src')) {
            activeEl.removeAttribute('src');
            activeEl.load();
          }
        }
        const inactiveEl = this.getInactiveElement();
        if (inactiveEl && inactiveEl.getAttribute('src')) {
          inactiveEl.pause();
          inactiveEl.currentTime = 0;
          inactiveEl.removeAttribute('src');
          inactiveEl.load();
        }
      } finally {
        this._isSwitchingTrack = false;
      }

      this.isPlaying = false;
      this.currentTrack = item;
      this.savedStartTime = startAtSeconds || 0;
      this._lastMediaMetaKey = '';
      this.updateQueue(item);

      // Immediately switch artwork to base fallback with smooth transition
      this.resetArtworkToBase(item);

      if (this.elements.barProgressSlider) this.elements.barProgressSlider.value = 0;
      if (this.elements.expandedProgressSlider) this.elements.expandedProgressSlider.value = 0;
      if (this.elements.barTimeCurrent) this.elements.barTimeCurrent.innerText = formatTime(startAtSeconds);
      if (this.elements.expandedTimeCurrent) this.elements.expandedTimeCurrent.innerText = formatTime(startAtSeconds);
      if (this.elements.barTimeDuration) this.elements.barTimeDuration.innerText = '--:--';
      if (this.elements.expandedTimeDuration) this.elements.expandedTimeDuration.innerText = '--:--';

      if (this.elements.barTrackTitle) this.elements.barTrackTitle.innerText = item.name;
      if (this.elements.barTrackExt) this.elements.barTrackExt.innerText = item.label || 'MEDIA';
      if (this.elements.expandedTrackTitle) this.elements.expandedTrackTitle.innerText = item.name;
      if (this.elements.expandedTrackMeta) {
        this.elements.expandedTrackMeta.innerText = `${item.label} • ${formatBytes(item.size)} • ${item.parentDir || 'Root'}`;
      }
      if (this.elements.expandedSubtitle) {
        this.elements.expandedSubtitle.innerText = `${repo.id} / ${item.parentDir || 'Vault'}`;
      }

      const cachedThumb = this.thumbnailCache.get(item.path) || null;
      if (cachedThumb) {
        this.updateThumbnailUI(cachedThumb, item);
      }

      const isVideo = item.category === 'video';
      if (isVideo) {
        if (this.elements.stageVideo) this.elements.stageVideo.classList.remove('hidden');
        if (this.elements.stageMusic) this.elements.stageMusic.classList.add('hidden');
        if (this.elements.btnPipToggle) this.elements.btnPipToggle.classList.remove('hidden');
      } else {
        if (this.elements.stageVideo) this.elements.stageVideo.classList.add('hidden');
        if (this.elements.stageMusic) this.elements.stageMusic.classList.remove('hidden');
        if (this.elements.btnPipToggle) this.elements.btnPipToggle.classList.add('hidden');
      }

      this.clearRepeatAB(false);
      this.showBottomBar();
      // Reset any previous download bar so standard scrubber shows while checking cache
      this.setDownloadProgress(false);
      this.setLoading(true);

      if (window.Trove.explorer && typeof window.Trove.explorer.updateActiveTrackHighlight === 'function') {
        window.Trove.explorer.updateActiveTrackHighlight(item);
      }

      let deferLoadingClear = false;

      try {
        let thumbUrl = this.thumbnailCache.get(item.path);
        if (!thumbUrl) {
          thumbUrl = await this.getCoverThumbnail(item);
        }
        if (!thumbUrl && navigator.onLine !== false) {
          thumbUrl = await getSidecarThumbnail(item);
          if (thumbUrl) {
            this.thumbnailCache.set(item.path, thumbUrl);
          }
        }
        if (thumbUrl && this.currentTrack && this.currentTrack.path === item.path) {
          this.updateThumbnailUI(thumbUrl, item);
        }

        const targetEl = this.getActiveElement();
        targetEl.playbackRate = this.playbackRates[this.speedIndex];
        if (this._isCrossfading) {
          const baseVol = this.volume;
          targetEl.volume = 0;
          const fadeInDurationMs = 1200;
          const startFadeIn = Date.now();
          const inInterval = setInterval(() => {
            const elapsed = Date.now() - startFadeIn;
            const progress = Math.min(1, elapsed / fadeInDurationMs);
            targetEl.volume = Math.min(baseVol, baseVol * progress);
            if (progress >= 1) {
              clearInterval(inInterval);
              targetEl.volume = baseVol;
              this._isCrossfading = false;
            }
          }, 50);
        } else {
          targetEl.volume = this.volume;
        }
        this.updateFavoriteUI(item.path);

        if (window.Trove.equalizer) {
          window.Trove.equalizer.initAudioContext();
          await window.Trove.equalizer.resume();
        }

        const finalizePlaybackMeta = () => {
          this.updateMediaSession(thumbUrl || this.thumbnailCache.get(item.path) || null);
          this.syncMediaSessionPosition(targetEl, true);
          if (window.Trove.lyrics && typeof window.Trove.lyrics.onTrackChanged === 'function') {
            window.Trove.lyrics.onTrackChanged(item);
          }
          if (window.Trove.store) {
            window.Trove.store.addRecentTrack(item, startAtSeconds, targetEl.duration || 0);
          }
          this.savePlaybackState();
          this.recordMetricsPlay(item, targetEl.duration || 0);
        };

        // 1. Check if media is already in memory cache or IndexedDB
        let cachedMedia = this.blobCache.get(item.path);
        if (!cachedMedia) {
          const idbBlob = await getMediaFromIDB(item.path);
          if (idbBlob) {
            const mimeType = item.category === 'music' ? 'audio/mpeg' : 'video/mp4';
            const typedBlob = idbBlob.type ? idbBlob : new Blob([idbBlob], { type: mimeType });
            cachedMedia = { blob: typedBlob, url: URL.createObjectURL(typedBlob) };
            this.setMediaCache(item.path, cachedMedia);
          }
        }

        if (cachedMedia) {
          // Track is fully cached: Instant 0ms playback (works 100% offline too)
          this.setDownloadProgress(false);
          targetEl.src = cachedMedia.url;
          if (startAtSeconds > 0) {
            targetEl.currentTime = startAtSeconds;
            this.savedStartTime = 0;
          }
          await targetEl.play();
          if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
          this.isLoading = false;
          this.isPlaying = true;
          this.updatePlayStateUI();
          finalizePlaybackMeta();
          return;
        }

        if (navigator.onLine === false) {
          if (window.Trove.utils?.showToast) {
            window.Trove.utils.showToast('Offline: This track is not cached yet.');
          }
          this.isPlaying = false;
          this.setLoading(false);
          return;
        }

        // 2. Track is uncached: Progressive stream via SW Range proxy with instant start at ~10%
        const state = window.Trove.state || {};
        const encodedPath = item.path.split('/').map(seg => encodeURIComponent(seg)).join('/');
        const candidateUrl = `https://huggingface.co/buckets/${repo.id}/resolve/${encodedPath}`;
        const hasSw = !!('serviceWorker' in navigator);
        const streamUrl = hasSw
          ? `./?trove_stream=1&url=${encodeURIComponent(candidateUrl)}${state.token ? `&token=${encodeURIComponent(state.token)}` : ''}`
          : null;

        if (streamUrl) {
          deferLoadingClear = true;
          this.setDownloadProgress(true, 0, item.size || 0, item.path);
          targetEl.src = streamUrl;
          // Push initial metadata early so Android notification appears promptly
          this.updateMediaSession(thumbUrl || this.thumbnailCache.get(item.path) || null);

          let hasStartedPlay = false;
          let isPlaybackStarting = false;

          const startPlayback = async () => {
            if (hasStartedPlay || isPlaybackStarting || myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
            isPlaybackStarting = true;
            try {
              if (window.Trove.equalizer) {
                await window.Trove.equalizer.resume();
              }
              if (startAtSeconds > 0) {
                targetEl.currentTime = startAtSeconds;
                this.savedStartTime = 0;
              }
              await targetEl.play();
              if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
              hasStartedPlay = true;
              isPlaybackStarting = false;
              this.isLoading = false;
              this.isPlaying = true;
              if (this.elements.barLoadingBadge) this.elements.barLoadingBadge.classList.add('hidden');
              if (this.elements.videoLoadingOverlay) this.elements.videoLoadingOverlay.classList.add('hidden');
              this.updatePlayStateUI();
              finalizePlaybackMeta();
            } catch (playErr) {
              isPlaybackStarting = false;
              if (playErr.name === 'AbortError' || (playErr.message && playErr.message.includes('interrupted by a call to pause'))) return;
              console.warn('Playback initiation pending more stream buffer:', playErr);
            }
          };

          // Trigger as soon as the media engine has buffered initial decodable frames
          const onCanPlay = () => {
            if (!hasStartedPlay) startPlayback();
          };
          targetEl.addEventListener('canplay', onCanPlay, { once: true });
          targetEl.addEventListener('loadeddata', onCanPlay, { once: true });

          // If stream URL fails or is blocked, log warning; fullEntry will take over
          targetEl.addEventListener('error', (err) => {
            console.warn('Stream proxy media error, will use full blob:', err);
          }, { once: true });

          // Concurrently download full track in background to persist to IndexedDB
          const onDownloadProgress = (loaded, total) => {
            if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
            this.setDownloadProgress(true, loaded, total, item.path);
            // Start playing immediately once ~10% (or 200KB initial chunk) has arrived
            if (!hasStartedPlay && ((total > 0 && loaded / total >= 0.10) || loaded >= 200 * 1024)) {
              startPlayback();
            }
          };

          this.getMediaBlobAndUrl(item, onDownloadProgress, abortController.signal).then((fullEntry) => {
            if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
            this.setDownloadProgress(false);
            if (!hasStartedPlay || targetEl.error) {
              targetEl.src = fullEntry.url;
              startPlayback();
            }
            if (!thumbUrl && fullEntry?.blob) {
              this.extractThumbnail(fullEntry.blob, item).then(extracted => {
                if (extracted && this.currentTrack && this.currentTrack.path === item.path) {
                  this.updateThumbnailUI(extracted, item);
                }
              }).catch(() => {});
            }
          }).catch(err => {
            if (err.name === 'AbortError') return;
            console.warn('Background persistence skip:', err);
            if (myLoadId === this.activeLoadId && !hasStartedPlay) {
              this.setLoading(false);
              this.setDownloadProgress(false);
              if (window.Trove.utils?.showToast) {
                window.Trove.utils.showToast(`Unable to play: ${item.name}`);
              }
            }
          });

        } else {
          // 3. Fallback (if SW not active): Traditional full download before playing
          const onDownloadProgress = (loaded, total) => {
            if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
            this.setDownloadProgress(true, loaded, total, item.path);
          };

          const mediaEntry = await this.getMediaBlobAndUrl(item, onDownloadProgress, abortController.signal);
          if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;

          this.setDownloadProgress(false);
          targetEl.src = mediaEntry.url;
          if (startAtSeconds > 0) {
            targetEl.currentTime = startAtSeconds;
            this.savedStartTime = 0;
          }
          await targetEl.play();
          if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) return;
          this.isLoading = false;
          this.isPlaying = true;
          this.updatePlayStateUI();
          finalizePlaybackMeta();
        }
      } catch (err) {
        if (err.name === 'AbortError' || (err.message && (err.message.includes('interrupted by a call to pause') || err.message.includes('aborted')))) {
          // Benign abort
          return;
        }
        if (myLoadId !== this.activeLoadId || !this.currentTrack || this.currentTrack.path !== item.path) {
          // A newer track took over; ignore discarded track failure
          return;
        }
        console.error('Playback failed:', err);
        if (window.Trove.utils?.showToast) {
          window.Trove.utils.showToast(`Unable to play: ${item.name}`);
        }
        this.isPlaying = false;
        this.isLoading = false;
        this.updatePlayStateUI();
      } finally {
        if (myLoadId === this.activeLoadId && !deferLoadingClear) {
          this.setLoading(false);
          this.setDownloadProgress(false);
        }
      }
    },

    setLoading(loading) {
      this.isLoading = loading;
      if (loading) {
        if (this.elements.barLoadingBadge) this.elements.barLoadingBadge.classList.remove('hidden');
        if (this.elements.btnPlayPause) {
          this.elements.btnPlayPause.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin text-current"></i>';
          refreshLucide(this.elements.btnPlayPause);
        }
        if (this.elements.btnExpandedPlay) {
          this.elements.btnExpandedPlay.innerHTML = '<i data-lucide="loader-2" class="w-7 h-7 animate-spin text-current"></i>';
          refreshLucide(this.elements.btnExpandedPlay);
        }
        if (this.elements.videoLoadingOverlay) this.elements.videoLoadingOverlay.classList.remove('hidden');
      } else {
        if (this.elements.barLoadingBadge) this.elements.barLoadingBadge.classList.add('hidden');
        if (this.elements.videoLoadingOverlay) this.elements.videoLoadingOverlay.classList.add('hidden');
        this.setDownloadProgress(false);
        this.updatePlayStateUI();
      }
    },

    setDownloadProgress(active, loaded = 0, total = 0, trackOrPath = null) {
      const trackPath = typeof trackOrPath === 'string' ? trackOrPath : trackOrPath?.path;
      if (active) {
        // Guard: if trackPath is specified and does not match the active currentTrack, NEVER hijack the UI!
        if (trackPath && this.currentTrack && this.currentTrack.path !== trackPath) {
          return;
        }

        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : (loaded > 0 ? 50 : 0);
        const pctText = `${pct}%`;

        if (this.elements.barDownloadBadge) {
          this.elements.barDownloadBadge.classList.remove('hidden');
        }
        if (this.elements.barDownloadPct) {
          this.elements.barDownloadPct.innerText = pctText;
        }

        if (this.elements.expandedDownloadBadge) {
          this.elements.expandedDownloadBadge.classList.remove('hidden');
        }
        if (this.elements.expandedDownloadPct) {
          this.elements.expandedDownloadPct.innerText = pctText;
        }
      } else {
        if (trackPath && this.currentTrack && this.currentTrack.path !== trackPath) {
          return;
        }

        if (this.elements.barDownloadBadge) {
          this.elements.barDownloadBadge.classList.add('hidden');
        }
        if (this.elements.barDownloadPct) {
          this.elements.barDownloadPct.innerText = '0%';
        }

        if (this.elements.expandedDownloadBadge) {
          this.elements.expandedDownloadBadge.classList.add('hidden');
        }
        if (this.elements.expandedDownloadPct) {
          this.elements.expandedDownloadPct.innerText = '0%';
        }
      }
    },

    toggleRepeatAB() {
      if (!this.currentTrack) return;
      const el = this.getActiveElement();
      if (!el) return;

      if (this.repeatAB.pointA === null) {
        this.setRepeatAPoint();
      } else if (this.repeatAB.pointB === null) {
        this.setRepeatBPoint();
      } else {
        this.clearRepeatAB();
      }
    },

    setRepeatAPoint(time = null) {
      if (!this.currentTrack) return;
      const el = this.getActiveElement();
      const cur = time !== null ? time : (el ? (el.currentTime || 0) : 0);

      this.repeatAB.pointA = cur;
      this.repeatAB.pointB = null;
      this.repeatAB.enabled = false;
      this.updateRepeatABUI();

      const toast = window.Trove?.utils?.showToast;
      if (toast) toast(`Point A set at ${formatTime(cur)}. Click A-B again to set Point B.`);
    },

    setRepeatBPoint(time = null) {
      if (!this.currentTrack) return;
      const el = this.getActiveElement();
      let cur = time !== null ? time : (el ? (el.currentTime || 0) : 0);

      if (this.repeatAB.pointA === null) {
        this.setRepeatAPoint(cur);
        return;
      }

      if (cur < this.repeatAB.pointA) {
        const tmp = this.repeatAB.pointA;
        this.repeatAB.pointA = cur;
        cur = tmp;
      } else if (Math.abs(cur - this.repeatAB.pointA) < 0.5) {
        const dur = (el && el.duration) || 0;
        cur = dur > this.repeatAB.pointA + 2 ? this.repeatAB.pointA + 2 : this.repeatAB.pointA + 1;
      }

      this.repeatAB.pointB = cur;
      this.repeatAB.enabled = true;

      if (el) {
        if (el.currentTime > this.repeatAB.pointB || el.currentTime < this.repeatAB.pointA) {
          el.currentTime = this.repeatAB.pointA;
        }
      }

      this.updateRepeatABUI();

      const toast = window.Trove?.utils?.showToast;
      if (toast) toast(`Looping: ${formatTime(this.repeatAB.pointA)} ⇄ ${formatTime(this.repeatAB.pointB)}`);
    },

    clearRepeatAB(notify = true) {
      this.repeatAB.pointA = null;
      this.repeatAB.pointB = null;
      this.repeatAB.enabled = false;
      this.updateRepeatABUI();

      if (notify) {
        const toast = window.Trove?.utils?.showToast;
        if (toast) toast('Repeat A-B cleared');
      }
    },

    updateRepeatABUI() {
      const { pointA, pointB } = this.repeatAB;
      const el = this.getActiveElement();
      const dur = (el && el.duration) || 0;

      if (this.elements.repeatAbLabel) {
        if (pointA === null) {
          this.elements.repeatAbLabel.innerText = 'A-B';
        } else if (pointB === null) {
          this.elements.repeatAbLabel.innerText = `A: ${formatTime(pointA)} → B?`;
        } else {
          this.elements.repeatAbLabel.innerText = `A: ${formatTime(pointA)} ⇄ B: ${formatTime(pointB)}`;
        }
      }

      if (this.elements.btnRepeatAb) {
        if (pointA === null) {
          this.elements.btnRepeatAb.className = 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-semibold transition-all border border-almond-cream/80 dark:border-[#2b3240] bg-white/70 dark:bg-[#1a1e27] text-stone-brown/80 dark:text-[#9aa4b2] hover:text-black dark:hover:text-white hover:border-jet-black/30 dark:hover:border-[#c6ac8f]/40 shadow-sm cursor-pointer';
          this.elements.btnRepeatAb.title = 'Repeat A-B: Click to loop a section (Hotkeys: [ to set A, ] to set B, \\ to clear)';
        } else if (pointB === null) {
          this.elements.btnRepeatAb.className = 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold transition-all border border-amber-500/60 bg-amber-500/15 text-amber-800 dark:text-amber-300 shadow-sm cursor-pointer animate-pulse';
          this.elements.btnRepeatAb.title = 'Point A set! Play or seek to end of loop and click to set Point B.';
        } else {
          this.elements.btnRepeatAb.className = 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-bold transition-all border border-emerald-500/60 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 shadow-sm cursor-pointer';
          this.elements.btnRepeatAb.title = `Looping ${formatTime(pointA)} to ${formatTime(pointB)}. Click to clear.`;
        }
      }

      if (this.elements.btnRepeatAbClear) {
        if (pointA !== null) {
          this.elements.btnRepeatAbClear.classList.remove('hidden');
        } else {
          this.elements.btnRepeatAbClear.classList.add('hidden');
        }
      }

      if (this.elements.expandedAbMarkerA) {
        if (dur > 0 && pointA !== null) {
          const pctA = Math.max(0, Math.min(100, (pointA / dur) * 100));
          this.elements.expandedAbMarkerA.style.left = `${pctA}%`;
          this.elements.expandedAbMarkerA.classList.remove('hidden');
        } else {
          this.elements.expandedAbMarkerA.classList.add('hidden');
        }
      }

      if (this.elements.expandedAbMarkerB) {
        if (dur > 0 && pointB !== null) {
          const pctB = Math.max(0, Math.min(100, (pointB / dur) * 100));
          this.elements.expandedAbMarkerB.style.left = `${pctB}%`;
          this.elements.expandedAbMarkerB.classList.remove('hidden');
        } else {
          this.elements.expandedAbMarkerB.classList.add('hidden');
        }
      }

      if (this.elements.expandedAbHighlight) {
        if (dur > 0 && pointA !== null && pointB !== null) {
          const pctA = Math.max(0, Math.min(100, (pointA / dur) * 100));
          const pctB = Math.max(0, Math.min(100, (pointB / dur) * 100));
          this.elements.expandedAbHighlight.style.left = `${pctA}%`;
          this.elements.expandedAbHighlight.style.width = `${Math.max(0, pctB - pctA)}%`;
          this.elements.expandedAbHighlight.classList.remove('hidden');
        } else {
          this.elements.expandedAbHighlight.classList.add('hidden');
        }
      }

      refreshLucide(this.elements.btnRepeatAb);
    },

    async upgradeStreamToBlobIfReady(el) {
      if (!el || !this.currentTrack) return false;
      const src = el.getAttribute('src') || '';
      if (!src.includes('trove_stream=1')) return false;
      const cached = this.blobCache.get(this.currentTrack.path);
      if (!cached || !cached.url) return false;
      const savedTime = isFinite(el.currentTime) ? el.currentTime : (this.savedStartTime || 0);
      this._isSwitchingTrack = true;
      try {
        el.src = cached.url;
        if (savedTime > 0) {
          el.currentTime = savedTime;
        }
      } finally {
        this._isSwitchingTrack = false;
      }
      return true;
    },

    async togglePlayPause() {
      if (!this.currentTrack) {
        if (this.queue.length > 0) {
          return this.playTrack(this.queue[0]);
        }
        return;
      }

      const activeEl = this.getActiveElement();
      const src = activeEl ? (activeEl.getAttribute('src') || '') : '';
      if (!activeEl || !src || activeEl.paused) {
        return this.resume();
      } else {
        return this.pause();
      }
    },

    async resume() {
      if (!this.currentTrack) {
        if (this.queue.length > 0) {
          return this.playTrack(this.queue[0]);
        }
        return;
      }

      const activeEl = this.getActiveElement();
      if (!activeEl) return;

      const currentSrc = activeEl.getAttribute('src') || '';
      if (!currentSrc || activeEl.error) {
        return this.playTrack(this.currentTrack, this.savedStartTime || activeEl.currentTime || 0);
      }

      // If downloaded to memory while streaming over network proxy, switch cleanly to cached blob
      await this.upgradeStreamToBlobIfReady(activeEl);

      if (window.Trove.equalizer) {
        window.Trove.equalizer.initAudioContext();
        await window.Trove.equalizer.resume();
      }

      if (activeEl.paused) {
        try {
          await activeEl.play();
          this.isLoading = false;
          this.isPlaying = true;
          this.updatePlayStateUI();
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
          this.syncMediaSessionPosition(activeEl, true);
          this.savePlaybackState();
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          console.warn('Resume failed, attempting track reload:', err);
          return this.playTrack(this.currentTrack, activeEl.currentTime || this.savedStartTime || 0);
        }
      } else {
        this.isPlaying = true;
        this.isLoading = false;
        this.updatePlayStateUI();
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'playing';
        }
      }
    },

    pause() {
      const activeEl = this.getActiveElement();
      if (activeEl && !activeEl.paused) {
        activeEl.pause();
      }
      this.isPlaying = false;
      this.isLoading = false;
      this.updatePlayStateUI();
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
      this.syncMediaSessionPosition(activeEl, true);
      this.savePlaybackState();
    },

    playNext(isCrossfade = false) {
      if (!isCrossfade) {
        this._isCrossfading = false;
        const activeEl = this.getActiveElement();
        if (activeEl) activeEl.volume = this.volume;
      }

      // 1. Check if user explicitly queued tracks
      const playlists = window.Trove.playlists;
      if (playlists && typeof playlists.getNextQueuedTrack === 'function') {
        const nextQueued = playlists.getNextQueuedTrack();
        if (nextQueued) {
          this.playTrack(nextQueued);
          return;
        }
      }

      // 2. Otherwise follow the folder/context sequence
      if (this.queue.length === 0) return;

      if (this.repeat === 'one') {
        const activeEl = this.getActiveElement();
        activeEl.currentTime = 0;
        if (window.Trove.equalizer) {
          window.Trove.equalizer.resume();
        }
        activeEl.play().catch((err) => {
          if (err && err.name !== 'AbortError') console.error('Repeat play failed:', err);
        });
        return;
      }

      let nextIndex;
      if (this.shuffle) {
        nextIndex = Math.floor(Math.random() * this.queue.length);
      } else {
        nextIndex = this.currentIndex + 1;
        if (nextIndex >= this.queue.length) {
          if (this.repeat === 'all') {
            nextIndex = 0;
          } else {
            this.isPlaying = false;
            this.updatePlayStateUI();
            if ('mediaSession' in navigator) {
              navigator.mediaSession.playbackState = 'paused';
            }
            return;
          }
        }
      }

      this.playTrack(this.queue[nextIndex]);
    },

    playPrev(skipRewind = false) {
      if (this.queue.length === 0) return;

      const activeEl = this.getActiveElement();
      if (!skipRewind && activeEl && activeEl.currentTime > 3) {
        activeEl.currentTime = 0;
        this.syncMediaSessionPosition(activeEl, true);
        return;
      }

      let prevIndex = this.currentIndex - 1;
      if (prevIndex < 0) {
        prevIndex = this.repeat === 'all' ? this.queue.length - 1 : 0;
      }

      this.playTrack(this.queue[prevIndex]);
    },

    next() {
      this.playNext();
    },

    previous() {
      this.playPrev();
    },

    seekTo(seconds) {
      const activeEl = this.getActiveElement();
      if (activeEl && isFinite(activeEl.duration) && activeEl.duration > 0) {
        activeEl.currentTime = Math.max(0, Math.min(seconds, activeEl.duration));
        this.syncMediaSessionPosition(activeEl, true);
      }
    },

    seekDelta(delta) {
      const activeEl = this.getActiveElement();
      if (activeEl && isFinite(activeEl.duration) && activeEl.duration > 0) {
        activeEl.currentTime = Math.max(0, Math.min(activeEl.currentTime + delta, activeEl.duration));
        this.syncMediaSessionPosition(activeEl, true);
      }
    },

    updatePlayStateUI() {
      if (this.isLoading) return;

      const icon = this.isPlaying ? 'pause' : 'play';
      if (this.elements.btnPlayPause) {
        this.elements.btnPlayPause.innerHTML = `<i data-lucide="${icon}" class="w-4 h-4 ml-0.5 text-current"></i>`;
        refreshLucide(this.elements.btnPlayPause);
      }
      if (this.elements.btnExpandedPlay) {
        this.elements.btnExpandedPlay.innerHTML = `<i data-lucide="${icon}" class="w-7 h-7 ml-0.5 text-current"></i>`;
        refreshLucide(this.elements.btnExpandedPlay);
      }

      if (this.isPlaying) {
        if (this.elements.barPlayingIndicator) this.elements.barPlayingIndicator.classList.remove('hidden');
      } else {
        if (this.elements.barPlayingIndicator) this.elements.barPlayingIndicator.classList.add('hidden');
      }
    },

    showBottomBar() {
      if (!this.elements.bottomPlayBar) return;
      this.elements.bottomPlayBar.style.display = 'block';
      setTimeout(() => {
        this.elements.bottomPlayBar.classList.remove('translate-y-28', 'opacity-0', 'pointer-events-none');
        this.elements.bottomPlayBar.classList.add('translate-y-0', 'opacity-100', 'pointer-events-auto');
      }, 10);
      document.body.classList.add('pb-32', 'sm:pb-28');
      if (MotionAnim) MotionAnim.animateBottomBar(this.elements.bottomPlayBar);
    },

    expand(skipAnimation = false) {
      this.isExpanded = true;
      const mobileNavMenu = document.getElementById('mobile-nav-menu');
      const filterDropdownMenu = document.getElementById('filter-dropdown-menu');
      if (mobileNavMenu) mobileNavMenu.classList.add('hidden');
      if (filterDropdownMenu) filterDropdownMenu.classList.add('hidden');

      if (this.elements.expandedPlayer) {
        this.elements.expandedPlayer.style.display = 'flex';
        this.elements.expandedPlayer.classList.remove('translate-y-full');
        this.elements.expandedPlayer.classList.add('translate-y-0');
      }
      if (window.Trove.utils?.updateUrlParams) {
        window.Trove.utils.updateUrlParams({ player: 'expanded' });
      }
      this.savePlaybackState();
      if (!skipAnimation && MotionAnim) {
        MotionAnim.animateExpandedOpen(this.elements.expandedPlayer, this.elements.expandedCoverArt);
      }
    },

    minimize(skipAnimation = false) {
      this.isExpanded = false;
      if (window.Trove.utils?.updateUrlParams) {
        window.Trove.utils.updateUrlParams({ player: null, tab: null });
      }
      this.savePlaybackState();
      if (this.elements.volumePopover) this.elements.volumePopover.classList.add('hidden');
      if (window.Trove.equalizer) window.Trove.equalizer.hide();

      if (this.elements.expandedPlayer) {
        this.elements.expandedPlayer.style.transform = '';
        this.elements.expandedPlayer.style.opacity = '';
        this.elements.expandedPlayer.style.borderRadius = '';
      }

      if (skipAnimation) {
        if (this.elements.expandedPlayer) {
          this.elements.expandedPlayer.classList.remove('translate-y-0');
          this.elements.expandedPlayer.classList.add('translate-y-full');
          this.elements.expandedPlayer.style.display = 'none';
        }
        return;
      }

      if (MotionAnim) {
        MotionAnim.animateExpandedClose(this.elements.expandedPlayer, () => {
          if (this.elements.expandedPlayer) {
            this.elements.expandedPlayer.classList.remove('translate-y-0');
            this.elements.expandedPlayer.classList.add('translate-y-full');
            this.elements.expandedPlayer.style.display = 'none';
          }
        });
      } else if (this.elements.expandedPlayer) {
        this.elements.expandedPlayer.style.display = 'none';
      }
    },

    updateShuffleUI() {
      if (!this.elements.btnShuffle) return;
      if (this.shuffle) {
        this.elements.btnShuffle.classList.add('text-jet-black', 'dark:text-[#c6ac8f]', 'font-bold');
        this.elements.btnShuffle.classList.remove('text-stone-brown/50', 'dark:text-[#6b7688]');
        this.elements.btnShuffle.title = 'Shuffle On';
      } else {
        this.elements.btnShuffle.classList.remove('text-jet-black', 'dark:text-[#c6ac8f]', 'font-bold');
        this.elements.btnShuffle.classList.add('text-stone-brown/50', 'dark:text-[#6b7688]');
        this.elements.btnShuffle.title = 'Shuffle Off';
      }
    },

    updateRepeatUI() {
      if (!this.elements.btnRepeat) return;
      if (this.repeat === 'all') {
        this.elements.btnRepeat.setAttribute('title', 'Repeat All');
        this.elements.btnRepeat.classList.add('text-jet-black', 'dark:text-[#c6ac8f]', 'font-bold');
        this.elements.btnRepeat.classList.remove('text-stone-brown/50', 'dark:text-[#6b7688]');
        this.elements.btnRepeat.innerHTML = '<i data-lucide="repeat" class="w-5 h-5"></i>';
      } else if (this.repeat === 'one') {
        this.elements.btnRepeat.setAttribute('title', 'Repeat One');
        this.elements.btnRepeat.classList.add('text-jet-black', 'dark:text-[#c6ac8f]', 'font-bold');
        this.elements.btnRepeat.classList.remove('text-stone-brown/50', 'dark:text-[#6b7688]');
        this.elements.btnRepeat.innerHTML = '<i data-lucide="repeat-1" class="w-5 h-5"></i>';
      } else {
        this.elements.btnRepeat.setAttribute('title', 'Repeat Off');
        this.elements.btnRepeat.classList.remove('text-jet-black', 'dark:text-[#c6ac8f]', 'font-bold');
        this.elements.btnRepeat.classList.add('text-stone-brown/50', 'dark:text-[#6b7688]');
        this.elements.btnRepeat.innerHTML = '<i data-lucide="repeat" class="w-5 h-5"></i>';
      }
      refreshLucide(this.elements.btnRepeat);
    },

    toggleShuffle() {
      this.shuffle = !this.shuffle;
      this.updateShuffleUI();
      this.savePlaybackState();
    },

    toggleRepeat() {
      if (this.repeat === 'off') {
        this.repeat = 'all';
      } else if (this.repeat === 'all') {
        this.repeat = 'one';
      } else {
        this.repeat = 'off';
      }
      this.updateRepeatUI();
      this.savePlaybackState();
    },

    cycleSpeed() {
      this.speedIndex = (this.speedIndex + 1) % this.playbackRates.length;
      const rate = this.playbackRates[this.speedIndex];
      if (this.elements.btnSpeed) this.elements.btnSpeed.innerText = `${rate}x`;
      if (this.elements.playerAudio) this.elements.playerAudio.playbackRate = rate;
      if (this.elements.playerVideo) this.elements.playerVideo.playbackRate = rate;
      this.syncMediaSessionPosition(this.getActiveElement(), true);
      this.savePlaybackState();
    },

    registerMediaSessionHandlers() {
      if (!('mediaSession' in navigator) || this._mediaHandlersRegistered) return;
      this._mediaHandlersRegistered = true;

      try {
        navigator.mediaSession.setActionHandler('play', () => {
          this.resume();
        });
        navigator.mediaSession.setActionHandler('pause', () => {
          this.pause();
        });
        navigator.mediaSession.setActionHandler('stop', () => {
          this.pause();
        });
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          this.playPrev();
        });
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          this.playNext();
        });
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details && details.seekTime != null) {
            this.seekTo(details.seekTime);
          }
        });
        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
          this.seekDelta(-((details && details.seekOffset) || 10));
        });
        navigator.mediaSession.setActionHandler('seekforward', (details) => {
          this.seekDelta((details && details.seekOffset) || 10);
        });
      } catch (err) {}
    },

    syncMediaSessionPosition(el = null, force = false) {
      if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
      const now = Date.now();
      if (!force && (now - this._lastPositionSyncAt) < 5000) return;

      const activeEl = el || this.getActiveElement();
      if (!activeEl) return;

      const dur = activeEl.duration;
      const cur = activeEl.currentTime || 0;
      if (!isFinite(dur) || dur <= 0) return;

      this._lastPositionSyncAt = now;
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: activeEl.playbackRate || 1.0,
          position: Math.max(0, Math.min(cur, dur))
        });
      } catch (_) {}
    },

    updateMediaSession(thumbUrl = null) {
      if (!('mediaSession' in navigator) || !this.currentTrack) return;

      this.registerMediaSessionHandlers();

      const track = this.currentTrack;
      let cleanTitle = track.name.replace(/\.[a-zA-Z0-9]+$/, '');
      let cleanArtist = repo.id ? `Trove (${repo.id})` : 'Trove Vault';
      let cleanAlbum = track.parentDir || 'Trove Media Vault';

      if (cleanTitle.includes(' - ')) {
        const parts = cleanTitle.split(' - ');
        cleanArtist = parts[0].trim();
        cleanTitle = parts.slice(1).join(' - ').trim();
      }

      if (!thumbUrl && this.thumbnailCache.has(track.path)) {
        thumbUrl = this.thumbnailCache.get(track.path);
      }

      let resolvedThumb = thumbUrl;
      if (thumbUrl && !thumbUrl.startsWith('blob:') && !thumbUrl.startsWith('data:') && !thumbUrl.startsWith('http')) {
        try {
          resolvedThumb = new URL(thumbUrl, window.location.href).href;
        } catch (_) {}
      }

      // Include static local PWA icon as fallback artwork so lockscreen/notification stays crisp
      const fallbackIcon = new URL('./assets/icons/icon-512x512.png', window.location.href).href;
      const finalThumb = resolvedThumb || fallbackIcon;
      const thumbMime = finalThumb.includes('.png') ? 'image/png' : 'image/jpeg';

      const metaKey = `${cleanTitle}|${cleanArtist}|${cleanAlbum}|${finalThumb}`;
      if (metaKey !== this._lastMediaMetaKey) {
        this._lastMediaMetaKey = metaKey;
        const artworkList = finalThumb ? [
          { src: finalThumb, sizes: '512x512', type: thumbMime },
          { src: finalThumb, sizes: '384x384', type: thumbMime },
          { src: finalThumb, sizes: '256x256', type: thumbMime },
          { src: finalThumb, sizes: '192x192', type: thumbMime },
          { src: finalThumb, sizes: '128x128', type: thumbMime },
          { src: finalThumb, sizes: '96x96', type: thumbMime }
        ] : [];

        navigator.mediaSession.metadata = new MediaMetadata({
          title: cleanTitle,
          artist: cleanArtist,
          album: cleanAlbum,
          artwork: artworkList
        });
      }

      const activeEl = this.getActiveElement();
      const actuallyPlaying = !!(activeEl && !activeEl.paused && activeEl.getAttribute('src'));
      navigator.mediaSession.playbackState = (this.isPlaying || actuallyPlaying) ? 'playing' : 'paused';
    },

    savePlaybackState() {
      if (!this.currentTrack) return;
      try {
        const activeEl = this.getActiveElement();
        const currentTime = activeEl && activeEl.getAttribute('src') ? (activeEl.currentTime || 0) : (this.savedStartTime || 0);
        const duration = activeEl && isFinite(activeEl.duration) ? activeEl.duration : (this.currentTrack.duration || 0);

        const payload = {
          currentTrack: this.currentTrack,
          currentTime: currentTime,
          duration: duration,
          volume: this.volume ?? 1.0,
          speedIndex: this.speedIndex ?? 1,
          repeat: this.repeat || 'off',
          shuffle: this.shuffle || false,
          isExpanded: this.isExpanded || false,
          updatedAt: Date.now()
        };
        localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify(payload));
        if (window.Trove.store) {
          window.Trove.store.updateRecentTrackPosition(this.currentTrack.path, currentTime);
        }
      } catch (e) {}
    },

    restorePlaybackState() {
      try {
        const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (!saved || !saved.currentTrack) return;

        const track = saved.currentTrack;
        this.currentTrack = track;
        this.volume = typeof saved.volume === 'number' ? saved.volume : 1.0;
        this.speedIndex = typeof saved.speedIndex === 'number' ? saved.speedIndex : 1;
        this.repeat = saved.repeat || 'off';
        this.shuffle = saved.shuffle || false;
        this.savedStartTime = saved.currentTime || 0;

        if (this.elements.btnSpeed) this.elements.btnSpeed.innerText = `${this.playbackRates[this.speedIndex]}x`;
        if (this.elements.playerAudio) this.elements.playerAudio.volume = this.volume;
        if (this.elements.playerVideo) this.elements.playerVideo.volume = this.volume;
        updateVolumeUI(this.volume, false);

        this.updateShuffleUI();
        this.updateRepeatUI();

        if (this.elements.barTrackTitle) this.elements.barTrackTitle.innerText = track.name;
        if (this.elements.barTrackExt) this.elements.barTrackExt.innerText = track.label || 'MEDIA';
        if (this.elements.expandedTrackTitle) this.elements.expandedTrackTitle.innerText = track.name;
        if (this.elements.expandedTrackMeta) {
          this.elements.expandedTrackMeta.innerText = `${track.label || 'MEDIA'} • ${formatBytes(track.size)} • ${track.parentDir || 'Root'}`;
        }
        if (this.elements.expandedSubtitle) {
          this.elements.expandedSubtitle.innerText = `${repo.id} / ${track.parentDir || 'Vault'}`;
        }

        const cur = saved.currentTime || 0;
        const dur = saved.duration || 0;
        if (this.elements.barTimeCurrent) this.elements.barTimeCurrent.innerText = formatTime(cur);
        if (this.elements.expandedTimeCurrent) this.elements.expandedTimeCurrent.innerText = formatTime(cur);
        if (dur > 0) {
          if (this.elements.barTimeDuration) this.elements.barTimeDuration.innerText = formatTime(dur);
          if (this.elements.expandedTimeDuration) this.elements.expandedTimeDuration.innerText = formatTime(dur);
          const pct = (cur / dur) * 100;
          if (this.elements.barProgressSlider) this.elements.barProgressSlider.value = pct;
          if (this.elements.expandedProgressSlider) this.elements.expandedProgressSlider.value = pct;
        }

        const cachedThumb = this.thumbnailCache.get(track.path) || null;
        this.updateThumbnailUI(cachedThumb, track);
        this.updateMediaSession(cachedThumb);
        if (!cachedThumb && typeof getThumbnailBlobFromIDB === 'function') {
          getThumbnailBlobFromIDB(track.path).then((idbBlob) => {
            if (idbBlob && this.currentTrack && this.currentTrack.path === track.path) {
              const thumbUrl = URL.createObjectURL(idbBlob);
              this.thumbnailCache.set(track.path, thumbUrl);
              this.updateThumbnailUI(thumbUrl, track);
            }
          }).catch(() => {});
        }

        this.showBottomBar();
        this.updatePlayStateUI();

        const urlPlayer = new URLSearchParams(window.location.search).get('player');
        if (urlPlayer === 'expanded' || (urlPlayer !== 'collapsed' && saved.isExpanded === true)) {
          this.expand(true);
        }

        refreshLucide(this.elements.bottomPlayBar);
        refreshLucide(this.elements.expandedPlayer);
      } catch (e) {
        console.warn('Error restoring playback state:', e);
      }
    },

    init() {
      this.elements = {
        playerAudio: document.getElementById('player-audio'),
        playerVideo: document.getElementById('player-video'),
        bottomPlayBar: document.getElementById('bottom-play-bar'),
        barThumbImg: document.getElementById('bar-thumb-img'),
        barTypeIcon: document.getElementById('bar-type-icon'),
        barTrackTitle: document.getElementById('bar-track-title'),
        barTrackExt: document.getElementById('bar-track-ext'),
        barPlayingIndicator: document.getElementById('bar-playing-indicator'),
        barLoadingBadge: document.getElementById('bar-loading-badge'),
        btnPlayPause: document.getElementById('btn-play-pause'),
        btnPrev: document.getElementById('btn-prev'),
        btnNext: document.getElementById('btn-next'),
        btnExpandPlayer: document.getElementById('btn-expand-player'),
        barExpandTrigger: document.getElementById('bar-expand-trigger'),
        barTimeCurrent: document.getElementById('bar-time-current'),
        barTimeDuration: document.getElementById('bar-time-duration'),
        barProgressSlider: document.getElementById('bar-progress-slider'),
        barScrubberGroup: document.getElementById('bar-scrubber-group'),
        barDownloadBadge: document.getElementById('bar-download-badge'),
        barDownloadPct: document.getElementById('bar-download-pct'),
        expandedPlayer: document.getElementById('expanded-player'),
        btnMinimizePlayer: document.getElementById('btn-minimize-player'),
        expandedCoverArt: document.getElementById('expanded-cover-art'),
        expandedCoverImg: document.getElementById('expanded-cover-img'),
        expandedCoverFallback: document.getElementById('expanded-cover-fallback'),
        expandedCoverIcon: document.getElementById('expanded-cover-icon'),
        expandedTrackTitle: document.getElementById('expanded-track-title'),
        expandedTrackMeta: document.getElementById('expanded-track-meta'),
        expandedSubtitle: document.getElementById('expanded-subtitle'),
        expandedTimeCurrent: document.getElementById('expanded-time-current'),
        expandedTimeDuration: document.getElementById('expanded-time-duration'),
        expandedProgressSlider: document.getElementById('expanded-progress-slider'),
        expandedProgressContainer: document.getElementById('expanded-progress-container'),
        expandedScrubberGroup: document.getElementById('expanded-scrubber-group'),
        expandedDownloadBadge: document.getElementById('expanded-download-badge'),
        expandedDownloadPct: document.getElementById('expanded-download-pct'),
        repeatAbContainer: document.getElementById('repeat-ab-container'),
        btnRepeatAb: document.getElementById('btn-repeat-ab'),
        btnRepeatAbClear: document.getElementById('btn-repeat-ab-clear'),
        repeatAbLabel: document.getElementById('repeat-ab-label'),
        expandedAbHighlight: document.getElementById('expanded-ab-highlight'),
        expandedAbMarkerA: document.getElementById('expanded-ab-marker-a'),
        expandedAbMarkerB: document.getElementById('expanded-ab-marker-b'),
        btnExpandedPlay: document.getElementById('btn-expanded-play'),
        btnExpandedPrev: document.getElementById('btn-expanded-prev'),
        btnExpandedNext: document.getElementById('btn-expanded-next'),
        btnShuffle: document.getElementById('btn-shuffle'),
        btnRepeat: document.getElementById('btn-repeat'),
        btnSpeed: document.getElementById('btn-speed'),
        stageMusic: document.getElementById('stage-music'),
        stageVideo: document.getElementById('stage-video'),
        btnPipToggle: document.getElementById('btn-pip-toggle'),
        videoLoadingOverlay: document.getElementById('video-loading-overlay'),
        activeQueueCounter: document.getElementById('active-queue-counter'),
        btnVolumePill: document.getElementById('btn-volume-pill'),
        volumePopover: document.getElementById('volume-popover'),
        volumeWrapper: document.getElementById('volume-wrapper'),
        volumeSlider: document.getElementById('volume-slider'),
        btnMute: document.getElementById('btn-mute'),
        volumePercentageLabel: document.getElementById('volume-percentage-label'),
        volumePopoverPct: document.getElementById('volume-popover-pct'),
        volumeIcon: document.getElementById('volume-icon'),
        popoverMuteIcon: document.getElementById('popover-mute-icon'),
        barBtnFavorite: document.getElementById('bar-btn-favorite'),
        btnExpandedFavorite: document.getElementById('btn-expanded-favorite'),
        btnSleepTimer: document.getElementById('btn-sleep-timer'),
        sleepTimerBadge: document.getElementById('sleep-timer-badge'),
        sleepTimerMenu: document.getElementById('sleep-timer-menu'),
        sleepTimerWrapper: document.getElementById('sleep-timer-wrapper')
      };

      this.registerMediaSessionHandlers();
      this.setupMediaEventListeners(this.elements.playerAudio);
      this.setupMediaEventListeners(this.elements.playerVideo);
      this.setupUIEventListeners();
      this.restorePlaybackState();

      // When returning to foreground (e.g. tapping the Android notification), gently re-sync state
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          const activeEl = this.getActiveElement();
          if (activeEl) {
            const actuallyPlaying = !activeEl.paused && !!(activeEl.getAttribute('src'));
            if (this.isPlaying !== actuallyPlaying) {
              this.isPlaying = actuallyPlaying;
              this.updatePlayStateUI();
            }
            if (actuallyPlaying && window.Trove.equalizer) {
              window.Trove.equalizer.resume();
            }
            if ('mediaSession' in navigator && this.currentTrack) {
              navigator.mediaSession.playbackState = actuallyPlaying ? 'playing' : 'paused';
              this.syncMediaSessionPosition(activeEl, true);
            }
          }
        }
      });
    },

    setupMediaEventListeners(el) {
      if (!el) return;
      let lastSave = 0;
      let lastCurText = '';
      let lastDurText = '';

      el.addEventListener('timeupdate', () => {
        if (el !== this.getActiveElement()) return;

        const cur = el.currentTime || 0;
        const dur = el.duration || 0;

        // Repeat A-B Loop Logic
        if (this.repeatAB && this.repeatAB.enabled && this.repeatAB.pointA !== null && this.repeatAB.pointB !== null) {
          if (cur >= this.repeatAB.pointB) {
            el.currentTime = this.repeatAB.pointA;
            this.syncMediaSessionPosition(el, true);
            return;
          }
        }

        // Skip layout/DOM paints while app is minimized in background to save audio CPU
        if (!document.hidden) {
          const pct = dur > 0 ? (cur / dur) * 100 : 0;

          if (!this.isSeeking) {
            if (this.elements.barProgressSlider) this.elements.barProgressSlider.value = pct;
            if (this.elements.expandedProgressSlider) this.elements.expandedProgressSlider.value = pct;
          }

          const curText = formatTime(cur);
          if (curText !== lastCurText) {
            lastCurText = curText;
            if (this.elements.barTimeCurrent) this.elements.barTimeCurrent.innerText = curText;
            if (this.elements.expandedTimeCurrent) this.elements.expandedTimeCurrent.innerText = curText;
          }

          if (dur > 0 && isFinite(dur)) {
            const durText = formatTime(dur);
            if (durText !== lastDurText) {
              lastDurText = durText;
              if (this.elements.barTimeDuration) this.elements.barTimeDuration.innerText = durText;
              if (this.elements.expandedTimeDuration) this.elements.expandedTimeDuration.innerText = durText;
            }
          }

          if (window.Trove.lyrics && typeof window.Trove.lyrics.onTimeUpdate === 'function') {
            window.Trove.lyrics.onTimeUpdate(cur);
          }
        }

        // Throttled MediaSession position sync (every 5s) avoids excessive Android IPC churn
        this.syncMediaSessionPosition(el, false);

        // Crossfade trigger
        if (this.crossfadeSeconds > 0 && dur > 12 && cur > 5 && !this._isCrossfading) {
          const timeLeft = dur - cur;
          if (timeLeft <= this.crossfadeSeconds && (this.queue.length > 1 || this.repeat === 'all')) {
            this._isCrossfading = true;
            this.startCrossfadeTransition(el, timeLeft);
          }
        }

        const now = Date.now();
        if (now - lastSave > 2500) {
          lastSave = now;
          this.savePlaybackState();
        }
      });

      const handlePlaybackStarted = () => {
        if (el !== this.getActiveElement()) return;
        this.isLoading = false;
        this.isPlaying = true;
        if (this.elements.barLoadingBadge) this.elements.barLoadingBadge.classList.add('hidden');
        if (this.elements.videoLoadingOverlay) this.elements.videoLoadingOverlay.classList.add('hidden');
        this.updatePlayStateUI();
        if (window.Trove.equalizer) {
          window.Trove.equalizer.resume();
        }
        if ('mediaSession' in navigator) {
          this.registerMediaSessionHandlers();
          navigator.mediaSession.playbackState = 'playing';
        }
        this.syncMediaSessionPosition(el, true);
        this.savePlaybackState();
      };

      el.addEventListener('play', handlePlaybackStarted);
      el.addEventListener('playing', handlePlaybackStarted);

      el.addEventListener('pause', () => {
        if (el !== this.getActiveElement() || this._isSwitchingTrack) return;
        this.isPlaying = false;
        this.updatePlayStateUI();
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'paused';
        }
        this.syncMediaSessionPosition(el, true);
        this.savePlaybackState();
      });

      el.addEventListener('seeked', () => {
        if (el === this.getActiveElement()) {
          this.syncMediaSessionPosition(el, true);
        }
      });

      el.addEventListener('ratechange', () => {
        if (el === this.getActiveElement()) {
          this.syncMediaSessionPosition(el, true);
        }
      });

      el.addEventListener('loadedmetadata', () => {
        if (el === this.getActiveElement()) {
          this.updateRepeatABUI();
          this.syncMediaSessionPosition(el, true);
        }
      });

      // If network proxy stream stalls/drops (e.g. while minimized), recover using cached blob
      const recoverFromCachedBlob = async () => {
        if (el !== this.getActiveElement() || this._isSwitchingTrack) return;
        const upgraded = await this.upgradeStreamToBlobIfReady(el);
        if (upgraded && this.isPlaying) {
          el.play().catch(() => {});
        }
      };
      el.addEventListener('stalled', recoverFromCachedBlob);
      el.addEventListener('error', recoverFromCachedBlob);

      el.addEventListener('ended', () => {
        if (el === this.getActiveElement()) {
          this.clearRepeatAB(false);
          const endedTrack = this.currentTrack;
          const duration = el.duration || 0;
          this.recordMetricsComplete(endedTrack, duration);

          if (this.sleepTimerMode === 'track') {
            this.sleepTimerMode = 'off';
            this.sleepTimerRemaining = null;
            this.updateSleepTimerUI();
            this.pause();
            if (window.Trove.utils?.showToast) window.Trove.utils.showToast('Sleep timer: Playback stopped at end of track');
            return;
          }

          this.playNext();
          this.savePlaybackState();
        }
      });
    },

    setupUIEventListeners() {
      // Play/Pause
      if (this.elements.btnPlayPause) {
        this.elements.btnPlayPause.addEventListener('click', (e) => {
          e.stopPropagation();
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnPlayPause);
          this.togglePlayPause();
        });
      }
      if (this.elements.btnExpandedPlay) {
        this.elements.btnExpandedPlay.addEventListener('click', () => {
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnExpandedPlay);
          this.togglePlayPause();
        });
      }

      // Next / Prev
      if (this.elements.btnNext) {
        this.elements.btnNext.addEventListener('click', (e) => {
          e.stopPropagation();
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnNext);
          this.playNext();
        });
      }
      if (this.elements.btnExpandedNext) {
        this.elements.btnExpandedNext.addEventListener('click', () => {
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnExpandedNext);
          this.playNext();
        });
      }

      if (this.elements.btnPrev) {
        this.elements.btnPrev.addEventListener('click', (e) => {
          e.stopPropagation();
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnPrev);
          this.playPrev();
        });
      }
      if (this.elements.btnExpandedPrev) {
        this.elements.btnExpandedPrev.addEventListener('click', () => {
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnExpandedPrev);
          this.playPrev();
        });
      }

      // Expand / Minimize
      if (this.elements.barExpandTrigger) {
        this.elements.barExpandTrigger.addEventListener('click', () => this.expand());
      }
      if (this.elements.btnExpandPlayer) {
        this.elements.btnExpandPlayer.addEventListener('click', (e) => {
          e.stopPropagation();
          this.expand();
        });
      }
      if (this.elements.btnMinimizePlayer) {
        this.elements.btnMinimizePlayer.addEventListener('click', () => this.minimize());
      }

      const btnQueueToggle = document.getElementById('btn-queue-toggle');
      if (btnQueueToggle) {
        btnQueueToggle.addEventListener('click', (e) => {
          e.stopPropagation();
          if (window.Trove.playlists) window.Trove.playlists.open('queue');
        });
      }

      // Progress sliders with floating Time-Bubble and micro-haptics
      const setupSlider = (slider, bubbleId) => {
        if (!slider) return;
        const bubble = bubbleId ? document.getElementById(bubbleId) : null;
        let lastHapticStep = -1;

        const updateBubble = (val) => {
          const activeEl = this.getActiveElement();
          const dur = activeEl && activeEl.duration ? activeEl.duration : 0;
          const targetSec = (val / 100) * dur;

          if (bubble) {
            bubble.style.left = `${Math.max(4, Math.min(96, val))}%`;
            bubble.innerText = formatTime(targetSec);
            bubble.classList.remove('opacity-0', 'scale-75');
            bubble.classList.add('opacity-100', 'scale-100');
          }

          if (this.elements.barTimeCurrent) this.elements.barTimeCurrent.innerText = formatTime(targetSec);
          if (this.elements.expandedTimeCurrent) this.elements.expandedTimeCurrent.innerText = formatTime(targetSec);

          // Micro-haptic tick every 30 seconds of scrub travel
          const step = Math.floor(targetSec / 30);
          if (step !== lastHapticStep && dur > 60) {
            lastHapticStep = step;
            if (navigator.vibrate) navigator.vibrate(10);
          }
        };

        const hideBubble = () => {
          if (bubble) {
            bubble.classList.remove('opacity-100', 'scale-100');
            bubble.classList.add('opacity-0', 'scale-75');
          }
          lastHapticStep = -1;
        };

        slider.addEventListener('mousedown', (e) => {
          this.isSeeking = true;
          updateBubble(e.target.value);
        });
        slider.addEventListener('touchstart', (e) => {
          this.isSeeking = true;
          updateBubble(e.target.value);
        }, { passive: true });

        slider.addEventListener('input', (e) => {
          updateBubble(e.target.value);
        });

        const finishSeeking = (e) => {
          if (!this.isSeeking) return;
          this.isSeeking = false;
          hideBubble();
          const activeEl = this.getActiveElement();
          if (activeEl && activeEl.duration) {
            activeEl.currentTime = (e.target.value / 100) * activeEl.duration;
            this.savePlaybackState();
          }
        };

        slider.addEventListener('mouseup', finishSeeking);
        slider.addEventListener('touchend', finishSeeking);
        slider.addEventListener('change', finishSeeking);
      };

      setupSlider(this.elements.barProgressSlider, 'bar-time-bubble');
      setupSlider(this.elements.expandedProgressSlider, 'expanded-time-bubble');

      // Shuffle & Repeat
      if (this.elements.btnShuffle) {
        this.elements.btnShuffle.addEventListener('click', () => this.toggleShuffle());
      }
      if (this.elements.btnRepeat) {
        this.elements.btnRepeat.addEventListener('click', () => this.toggleRepeat());
      }
      if (this.elements.btnRepeatAb) {
        this.elements.btnRepeatAb.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleRepeatAB();
        });
      }
      if (this.elements.btnRepeatAbClear) {
        this.elements.btnRepeatAbClear.addEventListener('click', (e) => {
          e.stopPropagation();
          this.clearRepeatAB();
        });
      }
      if (this.elements.btnSpeed) {
        this.elements.btnSpeed.addEventListener('click', () => this.cycleSpeed());
      }

      // Volume & Mute
      if (this.elements.btnVolumePill && this.elements.volumePopover) {
        this.elements.btnVolumePill.addEventListener('click', (e) => {
          e.stopPropagation();
          this.elements.volumePopover.classList.toggle('hidden');
          refreshLucide(this.elements.volumePopover);
        });

        document.addEventListener('click', (e) => {
          if (this.elements.volumeWrapper && !this.elements.volumeWrapper.contains(e.target)) {
            this.elements.volumePopover.classList.add('hidden');
          }
        });
      }

      if (this.elements.volumeSlider) {
        this.elements.volumeSlider.addEventListener('input', (e) => {
          const vol = parseFloat(e.target.value);
          const activeEl = this.getActiveElement();
          if (activeEl) activeEl.muted = false;
          if (this.elements.playerAudio) this.elements.playerAudio.volume = vol;
          if (this.elements.playerVideo) this.elements.playerVideo.volume = vol;
          this.volume = vol;
          updateVolumeUI(vol, false);
          this.savePlaybackState();
        });
      }

      if (this.elements.btnMute) {
        this.elements.btnMute.addEventListener('click', (e) => {
          e.stopPropagation();
          const activeEl = this.getActiveElement();
          activeEl.muted = !activeEl.muted;
          updateVolumeUI(this.volume, activeEl.muted);
          this.savePlaybackState();
        });
      }

      // Picture in picture
      if (this.elements.btnPipToggle && this.elements.playerVideo) {
        this.elements.btnPipToggle.addEventListener('click', async () => {
          try {
            if (document.pictureInPictureElement) {
              await document.exitPictureInPicture();
            } else if (document.pictureInPictureEnabled && !this.elements.playerVideo.paused) {
              await this.elements.playerVideo.requestPictureInPicture();
            }
          } catch (_) {}
        });
      }

      // Video loadeddata frame capture
      if (this.elements.playerVideo) {
        this.elements.playerVideo.addEventListener('loadeddata', async () => {
          if (this.currentTrack && this.currentTrack.category === 'video') {
            if (!this.thumbnailCache.has(this.currentTrack.path)) {
              let thumb = await getSidecarThumbnail(this.currentTrack);
              if (!thumb) {
                thumb = captureVideoFrame(this.elements.playerVideo);
              }
              if (thumb) {
                this.thumbnailCache.set(this.currentTrack.path, thumb);
                this.updateThumbnailUI(thumb, this.currentTrack);
                this.updateMediaSession(thumb);
              }
            }
          }
        });
      }

      // Favorites buttons
      if (this.elements.barBtnFavorite) {
        this.elements.barBtnFavorite.addEventListener('click', (e) => {
          e.stopPropagation();
          if (MotionAnim) MotionAnim.pulseButton(this.elements.barBtnFavorite);
          this.toggleCurrentFavorite();
        });
      }
      if (this.elements.btnExpandedFavorite) {
        this.elements.btnExpandedFavorite.addEventListener('click', (e) => {
          e.stopPropagation();
          if (MotionAnim) MotionAnim.pulseButton(this.elements.btnExpandedFavorite);
          this.toggleCurrentFavorite();
        });
      }

      window.addEventListener('trove:favorites-changed', () => {
        this.updateFavoriteUI();
      });

      // Sleep Timer
      if (this.elements.btnSleepTimer && this.elements.sleepTimerMenu) {
        this.elements.btnSleepTimer.addEventListener('click', (e) => {
          e.stopPropagation();
          this.elements.sleepTimerMenu.classList.toggle('hidden');
          refreshLucide(this.elements.sleepTimerMenu);
        });

        document.addEventListener('click', (e) => {
          if (this.elements.sleepTimerWrapper && !this.elements.sleepTimerWrapper.contains(e.target)) {
            this.elements.sleepTimerMenu.classList.add('hidden');
          }
        });

        const timerOpts = this.elements.sleepTimerMenu.querySelectorAll('.sleep-timer-opt');
        timerOpts.forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const mins = btn.getAttribute('data-minutes');
            this.setSleepTimer(mins);
            this.elements.sleepTimerMenu.classList.add('hidden');
          });
        });
      }
    },

    startCrossfadeTransition(activeEl, timeLeft) {
      const baseVol = this.volume;
      const fadeDurationMs = Math.max(800, (timeLeft || this.crossfadeSeconds) * 1000);
      const startTime = Date.now();

      const fadeInterval = setInterval(() => {
        if (!this._isCrossfading || activeEl !== this.getActiveElement()) {
          clearInterval(fadeInterval);
          return;
        }
        const elapsed = Date.now() - startTime;
        const progress = Math.min(1, elapsed / fadeDurationMs);
        const currentFadeVol = Math.max(0, baseVol * (1 - progress));
        activeEl.volume = currentFadeVol;

        if (progress >= 1) {
          clearInterval(fadeInterval);
          this.playNext(true);
        }
      }, 50);
    },

    updateFavoriteUI(trackPath) {
      const path = trackPath || (this.currentTrack ? this.currentTrack.path : null);
      const isFav = path && window.Trove.utils?.isFavorite ? window.Trove.utils.isFavorite(path) : false;

      const updateBtn = (btn) => {
        if (!btn) return;
        const icon = btn.querySelector('[data-lucide="heart"]');
        if (isFav) {
          btn.classList.add('text-rose-500', 'dark:text-rose-400');
          btn.classList.remove('text-stone-brown/60', 'dark:text-[#9aa4b2]/60');
          if (icon) {
            icon.setAttribute('fill', 'currentColor');
          }
          btn.title = 'Remove from Liked Songs';
        } else {
          btn.classList.remove('text-rose-500', 'dark:text-rose-400');
          btn.classList.add('text-stone-brown/60', 'dark:text-[#9aa4b2]/60');
          if (icon) {
            icon.removeAttribute('fill');
          }
          btn.title = 'Add to Liked Songs';
        }
      };

      updateBtn(this.elements.barBtnFavorite);
      updateBtn(this.elements.btnExpandedFavorite);
    },

    toggleCurrentFavorite() {
      if (!this.currentTrack || !this.currentTrack.path) return;
      if (window.Trove.utils?.toggleFavorite) {
        const isFav = window.Trove.utils.toggleFavorite(this.currentTrack.path);
        this.updateFavoriteUI(this.currentTrack.path);
        if (showToast) {
          const name = (this.currentTrack.name || '').replace(/\.[a-zA-Z0-9]+$/, '');
          showToast(isFav ? `Added "${name}" to Liked Songs` : `Removed "${name}" from Liked Songs`);
        }
      }
    },

    setSleepTimer(mode) {
      if (this.sleepTimerInterval) {
        clearInterval(this.sleepTimerInterval);
        this.sleepTimerInterval = null;
      }

      this.sleepTimerMode = String(mode);

      if (this.sleepTimerMode === '0' || this.sleepTimerMode === 'off') {
        this.sleepTimerRemaining = null;
        this.updateSleepTimerUI();
        if (showToast) showToast('Sleep timer turned off');
        return;
      }

      if (this.sleepTimerMode === 'track') {
        this.sleepTimerRemaining = 'track';
        this.updateSleepTimerUI();
        if (showToast) showToast('Sleep timer: Playback will stop at end of current track');
        return;
      }

      const mins = parseInt(this.sleepTimerMode, 10);
      if (isNaN(mins) || mins <= 0) return;

      this.sleepTimerRemaining = mins * 60;
      this.updateSleepTimerUI();
      if (showToast) showToast(`Sleep timer set for ${mins} minutes`);

      const baseVol = this.volume;

      this.sleepTimerInterval = setInterval(() => {
        if (this.sleepTimerRemaining === null || this.sleepTimerRemaining === 'track') {
          clearInterval(this.sleepTimerInterval);
          return;
        }

        this.sleepTimerRemaining--;
        this.updateSleepTimerBadge();

        // Gentle 10-second volume fadeout
        if (this.sleepTimerRemaining <= 10 && this.sleepTimerRemaining > 0) {
          const el = this.getActiveElement();
          if (el) {
            el.volume = Math.max(0, baseVol * (this.sleepTimerRemaining / 10));
          }
        }

        if (this.sleepTimerRemaining <= 0) {
          clearInterval(this.sleepTimerInterval);
          this.sleepTimerInterval = null;
          this.sleepTimerRemaining = null;
          this.sleepTimerMode = 'off';

          const el = this.getActiveElement();
          this.pause();
          if (el) el.volume = baseVol;

          this.updateSleepTimerUI();
          if (showToast) showToast('Sleep timer ended. Playback paused.');
        }
      }, 1000);
    },

    updateSleepTimerUI() {
      this.updateSleepTimerBadge();
      if (this.elements.sleepTimerMenu) {
        const opts = this.elements.sleepTimerMenu.querySelectorAll('.sleep-timer-opt');
        opts.forEach(btn => {
          const mins = btn.getAttribute('data-minutes');
          const isSel = mins === this.sleepTimerMode || (mins === '0' && this.sleepTimerMode === 'off');
          const check = btn.querySelector('.check-icon');
          if (check) {
            if (isSel) check.classList.remove('hidden');
            else check.classList.add('hidden');
          }
          if (isSel) {
            btn.classList.add('font-semibold', 'text-black', 'dark:text-white');
          } else {
            btn.classList.remove('font-semibold', 'text-black', 'dark:text-white');
          }
        });
      }
    },

    updateSleepTimerBadge() {
      if (!this.elements.sleepTimerBadge) return;
      if (!this.sleepTimerRemaining || this.sleepTimerMode === 'off') {
        this.elements.sleepTimerBadge.classList.add('hidden');
        this.elements.sleepTimerBadge.innerText = 'Off';
      } else if (this.sleepTimerRemaining === 'track') {
        this.elements.sleepTimerBadge.classList.remove('hidden');
        this.elements.sleepTimerBadge.innerText = 'Track';
      } else {
        this.elements.sleepTimerBadge.classList.remove('hidden');
        const m = Math.floor(this.sleepTimerRemaining / 60);
        const s = this.sleepTimerRemaining % 60;
        this.elements.sleepTimerBadge.innerText = `${m}:${s < 10 ? '0' : ''}${s}`;
      }
    }
  };

  // Export
  window.Trove.player = Player;
  window.player = Player;
})();

