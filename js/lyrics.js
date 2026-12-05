/**
 * Trove Media Vault - Lyrics Module
 * Supports two switchable engines:
 *   1. Standard: Worker (YouTube Music + LRCLIB) + direct LRCLIB fallback
 *   2. Gemini AI: Multi-turn LRCLIB + web search loop via gemini-3.5-flash-lite
 *      returning Original script, Romanized transliteration, Line-by-Line English meaning,
 *      and synced [mm:ss.xx] timestamps when available.
 */
(function() {
  window.Trove = window.Trove || {};

  const CONFIG = window.APP_CONFIG || {};
  const storage = CONFIG.storage || {};
  const { showToast, escapeHtml } = window.Trove.utils || {};

  const GEMINI_MODEL = 'gemini-3.5-flash-lite';
  const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const BROWSER_GEMINI_SYSTEM_PROMPT = `You are a music lyrics research & translation agent running inside a multi-turn loop (max 3 iterations).
Your goal is to find REAL, ACCURATE, COMPLETE lyrics (and synced mm:ss.xx timestamps if available) for the requested song, then return them formatted with Original script, Romanized English, and Line-by-Line English Meaning.

On EVERY turn, output ONLY a JSON object using one of these actions:

1) Search LRCLIB for synced LRC timestamps & clean lyrics (1-2 queries):
{
  "action": "search",
  "reason": "short note",
  "queries": [{ "engine": "lrclib", "q": "song title artist" }]
}

2) Return final result once you have verified lyrics (NEVER invent timestamps!):
{
  "action": "done",
  "found": true,
  "title": "string",
  "artist": "string",
  "lang": "string",
  "synced": true,
  "source": "string",
  "lines": [
    ["00:09.40", "orig_script", "romanized_english", "english_meaning"]
  ]
}
Field rules for "lines":
- time: "mm:ss.xx" string ONLY from verified LRCLIB timestamps in tool results, else null.
- orig_script: complete lyric line in original script (Devanagari/Gurmukhi/Shahmukhi/Sindhi/English).
- romanized_english: phonetic transliteration in English alphabet (e.g. "मुझको" -> "Mujhko"). null if song is already English.
- english_meaning: accurate, concise line-by-line English translation. null if song is already English.`;

  function esc(str) {
    if (typeof escapeHtml === 'function') return escapeHtml(String(str || ''));
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function parseTimeTagToSec(rawTime) {
    if (rawTime === null || rawTime === undefined || rawTime === '') return null;
    if (typeof rawTime === 'number' && Number.isFinite(rawTime) && rawTime >= 0) return rawTime;
    const cleaned = String(rawTime).replace(/[\[\]\s]/g, '').trim();
    const hms = cleaned.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
    if (hms) {
      const h = hms[1] ? parseInt(hms[1], 10) : 0;
      return h * 3600 + parseInt(hms[2], 10) * 60 + parseFloat(hms[3]);
    }
    const ms = cleaned.match(/^(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/);
    if (ms) {
      return parseInt(ms[1], 10) * 60 + parseFloat(ms[2]);
    }
    return null;
  }

  function formatTimeTag(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return null;
    const mins = Math.floor(sec / 60);
    const rem = (sec - mins * 60).toFixed(2).padStart(5, '0');
    return `${String(mins).padStart(2, '0')}:${rem}`;
  }

  function parseLrcString(lrcText) {
    if (!lrcText || typeof lrcText !== 'string') return [];
    const lines = [];
    for (const rawLine of lrcText.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      // Skip LRC metadata tags like [ti:...], [ar:...], [al:...], [by:...], [id:...]
      if (/^\[(?:ti|ar|al|au|by|lt|id|length|offset|re|ve):/i.test(trimmed)) continue;

      const tags = [...trimmed.matchAll(/\[(\d{1,3}:\d{2}(?:\.\d{1,3})?)\]/g)];
      const text = trimmed.replace(/\[[^\]]*\]/g, '').trim();

      if (tags.length > 0) {
        if (!text) continue;
        for (const m of tags) {
          const sec = parseTimeTagToSec(m[1]);
          if (sec !== null) {
            lines.push({
              timeSec: sec,
              timeTag: formatTimeTag(sec),
              orig: text,
              roman: null,
              meaning: null
            });
          }
        }
      } else if (lines.length > 0) {
        // Join wrapped continuation lines onto preceding timed line
        lines[lines.length - 1].orig = `${lines[lines.length - 1].orig} ${trimmed}`.trim();
      }
    }
    lines.sort((a, b) => (a.timeSec ?? 0) - (b.timeSec ?? 0));
    return lines;
  }

  function normalizeStructuredLines(rawLines) {
    if (!Array.isArray(rawLines)) return [];
    const out = [];
    for (const row of rawLines) {
      let rawTime = null;
      let orig = '';
      let roman = null;
      let meaning = null;

      if (Array.isArray(row)) {
        rawTime = row[0] ?? null;
        orig = String(row[1] ?? '').trim();
        roman = row[2] ? String(row[2]).trim() : null;
        meaning = row[3] ? String(row[3]).trim() : null;
      } else if (row && typeof row === 'object') {
        rawTime = row.timeSec ?? row.time ?? row.timeTag ?? null;
        orig = String(row.orig ?? row.original ?? row.text ?? '').trim();
        const rVal = row.roman ?? row.romanized;
        const mVal = row.meaning ?? row.translation;
        roman = rVal ? String(rVal).trim() : null;
        meaning = mVal ? String(mVal).trim() : null;
      }

      if (!orig) continue;
      const timeSec = parseTimeTagToSec(rawTime);
      out.push({
        timeSec,
        timeTag: timeSec !== null ? formatTimeTag(timeSec) : null,
        orig,
        roman,
        meaning
      });
    }
    return out;
  }

  const LyricsManager = {
    activeTab: 'cover', // 'cover' | 'lyrics'
    engine: 'standard', // 'standard' | 'gemini'
    showOrig: true,
    showRoman: true,
    showMeaning: true,
    currentTrackPath: null,
    currentData: null,
    activeLineIdx: -1,
    hasSyncedLines: false,
    isSyncPickMode: false,
    _activeRequestId: 0,
    _lastManualScrollAt: 0,
    _syncRafId: null,
    _d1SaveTimers: new Map(),
    _d1SyncedKeys: new Set(),
    cache: new Map(), // `${trackPath}::${engine}` -> lyricsData
    isLoading: false,
    elements: {},

    init() {
      this.elements = {
        stageMusic: document.getElementById('stage-music'),
        tabSwitcher: document.getElementById('player-tab-switcher'),
        btnToggleCoverLyrics: document.getElementById('btn-toggle-cover-lyrics'),
        btnToggleCoverLyricsIcon: document.getElementById('btn-toggle-cover-lyrics-icon'),
        btnToggleCoverLyricsLabel: document.getElementById('btn-toggle-cover-lyrics-label'),
        coverContainer: document.getElementById('expanded-cover-art'),
        lyricsContainer: document.getElementById('expanded-lyrics-container'),
        btnEngineToggle: document.getElementById('btn-lyrics-engine-toggle'),
        lyricsEngineLabel: document.getElementById('lyrics-engine-label'),
        layersDropdownContainer: document.getElementById('lyrics-layers-dropdown-container'),
        btnLayersMenu: document.getElementById('btn-lyrics-layers-menu'),
        layersDropdown: document.getElementById('lyrics-layers-dropdown'),
        lyricsSyncAdjust: document.getElementById('lyrics-sync-adjust'),
        btnOffsetMinusHalf: document.getElementById('btn-lyrics-offset-minus-half'),
        btnOffsetVal: document.getElementById('btn-lyrics-offset-val'),
        btnOffsetPlusHalf: document.getElementById('btn-lyrics-offset-plus-half'),
        btnTapSync: document.getElementById('btn-lyrics-tap-sync'),
        lyricsScrollBody: document.getElementById('lyrics-scroll-body'),
        lyricsLoading: document.getElementById('lyrics-loading'),
        lyricsLoadingLabel: document.getElementById('lyrics-loading-label'),
        lyricsEmpty: document.getElementById('lyrics-empty'),
        lyricsEmptyMessage: document.getElementById('lyrics-empty-message'),
        btnOpenSettings: document.getElementById('btn-lyrics-open-settings'),
        lyricsContent: document.getElementById('lyrics-content'),
        btnCopyLyrics: document.getElementById('btn-copy-lyrics'),
        btnRefreshLyrics: document.getElementById('btn-refresh-lyrics'),
        btnRetryLyrics: document.getElementById('btn-retry-lyrics')
      };

      this.syncPreferencesFromStorage(false);
      this.setupEventListeners();

      const urlTab = new URLSearchParams(window.location.search).get('tab');
      if (urlTab === 'lyrics' && window.Trove.player?.isExpanded) {
        this.switchTab('lyrics');
      }
    },

    getEngineStorageKey() {
      return storage.lyricsEngineKey || 'trove_lyrics_engine';
    },

    getGeminiApiKey() {
      return (localStorage.getItem(storage.geminiApiKey || 'trove_gemini_api_key') || '').trim();
    },

    getCacheKey(trackPath, engine = this.engine) {
      return `${trackPath}::${engine}`;
    },

    syncPreferencesFromStorage(shouldReloadIfOpen = false) {
      const savedEngine = (localStorage.getItem(this.getEngineStorageKey()) || 'standard').toLowerCase();
      this.engine = savedEngine === 'gemini' ? 'gemini' : 'standard';
      this.showOrig = localStorage.getItem(storage.lyricsShowOrigKey || 'trove_lyrics_show_orig') !== 'false';
      this.showRoman = localStorage.getItem(storage.lyricsShowRomanKey || 'trove_lyrics_show_roman') !== 'false';
      this.showMeaning = localStorage.getItem(storage.lyricsShowMeaningKey || 'trove_lyrics_show_meaning') !== 'false';
      if (!this.showOrig && !this.showRoman && !this.showMeaning) {
        this.showOrig = true;
      }

      this.updateEngineSwitchUI();
      this.updateLayerToggleUI();

      if (this.activeTab === 'lyrics') {
        const track = window.Trove.player?.currentTrack || null;
        if (shouldReloadIfOpen && track) {
          this.fetchLyrics(false);
        } else if (this.currentData) {
          this.renderLyrics(this.currentData);
        }
      }
    },

    setEngine(nextEngine) {
      const normalized = nextEngine === 'gemini' ? 'gemini' : 'standard';
      if (this.engine === normalized && this.currentData) return;

      this.engine = normalized;
      localStorage.setItem(this.getEngineStorageKey(), normalized);
      this.updateEngineSwitchUI();

      if (window.Trove.settings && typeof window.Trove.settings.setLyricsEngineSelection === 'function') {
        window.Trove.settings.setLyricsEngineSelection(normalized);
      }

      if (this.activeTab === 'lyrics') {
        const track = window.Trove.player?.currentTrack || null;
        if (track) {
          this.fetchLyrics(false);
        }
      }
    },

    toggleLayer(layer) {
      let nextOrig = this.showOrig;
      let nextRoman = this.showRoman;
      let nextMeaning = this.showMeaning;

      if (layer === 'orig') nextOrig = !nextOrig;
      else if (layer === 'roman') nextRoman = !nextRoman;
      else if (layer === 'meaning') nextMeaning = !nextMeaning;

      if (!nextOrig && !nextRoman && !nextMeaning) {
        if (showToast) showToast('Keep at least one lyrics layer visible');
        return;
      }

      this.showOrig = nextOrig;
      this.showRoman = nextRoman;
      this.showMeaning = nextMeaning;

      localStorage.setItem(storage.lyricsShowOrigKey || 'trove_lyrics_show_orig', this.showOrig ? 'true' : 'false');
      localStorage.setItem(storage.lyricsShowRomanKey || 'trove_lyrics_show_roman', this.showRoman ? 'true' : 'false');
      localStorage.setItem(storage.lyricsShowMeaningKey || 'trove_lyrics_show_meaning', this.showMeaning ? 'true' : 'false');

      const chkOrig = document.getElementById('chk-lyrics-orig');
      const chkRoman = document.getElementById('chk-lyrics-roman');
      const chkMeaning = document.getElementById('chk-lyrics-meaning');
      if (chkOrig) chkOrig.checked = this.showOrig;
      if (chkRoman) chkRoman.checked = this.showRoman;
      if (chkMeaning) chkMeaning.checked = this.showMeaning;

      this.updateLayerToggleUI();
      if (this.currentData) {
        this.renderLyrics(this.currentData);
      }
    },

    getCurrentPlaybackTime() {
      const player = window.Trove.player;
      const activeEl = player?.getActiveElement?.();
      if (activeEl && activeEl.getAttribute('src')) {
        return Number.isFinite(activeEl.currentTime) ? activeEl.currentTime : 0;
      }
      return Number.isFinite(player?.savedStartTime) ? player.savedStartTime : 0;
    },

    getSyncOffset() {
      const val = Number(this.currentData?.syncOffsetSec);
      return Number.isFinite(val) ? val : 0;
    },

    formatSyncOffset(sec) {
      const n = Number.isFinite(sec) ? Math.round(sec * 10) / 10 : 0;
      if (n === 0) return '0.0s';
      return `${n > 0 ? '+' : ''}${n.toFixed(1)}s`;
    },

    updateSyncOffsetUI() {
      const show = Boolean(this.hasSyncedLines);
      if (this.elements.lyricsSyncAdjust) {
        this.elements.lyricsSyncAdjust.classList.toggle('hidden', !show);
      }
      if (this.elements.btnTapSync) {
        this.elements.btnTapSync.classList.toggle('hidden', !show);
      }
      if (!show) return;

      const offsetStr = this.formatSyncOffset(this.getSyncOffset());
      if (this.elements.btnOffsetVal) {
        this.elements.btnOffsetVal.innerText = offsetStr;
      }
      if (this.elements.btnOffsetMinusHalf) {
        this.elements.btnOffsetMinusHalf.title = `Advance lyrics by 0.5s (current: ${offsetStr})`;
      }
      if (this.elements.btnOffsetPlusHalf) {
        this.elements.btnOffsetPlusHalf.title = `Delay lyrics by 0.5s (current: ${offsetStr})`;
      }
    },

    setSyncOffset(nextSec) {
      if (!this.currentData || !this.currentTrackPath) return;
      const parsed = Number(nextSec);
      if (!Number.isFinite(parsed)) return;

      const clamped = Math.max(-120, Math.min(120, Math.round(parsed * 10) / 10));
      const activeEngine = this.currentData.engine || this.engine;
      this.currentData.syncOffsetSec = clamped;
      this.currentData.updatedAt = Date.now();

      const cacheKey = this.getCacheKey(this.currentTrackPath, activeEngine);
      this.cache.set(cacheKey, this.currentData);
      if (window.Trove.utils?.saveLyricsToIDB) {
        window.Trove.utils.saveLyricsToIDB(cacheKey, this.currentData);
      }
      this.scheduleD1LyricsSave(this.currentTrackPath, activeEngine, this.currentData);

      this.updateSyncOffsetUI();
      this._lastManualScrollAt = 0;
      this.onTimeUpdate(this.getCurrentPlaybackTime());
    },

    adjustSyncOffset(deltaSec) {
      this.setSyncOffset(this.getSyncOffset() + deltaSec);
    },

    setSyncPickMode(active) {
      this.isSyncPickMode = Boolean(active && this.hasSyncedLines);
      if (this.elements.btnTapSync) {
        const el = this.elements.btnTapSync;
        el.classList.toggle('text-amber-600', this.isSyncPickMode);
        el.classList.toggle('dark:text-[#c6ac8f]', this.isSyncPickMode);
        el.classList.toggle('bg-amber-500/15', this.isSyncPickMode);
        el.classList.toggle('dark:bg-[#c6ac8f]/20', this.isSyncPickMode);
        el.classList.toggle('animate-pulse', this.isSyncPickMode);
        el.classList.toggle('hover:text-black', !this.isSyncPickMode);
        el.classList.toggle('dark:hover:text-white', !this.isSyncPickMode);
        el.classList.toggle('hover:bg-almond-cream/40', !this.isSyncPickMode);
        el.classList.toggle('dark:hover:bg-[#202532]', !this.isSyncPickMode);
      }
    },

    updateEngineSwitchUI() {
      const isAuto = this.engine === 'gemini';
      if (this.elements.lyricsEngineLabel) {
        this.elements.lyricsEngineLabel.innerText = isAuto ? 'Auto' : 'YouTube';
      }
      if (this.elements.btnEngineToggle) {
        this.elements.btnEngineToggle.className = isAuto
          ? 'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-jet-black text-white dark:bg-[#c6ac8f] dark:text-[#0e1116] border border-jet-black dark:border-[#c6ac8f] text-[11px] font-semibold transition cursor-pointer shadow-xs shrink-0'
          : 'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-almond-cream/55 dark:bg-[#181c25] border border-almond-cream/90 dark:border-[#2b3240] text-[11px] font-semibold text-jet-black dark:text-[#f3f4f6] hover:bg-almond-cream dark:hover:bg-[#232836] transition cursor-pointer shadow-xs shrink-0';
      }
    },

    updateLayerToggleUI() {
      if (!this.elements.layersDropdown) return;
      const stateMap = {
        orig: this.showOrig,
        roman: this.showRoman,
        meaning: this.showMeaning
      };
      this.elements.layersDropdown.querySelectorAll('.lyrics-layer-option').forEach((opt) => {
        const layer = opt.dataset.layer;
        const icon = opt.querySelector('.layer-check-icon');
        if (icon) {
          icon.classList.toggle('hidden', !stateMap[layer]);
        }
      });
    },

    setupEventListeners() {
      if (this.elements.btnToggleCoverLyrics) {
        this.elements.btnToggleCoverLyrics.addEventListener('click', (e) => {
          e.stopPropagation();
          this.switchTab(this.activeTab === 'lyrics' ? 'cover' : 'lyrics');
        });
      }

      if (this.elements.btnEngineToggle) {
        this.elements.btnEngineToggle.addEventListener('click', (e) => {
          e.stopPropagation();
          this.setEngine(this.engine === 'gemini' ? 'standard' : 'gemini');
        });
      }

      if (this.elements.btnLayersMenu && this.elements.layersDropdown) {
        this.elements.btnLayersMenu.addEventListener('click', (e) => {
          e.stopPropagation();
          this.elements.layersDropdown.classList.toggle('hidden');
          if (window.lucide) window.lucide.createIcons();
        });

        this.elements.layersDropdown.addEventListener('click', (e) => {
          const opt = e.target.closest('.lyrics-layer-option');
          if (!opt) return;
          e.stopPropagation();
          this.toggleLayer(opt.dataset.layer);
        });

        document.addEventListener('click', (e) => {
          if (
            this.elements.layersDropdown &&
            !this.elements.layersDropdown.classList.contains('hidden') &&
            this.elements.layersDropdownContainer &&
            !this.elements.layersDropdownContainer.contains(e.target)
          ) {
            this.elements.layersDropdown.classList.add('hidden');
          }
        });
      }

      const bindOffsetBtn = (el, delta) => {
        if (!el) return;
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this.adjustSyncOffset(delta);
          if (showToast) {
            showToast(`Sync offset: ${this.formatSyncOffset(this.getSyncOffset())}`);
          }
        });
      };
      bindOffsetBtn(this.elements.btnOffsetMinusHalf, -0.5);
      bindOffsetBtn(this.elements.btnOffsetPlusHalf, 0.5);

      if (this.elements.btnOffsetVal) {
        this.elements.btnOffsetVal.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.getSyncOffset() === 0) return;
          this.setSyncOffset(0);
          if (showToast) showToast('Sync offset reset to 0.0s');
        });
      }

      if (this.elements.btnTapSync) {
        this.elements.btnTapSync.addEventListener('click', (e) => {
          e.stopPropagation();
          const next = !this.isSyncPickMode;
          this.setSyncPickMode(next);
          if (next && showToast) {
            showToast('Tap the lyric line playing right now');
          }
        });
      }

      if (this.elements.btnRefreshLyrics) {
        this.elements.btnRefreshLyrics.addEventListener('click', (e) => {
          e.stopPropagation();
          this.fetchLyrics(true);
        });
      }

      if (this.elements.btnRetryLyrics) {
        this.elements.btnRetryLyrics.addEventListener('click', (e) => {
          e.stopPropagation();
          this.fetchLyrics(true);
        });
      }

      if (this.elements.btnOpenSettings) {
        this.elements.btnOpenSettings.addEventListener('click', (e) => {
          e.stopPropagation();
          if (window.Trove.settings && typeof window.Trove.settings.open === 'function') {
            window.Trove.settings.open();
            setTimeout(() => {
              document.getElementById('gemini-api-key-input')?.focus();
            }, 150);
          }
        });
      }

      if (this.elements.btnCopyLyrics) {
        this.elements.btnCopyLyrics.addEventListener('click', (e) => {
          e.stopPropagation();
          this.copyLyrics();
        });
      }

      // Pause auto-scroll briefly when user manually scrolls lyrics
      if (this.elements.lyricsScrollBody) {
        const markManualScroll = () => {
          this._lastManualScrollAt = Date.now();
        };
        this.elements.lyricsScrollBody.addEventListener('wheel', markManualScroll, { passive: true });
        this.elements.lyricsScrollBody.addEventListener('touchstart', markManualScroll, { passive: true });
      }

      // Tap any synced line to seek audio/video directly
      if (this.elements.lyricsContent) {
        this.elements.lyricsContent.addEventListener('click', (e) => {
          const lineEl = e.target.closest('.lyric-line[data-time-sec]');
          if (!lineEl) return;
          const timeSec = parseFloat(lineEl.dataset.timeSec);
          if (!Number.isFinite(timeSec) || timeSec < 0) return;
          e.stopPropagation();

          const player = window.Trove.player;
          const activeEl = player?.getActiveElement?.();
          if (this.isSyncPickMode) {
            const curTime = this.getCurrentPlaybackTime();
            const computedOffset = curTime - timeSec;
            this.setSyncPickMode(false);
            this.setSyncOffset(computedOffset);
            if (showToast) {
              showToast(`Synced ${this.formatSyncOffset(this.getSyncOffset())}`);
            }
            return;
          }

          if (activeEl) {
            const seekTarget = Math.max(0, timeSec + this.getSyncOffset());
            if (!activeEl.getAttribute('src')) {
              player.savedStartTime = seekTarget;
            } else {
              activeEl.currentTime = seekTarget;
            }
            this._lastManualScrollAt = 0;
            this.onTimeUpdate(seekTarget);
            if (activeEl.paused && typeof player.togglePlayPause === 'function') {
              player.togglePlayPause();
            }
          }
        });
      }
    },

    switchTab(tab) {
      this.activeTab = tab;
      if (tab !== 'lyrics') {
        this.setSyncPickMode(false);
        this.stopSyncLoop();
      }
      if (window.Trove.utils?.updateUrlParams) {
        window.Trove.utils.updateUrlParams({
          tab: tab === 'lyrics' ? 'lyrics' : null
        });
      }
      this.updateTabUI();

      if (tab === 'lyrics') {
        const player = window.Trove.player;
        const currentTrack = player ? player.currentTrack : null;

        if (!currentTrack) {
          this.renderEmpty('No Track Playing', 'Play an audio track to view lyrics.');
          return;
        }

        const cacheKey = this.getCacheKey(currentTrack.path, this.engine);
        if (this.currentTrackPath !== currentTrack.path || !this.cache.has(cacheKey)) {
          this.fetchLyrics(false);
        } else {
          this.renderLyrics(this.cache.get(cacheKey));
        }
      }
    },

    updateTabUI() {
      const isLyrics = this.activeTab === 'lyrics';

      if (this.elements.btnToggleCoverLyricsLabel) {
        this.elements.btnToggleCoverLyricsLabel.innerText = isLyrics ? 'Lyrics' : 'Cover';
      }
      if (this.elements.btnToggleCoverLyricsIcon) {
        this.elements.btnToggleCoverLyricsIcon.innerHTML = `<i data-lucide="${isLyrics ? 'mic-2' : 'disc'}" class="w-3.5 h-3.5 text-stone-brown dark:text-[#c6ac8f]"></i>`;
      }
      if (this.elements.btnToggleCoverLyrics) {
        this.elements.btnToggleCoverLyrics.title = isLyrics ? 'Switch to Cover' : 'Switch to Lyrics';
      }

      if (this.elements.stageMusic) {
        this.elements.stageMusic.classList.toggle('justify-center', !isLyrics);
        this.elements.stageMusic.classList.toggle('justify-between', isLyrics);
      }

      if (this.elements.coverContainer) {
        this.elements.coverContainer.classList.toggle('hidden', isLyrics);
      }

      if (this.elements.lyricsContainer) {
        this.elements.lyricsContainer.classList.toggle('hidden', !isLyrics);
      }

      if (this.elements.layersDropdown) {
        this.elements.layersDropdown.classList.add('hidden');
      }

      if (window.lucide) {
        window.lucide.createIcons();
      }
    },

    onTrackChanged(newTrack) {
      // Ignore same-track playback initialization callbacks once lyrics are already loaded
      if (newTrack && this.currentTrackPath === newTrack.path && this.currentData) {
        this.setSyncPickMode(false);
        return;
      }

      this.currentData = null;
      this.activeLineIdx = -1;
      this.hasSyncedLines = false;
      this.setSyncPickMode(false);

      if (this.activeTab === 'lyrics' && newTrack) {
        this.fetchLyrics(false);
      }
    },

    parseTrackMetadata(track) {
      const cleanName = (track.name || '')
        .replace(/\.[a-zA-Z0-9]+$/, '')
        .replace(/\[[A-Za-z0-9_-]{11}\]/g, '')
        .trim();

      let trackTitle = cleanName;
      let artistName = track.artist || null;

      if (cleanName.includes(' - ')) {
        const parts = cleanName.split(' - ');
        if (!artistName) artistName = parts[0].trim();
        trackTitle = parts.slice(1).join(' - ').trim();
      }

      const baseName = track.name
        ? track.name.replace(/\.[a-zA-Z0-9]+$/, '').trim()
        : track.path.split('/').pop().replace(/\.[a-zA-Z0-9]+$/, '').trim();
      const safeStem = baseName.replace(/[^\w\s\-\.\(\)]/gi, '_').trim();

      return { cleanName, trackTitle, artistName, safeStem };
    },

    async fetchStandardLyrics(track, meta, forceRefresh, videoId) {
      const { trackTitle, artistName } = meta;
      const workerUrl =
        (CONFIG.getWorkerEndpoint ? CONFIG.getWorkerEndpoint('/lyrics') : null) ||
        localStorage.getItem(storage.workerLyricsUrlKey) ||
        localStorage.getItem(storage.workerBaseUrlKey) ||
        '';
      const workerToken = CONFIG.getWorkerToken ? CONFIG.getWorkerToken() : (localStorage.getItem(storage.workerTokenKey) || '').trim();

      let lyricsData = null;

      if (workerUrl && workerToken) {
        try {
          const normalizedUrl = workerUrl.replace(/\/+$/, '');
          const lyricsEndpoint = /\/lyrics$/i.test(normalizedUrl) ? normalizedUrl : `${normalizedUrl}/lyrics`;
          const u = new URL(lyricsEndpoint);
          if (videoId) u.searchParams.set('videoId', videoId);
          if (trackTitle) u.searchParams.set('title', trackTitle);
          if (artistName) u.searchParams.set('artist', artistName);
          if (track.durationSeconds) u.searchParams.set('duration', String(track.durationSeconds));
          if (forceRefresh) u.searchParams.set('fresh', '1');

          const headers = CONFIG.getWorkerAuthHeaders
            ? CONFIG.getWorkerAuthHeaders({ 'Accept': 'application/json' })
            : {
                'Accept': 'application/json',
                'Authorization': `Bearer ${workerToken}`,
                'X-API-Key': workerToken
              };

          const res = await fetch(u.toString(), {
            headers,
            cache: forceRefresh ? 'no-store' : 'default'
          });
          if (res.ok) {
            this._authWarned = false;
            const json = await res.json();
            if (json && json.success && json.lyrics) {
              lyricsData = json;
            }
          } else if ((res.status === 401 || res.status === 503) && !this._authWarned) {
            this._authWarned = true;
            console.warn(`Lyrics Worker auth failed (${res.status}); falling back to LRCLIB.`);
            if (showToast) showToast('Worker Lyrics auth failed — check API Secret in Settings');
          }
        } catch (workerErr) {
          console.warn('Lyrics Worker fetch note:', workerErr);
        }
      } else if (workerUrl && !workerToken && !this._authWarned) {
        this._authWarned = true;
        console.warn('Cloudflare Worker URL set without API Secret; skipping Worker for lyrics.');
      }

      if (!lyricsData) {
        try {
          const query = [trackTitle, artistName].filter(Boolean).join(' ');
          const lrclibUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`;
          const lRes = await fetch(lrclibUrl, {
            headers: { 'User-Agent': 'Trove-Media-Vault/1.0 (https://github.com/mnswa/trove)' }
          });

          if (lRes.ok) {
            const list = await lRes.json();
            if (Array.isArray(list) && list.length > 0) {
              const match = list.find((x) => x.syncedLyrics || x.plainLyrics) || list[0];
              if (match && (match.plainLyrics || match.syncedLyrics)) {
                const plain =
                  match.plainLyrics ||
                  match.syncedLyrics.replace(/\[\d{2}:\d{2}(?:\.\d{1,3})?\]\s*/g, '').trim();
                lyricsData = {
                  success: true,
                  engine: 'standard',
                  lyrics: plain,
                  plainLyrics: plain,
                  syncedLyrics: match.syncedLyrics || null,
                  source: 'LRCLIB',
                  trackName: match.trackName || trackTitle,
                  artistName: match.artistName || artistName
                };
              }
            }
          }
        } catch (_) {}
      }

      return lyricsData;
    },

    async searchLrclibDirect(query) {
      const cleanQ = String(query || '').trim();
      if (!cleanQ) return [];
      try {
        const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(cleanQ)}`, {
          headers: { 'User-Agent': 'Trove-Media-Vault/1.0 (https://github.com/mnswa/trove)' }
        });
        if (!res.ok) return [];
        const list = await res.json();
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const item of list) {
          if (!item || (!item.syncedLyrics && !item.plainLyrics)) continue;
          out.push({
            id: item.id,
            trackName: item.trackName,
            artistName: item.artistName,
            duration: item.duration,
            syncedLyrics: item.syncedLyrics ? String(item.syncedLyrics).slice(0, 4500) : null,
            plainLyrics: !item.syncedLyrics && item.plainLyrics ? String(item.plainLyrics).slice(0, 4500) : null
          });
          if (out.length >= 2) break;
        }
        return out;
      } catch (_) {
        return [];
      }
    },

    async callGeminiDirectStep(geminiKey, contents, retries = 2) {
      const payload = {
        systemInstruction: { parts: [{ text: BROWSER_GEMINI_SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: 'minimal' }
        }
      };

      for (let attempt = 0; attempt <= retries; attempt++) {
        const res = await fetch(GEMINI_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-goog-api-key': geminiKey
          },
          body: JSON.stringify(payload)
        });

        if (res.ok) {
          return await res.json();
        }

        const errText = await res.text().catch(() => '');
        if ((res.status === 429 || res.status === 500 || res.status === 503) && attempt < retries) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      throw new Error('Gemini API exhausted retries');
    },

    async fetchGeminiLyricsBrowserFallback(track, meta, geminiKey, videoId) {
      const { trackTitle, artistName } = meta;
      const maxIters = 3;
      const prompt = `Find complete accurate lyrics + timestamps (if any) and produce Original, Romanized, and English Meaning for: "${trackTitle}"` +
        (artistName ? ` by "${artistName}"` : '') +
        (track.durationSeconds ? `\nTrack duration: ~${Math.round(track.durationSeconds)}s` : '');

      const contents = [{ role: 'user', parts: [{ text: prompt }] }];

      for (let step = 1; step <= maxIters + 1; step++) {
        const body = await this.callGeminiDirectStep(geminiKey, contents);
        const cand = body?.candidates?.[0] || {};
        const rawText = (cand?.content?.parts || [])
          .filter(p => !p.thought)
          .map(p => p.text || '')
          .join('')
          .trim();
        if (!rawText) throw new Error('Gemini returned an empty response.');

        contents.push({ role: 'model', parts: [{ text: rawText }] });

        const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        const cmd = JSON.parse(cleaned);

        if (cmd.action === 'done') {
          const lines = normalizeStructuredLines(cmd.lines);
          if (!cmd.found || lines.length === 0) return null;
          const lrcLines = lines.filter(l => l.timeTag).map(l => `[${l.timeTag}] ${l.orig}`);
          const plain = lines.map(l => l.orig).join('\n');
          return {
            success: true,
            engine: 'gemini',
            videoId: videoId || null,
            lang: cmd.lang || null,
            synced: lrcLines.length > 0,
            source: cmd.source || 'Auto',
            trackName: cmd.title || trackTitle,
            artistName: cmd.artist || artistName,
            lines,
            syncedLyrics: lrcLines.length > 0 ? lrcLines.join('\n') : null,
            plainLyrics: plain,
            lyrics: plain
          };
        }

        if (step >= maxIters) {
          contents.push({
            role: 'user',
            parts: [{ text: "Iteration limit reached. Return action='done' now using the best verified lyrics gathered so far." }]
          });
          continue;
        }

        if (cmd.action === 'search' && Array.isArray(cmd.queries)) {
          const searchOutputs = await Promise.all(
            cmd.queries.slice(0, 2).map(async (qObj) => {
              const qStr = String(qObj?.q || '').trim();
              const results = await this.searchLrclibDirect(qStr);
              return { engine: 'lrclib', q: qStr, results };
            })
          );
          contents.push({
            role: 'user',
            parts: [{ text: 'Tool results:\n' + JSON.stringify({ search_results: searchOutputs }) }]
          });
        } else {
          break;
        }
      }
      return null;
    },

    async fetchGeminiLyrics(track, meta, forceRefresh, videoId, geminiKey) {
      const { trackTitle, artistName } = meta;
      const workerUrl =
        (CONFIG.getWorkerEndpoint ? CONFIG.getWorkerEndpoint('/lyrics') : null) ||
        localStorage.getItem(storage.workerLyricsUrlKey) ||
        localStorage.getItem(storage.workerBaseUrlKey) ||
        '';
      const workerToken = CONFIG.getWorkerToken ? CONFIG.getWorkerToken() : (localStorage.getItem(storage.workerTokenKey) || '').trim();

      // 1. Prefer Cloudflare Worker (/lyrics POST with engine: 'gemini') so DuckDuckGo + web scraping work without CORS
      if (workerUrl && workerToken) {
        try {
          const normalizedUrl = workerUrl.replace(/\/+$/, '');
          const lyricsEndpoint = /\/lyrics$/i.test(normalizedUrl) ? normalizedUrl : `${normalizedUrl}/lyrics`;

          const headers = CONFIG.getWorkerAuthHeaders
            ? CONFIG.getWorkerAuthHeaders({
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'X-Gemini-Key': geminiKey
              })
            : {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${workerToken}`,
                'X-API-Key': workerToken,
                'X-Gemini-Key': geminiKey
              };

          const res = await fetch(lyricsEndpoint, {
            method: 'POST',
            headers,
            cache: 'no-store',
            body: JSON.stringify({
              engine: 'gemini',
              path: track.path,
              videoId: videoId || null,
              title: trackTitle,
              artist: artistName,
              duration: track.durationSeconds || null,
              fresh: Boolean(forceRefresh)
            })
          });

          if (res.ok) {
            const json = await res.json();
            if (json && json.success && json.engine === 'gemini' && Array.isArray(json.lines) && json.lines.length > 0) {
              return json;
            }
          } else if (res.status === 401 || res.status === 503) {
            console.warn(`Worker AI Lyrics auth note (${res.status}); falling back to browser-direct Gemini loop.`);
          } else if (res.status === 502) {
            const errJson = await res.json().catch(() => null);
            if (errJson?.error) throw new Error(errJson.error);
          }
        } catch (workerErr) {
          console.warn('Worker Gemini lyrics note, trying browser-direct loop:', workerErr);
        }
      }

      // 2. Zero-config / Legacy-Worker fallback: direct browser Gemini + LRCLIB loop
      return await this.fetchGeminiLyricsBrowserFallback(track, meta, geminiKey, videoId);
    },

    async fetchHFCachedLyrics(repo, token, fileName) {
      if (!repo || !repo.id || !fileName) return null;
      const isBucket = repo.isBucket !== false;
      const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
      const candidateUrls = isBucket
        ? [
            `https://huggingface.co/api/buckets/${repo.id}/raw/lyrics/${encodeURIComponent(fileName)}`,
            `https://huggingface.co/buckets/${repo.id}/resolve/lyrics/${encodeURIComponent(fileName)}`
          ]
        : [
            `https://huggingface.co/datasets/${repo.id}/raw/${repo.branch || 'main'}/lyrics/${encodeURIComponent(fileName)}`
          ];

      for (const hfRawUrl of candidateUrls) {
        try {
          const hfRes = await fetch(hfRawUrl, { headers });
          if (hfRes.ok) {
            const hfJson = await hfRes.json();
            if (hfJson && (hfJson.lyrics || (Array.isArray(hfJson.lines) && hfJson.lines.length > 0))) {
              return hfJson;
            }
          }
        } catch (_) {}
      }
      return null;
    },

    getLyricsCacheWorkerConfig() {
      let cacheEndpoint = CONFIG.getWorkerEndpoint ? CONFIG.getWorkerEndpoint('/lyrics/cache') : null;
      if (!cacheEndpoint) {
        const rawUrl = (
          localStorage.getItem(storage.workerBaseUrlKey) ||
          localStorage.getItem(storage.workerLyricsUrlKey) ||
          ''
        ).trim().replace(/\/+$/, '');
        if (rawUrl) {
          cacheEndpoint = /\/lyrics$/i.test(rawUrl)
            ? `${rawUrl}/cache`
            : `${rawUrl.replace(/\/lyrics\/cache$/i, '')}/lyrics/cache`;
        }
      }
      const workerToken = CONFIG.getWorkerToken
        ? CONFIG.getWorkerToken()
        : (localStorage.getItem(storage.workerTokenKey) || '').trim();
      if (!cacheEndpoint || !workerToken) return null;

      const headers = CONFIG.getWorkerAuthHeaders
        ? CONFIG.getWorkerAuthHeaders({
            'Accept': 'application/json',
            'Content-Type': 'application/json'
          })
        : {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${workerToken}`,
            'X-API-Key': workerToken
          };

      return { cacheEndpoint, headers };
    },

    async fetchLyricsFromD1(trackPath, engine) {
      const cfg = this.getLyricsCacheWorkerConfig();
      if (!cfg || !trackPath) return null;

      try {
        const url = `${cfg.cacheEndpoint}?path=${encodeURIComponent(trackPath)}&engine=${encodeURIComponent(engine || 'standard')}`;
        const res = await fetch(url, {
          method: 'GET',
          headers: cfg.headers,
          cache: 'no-store'
        });
        if (res.status === 404) {
          return { found: false, notFound: true, data: null };
        }
        if (!res.ok) return null;

        const json = await res.json();
        if (json && json.success && json.data) {
          if (typeof json.syncOffsetSec === 'number') {
            json.data.syncOffsetSec = json.syncOffsetSec;
          }
          if (typeof json.updatedAt === 'number') {
            json.data.updatedAt = json.updatedAt;
          }
          return { found: true, notFound: false, data: json.data };
        }
      } catch (_) {}
      return null;
    },

    async saveLyricsToD1(trackPath, engine, lyricsData) {
      const cfg = this.getLyricsCacheWorkerConfig();
      if (!cfg || !trackPath || !lyricsData) return null;

      const normalizedEngine = engine || lyricsData.engine || 'standard';
      const cacheKey = this.getCacheKey(trackPath, normalizedEngine);
      const syncOffsetSec = typeof lyricsData.syncOffsetSec === 'number' ? lyricsData.syncOffsetSec : 0;

      try {
        const res = await fetch(cfg.cacheEndpoint, {
          method: 'PUT',
          headers: cfg.headers,
          cache: 'no-store',
          body: JSON.stringify({
            path: trackPath,
            engine: normalizedEngine,
            syncOffsetSec,
            data: lyricsData
          })
        });
        if (!res.ok) return null;
        const json = await res.json();
        if (json && json.success) {
          this._d1SyncedKeys.add(cacheKey);
          if (typeof json.updatedAt === 'number' && lyricsData.syncOffsetSec === syncOffsetSec) {
            lyricsData.updatedAt = Math.max(lyricsData.updatedAt || 0, json.updatedAt);
            if (window.Trove.utils?.saveLyricsToIDB) {
              window.Trove.utils.saveLyricsToIDB(cacheKey, lyricsData);
            }
          }
          return json;
        }
      } catch (_) {}
      return null;
    },

    scheduleD1LyricsSave(trackPath, engine, lyricsData) {
      if (!trackPath || !lyricsData) return;
      const cacheKey = this.getCacheKey(trackPath, engine || lyricsData.engine || 'standard');
      const existingTimer = this._d1SaveTimers.get(cacheKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        this._d1SaveTimers.delete(cacheKey);
        this.saveLyricsToD1(trackPath, engine, lyricsData);
      }, 450);
      this._d1SaveTimers.set(cacheKey, timer);
    },

    async syncLyricsFromD1Background(track, engine, cacheKey, localData) {
      if (!track || !track.path) return;
      try {
        const res = await this.fetchLyricsFromD1(track.path, engine);
        if (!res) return;

        if (res.notFound) {
          if (localData && !this._d1SyncedKeys.has(cacheKey)) {
            this.saveLyricsToD1(track.path, engine, localData);
          }
          return;
        }

        const remoteData = res.data;
        if (!remoteData) return;
        this._d1SyncedKeys.add(cacheKey);

        const localUpdatedAt = typeof localData?.updatedAt === 'number' ? localData.updatedAt : -1;
        const remoteUpdatedAt = typeof remoteData.updatedAt === 'number' ? remoteData.updatedAt : 0;
        const remoteOffset = typeof remoteData.syncOffsetSec === 'number' ? remoteData.syncOffsetSec : 0;
        const localOffset = typeof localData?.syncOffsetSec === 'number' ? localData.syncOffsetSec : undefined;

        const isRemoteNewer = remoteUpdatedAt > localUpdatedAt;
        const hasMissingLocalOffset = localOffset === undefined && remoteOffset !== 0;
        if (!isRemoteNewer && !hasMissingLocalOffset) return;

        // Avoid overwriting an actively tuned offset waiting for debounce flush
        if (this._d1SaveTimers.has(cacheKey)) return;

        const merged = {
          ...(remoteData.lyrics || (Array.isArray(remoteData.lines) && remoteData.lines.length > 0)
            ? remoteData
            : localData),
          syncOffsetSec: remoteOffset,
          updatedAt: remoteUpdatedAt || Date.now()
        };
        if (!merged.lyrics && Array.isArray(merged.lines)) {
          merged.lyrics = merged.lines.map(l => l.orig).join('\n');
        }

        this.cache.set(cacheKey, merged);
        if (window.Trove.utils?.saveLyricsToIDB) {
          window.Trove.utils.saveLyricsToIDB(cacheKey, merged);
        }

        if (this.currentTrackPath === track.path && this.engine === engine) {
          const offsetOnlyChanged =
            localData &&
            merged.lyrics === localData.lyrics &&
            (merged.lines?.length || 0) === (localData.lines?.length || 0);

          if (offsetOnlyChanged && this.currentData) {
            this.currentData.syncOffsetSec = merged.syncOffsetSec;
            this.currentData.updatedAt = merged.updatedAt;
            this.updateSyncOffsetUI();
            this._lastManualScrollAt = 0;
            this.onTimeUpdate(this.getCurrentPlaybackTime());
          } else {
            this.renderLyrics(merged);
          }
        }
      } catch (_) {}
    },

    async fetchLyrics(forceRefresh = false) {
      const player = window.Trove.player;
      const track = player ? player.currentTrack : null;

      if (!track) {
        this.renderEmpty('No Track Playing', 'Play an audio track to view lyrics.');
        return;
      }

      const activeEngine = this.engine;
      const reqId = ++this._activeRequestId;
      this.currentTrackPath = track.path;
      this.setSyncPickMode(false);
      const cacheKey = this.getCacheKey(track.path, activeEngine);

      // Preserve user-tuned sync offset across forced refreshes
      let preservedSyncOffset = null;
      if (forceRefresh) {
        const cachedExisting = this.cache.get(cacheKey);
        if (typeof cachedExisting?.syncOffsetSec === 'number') {
          preservedSyncOffset = cachedExisting.syncOffsetSec;
        } else if (window.Trove.utils?.getLyricsFromIDB) {
          const idbExisting = await window.Trove.utils.getLyricsFromIDB(cacheKey);
          if (typeof idbExisting?.syncOffsetSec === 'number') {
            preservedSyncOffset = idbExisting.syncOffsetSec;
          }
        }
        if (reqId !== this._activeRequestId) return;
      }

      // 1. In-memory Cache Check
      if (!forceRefresh && this.cache.has(cacheKey)) {
        const memLyrics = this.cache.get(cacheKey);
        this.renderLyrics(memLyrics);
        this.syncLyricsFromD1Background(track, activeEngine, cacheKey, memLyrics);
        return;
      }

      this.setLoading(true, 'Fetching lyrics...');

      try {
        // 2. Offline IndexedDB Cache Check
        if (!forceRefresh && window.Trove.utils?.getLyricsFromIDB) {
          let idbLyrics = await window.Trove.utils.getLyricsFromIDB(cacheKey);
          if (!idbLyrics && activeEngine === 'standard') {
            idbLyrics = await window.Trove.utils.getLyricsFromIDB(track.path);
          }
          if (reqId !== this._activeRequestId) return;
          if (idbLyrics && (idbLyrics.lyrics || (Array.isArray(idbLyrics.lines) && idbLyrics.lines.length > 0))) {
            this.cache.set(cacheKey, idbLyrics);
            this.renderLyrics(idbLyrics);
            this.setLoading(false);
            this.syncLyricsFromD1Background(track, activeEngine, cacheKey, idbLyrics);
            return;
          }
        }

        // 3. Cloudflare D1 Cross-Device Cache Check
        if (!forceRefresh) {
          const d1Res = await this.fetchLyricsFromD1(track.path, activeEngine);
          if (reqId !== this._activeRequestId) return;
          const d1Lyrics = d1Res?.data;
          if (d1Lyrics && (d1Lyrics.lyrics || (Array.isArray(d1Lyrics.lines) && d1Lyrics.lines.length > 0))) {
            if (!d1Lyrics.lyrics && Array.isArray(d1Lyrics.lines)) {
              d1Lyrics.lyrics = d1Lyrics.lines.map(l => l.orig).join('\n');
            }
            this._d1SyncedKeys.add(cacheKey);
            this.cache.set(cacheKey, d1Lyrics);
            if (window.Trove.utils?.saveLyricsToIDB) {
              window.Trove.utils.saveLyricsToIDB(cacheKey, d1Lyrics);
            }
            this.renderLyrics(d1Lyrics);
            this.setLoading(false);
            return;
          }
        }

        const meta = this.parseTrackMetadata(track);
        const state = window.Trove.state || {};
        const repo = state.repo || CONFIG.repo;
        const hfFileName = activeEngine === 'gemini'
          ? `${meta.safeStem}_ai.json`
          : `${meta.safeStem}.json`;

        // 4. Direct Hugging Face Cache Check
        if (!forceRefresh && repo && repo.id) {
          const hfJson = await this.fetchHFCachedLyrics(repo, state.token, hfFileName);
          if (reqId !== this._activeRequestId) return;
          if (hfJson) {
            this.cache.set(cacheKey, hfJson);
            if (window.Trove.utils?.saveLyricsToIDB) {
              window.Trove.utils.saveLyricsToIDB(cacheKey, hfJson);
            }
            this.saveLyricsToD1(track.path, activeEngine, hfJson);
            this.renderLyrics(hfJson);
            this.setLoading(false);
            return;
          }
        }

        const geminiKey = activeEngine === 'gemini' ? this.getGeminiApiKey() : '';
        if (activeEngine === 'gemini' && !geminiKey) {
          this.setLoading(false);
          this.renderEmpty(
            'API Key Needed',
            'Add your API key in Settings to use Auto lyrics (or switch to YouTube).',
            true
          );
          return;
        }

        // 5. Resolve YouTube videoId if available
        let videoId = null;
        if (window.Trove.recommendations && typeof window.Trove.recommendations.resolveVideoId === 'function') {
          videoId = await window.Trove.recommendations.resolveVideoId(track);
        }
        if (reqId !== this._activeRequestId) return;

        // 6. Execute Selected Engine
        const lyricsData = activeEngine === 'gemini'
          ? await this.fetchGeminiLyrics(track, meta, forceRefresh, videoId, geminiKey)
          : await this.fetchStandardLyrics(track, meta, forceRefresh, videoId);

        if (reqId !== this._activeRequestId) return;

        if (lyricsData && (lyricsData.lyrics || (Array.isArray(lyricsData.lines) && lyricsData.lines.length > 0))) {
          if (!lyricsData.lyrics && Array.isArray(lyricsData.lines)) {
            lyricsData.lyrics = lyricsData.lines.map(l => l.orig).join('\n');
          }
          if (preservedSyncOffset !== null && typeof lyricsData.syncOffsetSec !== 'number') {
            lyricsData.syncOffsetSec = preservedSyncOffset;
          }
          if (typeof lyricsData.updatedAt !== 'number') {
            lyricsData.updatedAt = Date.now();
          }
          this.cache.set(cacheKey, lyricsData);
          if (window.Trove.utils?.saveLyricsToIDB) {
            window.Trove.utils.saveLyricsToIDB(cacheKey, lyricsData);
          }
          this.saveLyricsToD1(track.path, activeEngine, lyricsData);

          if (state.token && repo && repo.id && repo.isBucket === false) {
            this.commitLyricsToHF(repo, state.token, hfFileName, lyricsData, meta.cleanName);
          }

          this.renderLyrics(lyricsData);
        } else {
          this.renderEmpty(
            'Lyrics Not Found',
            `Couldn't locate lyrics for "${meta.cleanName}".`
          );
        }
      } catch (err) {
        if (reqId !== this._activeRequestId) return;
        console.error('Lyrics error:', err);
        this.renderEmpty(
          'Failed to Load Lyrics',
          err?.message && activeEngine === 'gemini'
            ? err.message
            : 'Network error or lyrics unavailable. Tap retry to try again.'
        );
      } finally {
        if (reqId === this._activeRequestId) {
          this.setLoading(false);
        }
      }
    },

    async commitLyricsToHF(repo, token, fileName, lyricsData, trackTitle) {
      if (!repo || !token || !fileName || !lyricsData) return;
      const repoId = (
        (CONFIG.storage?.hfRepoKey && localStorage.getItem(CONFIG.storage.hfRepoKey)) ||
        repo.id ||
        'mnswa/trove_dataset'
      ).trim();
      if (!repoId) return;

      try {
        const jsonStr = JSON.stringify(lyricsData, null, 2);
        let encodedContent;
        try {
          const bytes = new TextEncoder().encode(jsonStr);
          let binary = '';
          for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          encodedContent = btoa(binary);
        } catch (_) {
          encodedContent = btoa(unescape(encodeURIComponent(jsonStr)));
        }

        const filePath = `lyrics/${fileName}`;
        const headerLine = JSON.stringify({
          key: 'header',
          value: { summary: `Save lyrics for "${trackTitle || fileName}"`, description: '' }
        });
        const fileLine = JSON.stringify({
          key: 'file',
          value: { path: filePath, content: encodedContent, encoding: 'base64' }
        });
        const ndjsonBody = `${headerLine}\n${fileLine}\n`;

        const branch = repo.branch || 'main';
        const candidateEndpoints = [
          `https://huggingface.co/api/datasets/${repoId}/commit/${encodeURIComponent(branch)}`,
          `https://huggingface.co/api/datasets/${repoId}/commit/main`
        ].filter((u, idx, arr) => arr.indexOf(u) === idx);

        for (const commitUrl of candidateEndpoints) {
          try {
            const res = await fetch(commitUrl, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/x-ndjson'
              },
              body: ndjsonBody
            });
            if (res.ok) return;
          } catch (_) {}
        }
      } catch (err) {
        console.warn('Asynchronous HF lyrics upload note:', err);
      }
    },

    setLoading(loading, labelText = 'Fetching lyrics...') {
      this.isLoading = loading;
      if (this.elements.lyricsLoading) {
        if (loading) {
          if (this.elements.lyricsLoadingLabel) {
            this.elements.lyricsLoadingLabel.innerText = labelText;
          }
          this.elements.lyricsLoading.classList.remove('hidden');
          if (this.elements.lyricsContent) this.elements.lyricsContent.classList.add('hidden');
          if (this.elements.lyricsEmpty) this.elements.lyricsEmpty.classList.add('hidden');
        } else {
          this.elements.lyricsLoading.classList.add('hidden');
        }
      }

      if (this.elements.btnRefreshLyrics) {
        this.elements.btnRefreshLyrics.disabled = loading;
        const icon = this.elements.btnRefreshLyrics.querySelector('i, svg');
        if (icon) {
          icon.classList.toggle('animate-spin', loading);
        }
      }

      if (this.elements.btnRetryLyrics) {
        this.elements.btnRetryLyrics.disabled = loading;
        if (loading) {
          this.elements.btnRetryLyrics.innerHTML = '<span class="inline-flex items-center gap-1.5"><i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i><span>Retrying...</span></span>';
          if (window.lucide) window.lucide.createIcons();
        } else {
          this.elements.btnRetryLyrics.innerText = 'Retry';
        }
      }
    },

    buildRenderableLines(data) {
      if (Array.isArray(data.lines) && data.lines.length > 0) {
        return normalizeStructuredLines(data.lines);
      }
      if (data.syncedLyrics) {
        const parsed = parseLrcString(data.syncedLyrics);
        if (parsed.length > 0) return parsed;
      }
      const plain = String(data.lyrics || data.plainLyrics || '');
      if (!plain.trim()) return [];
      return plain.split(/\r?\n/).map(line => ({
        timeSec: null,
        timeTag: null,
        orig: line,
        roman: null,
        meaning: null
      }));
    },

    renderLyrics(data) {
      if (!this.elements.lyricsContent) return;

      this.currentData = data;
      this.activeLineIdx = -1;
      this._lastManualScrollAt = 0;

      if (this.elements.lyricsEmpty) this.elements.lyricsEmpty.classList.add('hidden');
      if (this.elements.lyricsLoading) this.elements.lyricsLoading.classList.add('hidden');

      const lines = this.buildRenderableLines(data);
      const hasMultiLayer = lines.some(l => Boolean(l.roman || l.meaning));
      const hasSynced = lines.some(l => l.timeSec !== null && Number.isFinite(l.timeSec));
      this.hasSyncedLines = hasSynced;

      if (this.elements.layersDropdownContainer) {
        this.elements.layersDropdownContainer.classList.toggle('hidden', !hasMultiLayer);
      }
      this.updateLayerToggleUI();
      this.updateSyncOffsetUI();

      // Structured multi-layer OR synced lyrics render
      if (hasMultiLayer || hasSynced) {
        this.elements.lyricsContent.classList.remove('whitespace-pre-line');
        const offset = this.getSyncOffset();
        const html = lines.map((line, idx) => {
          if (!line.orig) {
            return '<div class="h-3"></div>';
          }
          const isTimed = line.timeSec !== null && Number.isFinite(line.timeSec);
          const effectiveSec = isTimed ? Math.max(0, line.timeSec + offset) : null;
          const timedAttrs = isTimed
            ? `data-time-sec="${line.timeSec}" title="Jump to ${esc(formatTimeTag(effectiveSec))}"`
            : '';
          const baseStateCls = hasSynced
            ? 'lyric-line-dim'
            : '';
          const cursorCls = isTimed ? 'cursor-pointer' : '';

          const canShowRoman = this.showRoman && Boolean(line.roman);
          const canShowMeaning = this.showMeaning && Boolean(line.meaning);
          // Always render original line if showOrig is on, OR if roman & meaning are both absent for this line
          const canShowOrig = this.showOrig || (!canShowRoman && !canShowMeaning);

          const origHtml = canShowOrig
            ? `<div class="text-sm sm:text-base font-semibold text-black dark:text-[#f3f4f6] leading-snug">${esc(line.orig)}</div>`
            : '';

          // Promote Romanized text to primary weight when Original script is hidden
          const romanCls = canShowOrig
            ? 'text-xs sm:text-[13px] font-medium text-stone-brown dark:text-[#c6ac8f] mt-0.5 leading-snug'
            : 'text-sm sm:text-base font-semibold text-black dark:text-[#f3f4f6] leading-snug';
          const romanHtml = canShowRoman
            ? `<div class="${romanCls}">${esc(line.roman)}</div>`
            : '';

          const meaningCls = (canShowOrig || canShowRoman)
            ? 'text-[11px] sm:text-xs font-normal text-stone-brown/75 dark:text-[#8b95a5] mt-0.5 leading-snug italic'
            : 'text-sm sm:text-base font-medium text-black dark:text-[#f3f4f6] leading-snug';
          const meaningHtml = canShowMeaning
            ? `<div class="${meaningCls}">${esc(line.meaning)}</div>`
            : '';

          return `
            <div class="lyric-line rounded-xl px-3 py-1.5 my-1 ${baseStateCls} ${cursorCls}" data-line-idx="${idx}" ${timedAttrs}>
              ${origHtml}
              ${romanHtml}
              ${meaningHtml}
            </div>
          `;
        }).join('');

        this.elements.lyricsContent.innerHTML = `<div class="flex flex-col items-center">${html}</div>`;
      } else {
        this.elements.lyricsContent.classList.add('whitespace-pre-line');
        this.elements.lyricsContent.innerText = data.lyrics || data.plainLyrics || '';
      }

      this.elements.lyricsContent.classList.remove('hidden');

      if (this.elements.lyricsScrollBody) {
        this.elements.lyricsScrollBody.scrollTop = 0;
      }

      if (hasSynced) {
        this.onTimeUpdate(this.getCurrentPlaybackTime());
        this.startSyncLoop();
      } else {
        this.stopSyncLoop();
      }
    },

    startSyncLoop() {
      if (this._syncRafId) return;
      if (typeof window.requestAnimationFrame !== 'function') return;
      const tick = () => {
        this._syncRafId = null;
        if (this.activeTab !== 'lyrics' || !this.hasSyncedLines) return;
        const player = window.Trove.player;
        const activeEl = player?.getActiveElement?.();
        if (activeEl && !activeEl.paused && !document.hidden && player?.isExpanded) {
          this.onTimeUpdate(activeEl.currentTime || 0);
        }
        this._syncRafId = window.requestAnimationFrame(tick);
      };
      this._syncRafId = window.requestAnimationFrame(tick);
    },

    stopSyncLoop() {
      if (this._syncRafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(this._syncRafId);
      }
      this._syncRafId = null;
    },

    onTimeUpdate(currentTimeSec) {
      if (this.activeTab !== 'lyrics' || !this.hasSyncedLines || !this.elements.lyricsContent) return;
      if (!Number.isFinite(currentTimeSec)) return;

      const lineEls = this.elements.lyricsContent.querySelectorAll('.lyric-line[data-time-sec]');
      if (!lineEls || lineEls.length === 0) return;

      const adjustedTime = currentTimeSec - this.getSyncOffset();
      let matchedIdx = -1;
      let bestTime = -1;
      for (let i = 0; i < lineEls.length; i++) {
        const t = parseFloat(lineEls[i].dataset.timeSec);
        if (Number.isFinite(t) && t <= adjustedTime + 0.12 && t >= bestTime) {
          bestTime = t;
          matchedIdx = i;
        }
      }

      if (matchedIdx === this.activeLineIdx) return;

      const prevEl = this.activeLineIdx >= 0 ? lineEls[this.activeLineIdx] : null;
      if (prevEl) {
        prevEl.classList.remove('lyric-line-active');
        prevEl.classList.add('lyric-line-dim');
      }

      this.activeLineIdx = matchedIdx;
      const nextEl = matchedIdx >= 0 ? lineEls[matchedIdx] : null;
      if (nextEl) {
        nextEl.classList.remove('lyric-line-dim');
        nextEl.classList.add('lyric-line-active');

        if (Date.now() - this._lastManualScrollAt > 3500 && this.elements.lyricsScrollBody) {
          try {
            const container = this.elements.lyricsScrollBody;
            const targetTop = nextEl.offsetTop - (container.clientHeight / 2) + (nextEl.offsetHeight / 2);
            container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
          } catch (_) {}
        }
      }
    },

    renderEmpty(title, message, showSettingsBtn = false) {
      this.currentData = null;
      this.hasSyncedLines = false;
      this.activeLineIdx = -1;
      this.stopSyncLoop();

      if (this.elements.lyricsContent) this.elements.lyricsContent.classList.add('hidden');
      if (this.elements.lyricsLoading) this.elements.lyricsLoading.classList.add('hidden');
      if (this.elements.layersDropdownContainer) this.elements.layersDropdownContainer.classList.add('hidden');
      if (this.elements.layersDropdown) this.elements.layersDropdown.classList.add('hidden');
      if (this.elements.lyricsSyncAdjust) this.elements.lyricsSyncAdjust.classList.add('hidden');
      if (this.elements.btnTapSync) this.elements.btnTapSync.classList.add('hidden');

      if (this.elements.lyricsEmpty) {
        this.elements.lyricsEmpty.classList.remove('hidden');
        if (this.elements.lyricsEmptyMessage) {
          this.elements.lyricsEmptyMessage.innerText = message || title;
        }
      }

      if (this.elements.btnOpenSettings) {
        this.elements.btnOpenSettings.classList.toggle('hidden', !showSettingsBtn);
      }
    },

    copyLyrics() {
      let text = '';
      if (this.currentData && Array.isArray(this.currentData.lines) && this.currentData.lines.length > 0) {
        text = this.currentData.lines
          .map((l) => {
            const parts = [];
            const canRoman = this.showRoman && Boolean(l.roman);
            const canMeaning = this.showMeaning && Boolean(l.meaning);
            if (this.showOrig || (!canRoman && !canMeaning)) parts.push(l.orig);
            if (canRoman) parts.push(l.roman);
            if (canMeaning) parts.push(`(${l.meaning})`);
            return parts.join('\n');
          })
          .join('\n\n');
      } else {
        text = this.elements.lyricsContent?.innerText || '';
      }

      if (!text) {
        if (showToast) showToast('No lyrics available to copy');
        return;
      }

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
          if (showToast) showToast('Lyrics copied to clipboard!');
        }).catch(() => {
          if (showToast) showToast('Could not copy lyrics');
        });
      }
    }
  };

  window.Trove.lyrics = LyricsManager;
})();
