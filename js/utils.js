/**
 * Trove Media Vault - Utility Functions & Motion Suite
 * Shared helpers, formatters, animations, and IndexedDB blob persistence.
 */
(function() {
  window.Trove = window.Trove || {};

  const CONFIG = window.APP_CONFIG || {};
  const extensions = CONFIG.extensions || {};
  const storage = CONFIG.storage || {};

  const MUSIC_EXTENSIONS = new Set(extensions.music || ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus']);
  const VIDEO_EXTENSIONS = new Set(extensions.video || ['mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv', 'm4v']);
  const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico']);
  const TEXT_EXTENSIONS = new Set(['txt', 'md', 'json', 'csv', 'yaml', 'yml', 'xml', 'log']);

  // Classify File Type by Extension
  function getFileInfo(path, isDir = false) {
    if (isDir) {
      return { category: 'folder', label: 'Folder', ext: '', icon: 'folder' };
    }

    const segments = path.split('/');
    const filename = segments[segments.length - 1];
    const dotIndex = filename.lastIndexOf('.');

    let ext = '';
    if (dotIndex > 0 && dotIndex < filename.length - 1) {
      ext = filename.slice(dotIndex + 1).toLowerCase();
    }

    if (MUSIC_EXTENSIONS.has(ext)) {
      return { category: 'music', label: ext.toUpperCase(), ext, icon: 'music' };
    }
    if (VIDEO_EXTENSIONS.has(ext)) {
      return { category: 'video', label: ext.toUpperCase(), ext, icon: 'video' };
    }
    if (TEXT_EXTENSIONS.has(ext)) {
      return { category: 'document', label: ext.toUpperCase(), ext, icon: 'file-text' };
    }
    if (IMAGE_EXTENSIONS.has(ext)) {
      return { category: 'image', label: ext.toUpperCase(), ext, icon: 'image' };
    }

    return { category: 'other', label: ext ? ext.toUpperCase() : 'FILE', ext, icon: 'file' };
  }

  // Format File Size
  function formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  // Format Seconds into mm:ss
  function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  }

  // Format Duration string or seconds
  function formatDuration(sec) {
    if (!sec || isNaN(sec)) return '--:--';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  // Format Relative Time (e.g., '2m ago', '3h ago', 'Yesterday', 'Oct 31')
  function formatRelativeTime(timestamp) {
    if (!timestamp) return '';
    let ms = typeof timestamp === 'string' ? Date.parse(timestamp) : (timestamp < 1e11 ? timestamp * 1000 : timestamp);
    if (!ms || isNaN(ms)) return '';
    const diff = Math.floor((Date.now() - ms) / 1000);
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 86400 * 2) return 'Yesterday';
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { 
      month: 'short', 
      day: 'numeric', 
      year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined 
    });
  }

  // Escape HTML helper
  function escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // YouTube and Media URL Cleaner (Preserves playlists/Mixes & channel URLs while stripping tracking params)
  function cleanYouTubeUrl(urlStr) {
    if (!urlStr) return '';
    let trimmed = urlStr.trim();
    if (!trimmed) return '';

    // If bare 11-char video ID
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
      return `https://www.youtube.com/watch?v=${trimmed}`;
    }

    let parsedUrl = trimmed;
    if (!/^https?:\/\//i.test(parsedUrl) && (parsedUrl.includes('youtube.com') || parsedUrl.includes('youtu.be') || parsedUrl.includes('.'))) {
      parsedUrl = 'https://' + parsedUrl;
    }

    const extractVidFromStr = (str) => {
      const m = str.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/i);
      return m && m[1] ? m[1] : null;
    };

    try {
      const u = new URL(parsedUrl);
      const hostname = u.hostname.toLowerCase();
      const isYouTubeHost = hostname.includes('youtube.com') || hostname === 'youtu.be' || hostname.endsWith('.youtu.be');

      if (isYouTubeHost) {
        const ytHost = hostname.startsWith('music.') ? 'music.youtube.com' : 'www.youtube.com';
        const rawListId = (u.searchParams.get('list') || '').trim();
        const listId = /^[a-zA-Z0-9_-]+$/.test(rawListId) ? rawListId : '';

        let videoId = (u.searchParams.get('v') || '').trim();
        if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
          videoId = extractVidFromStr(u.toString()) || '';
        }

        if (listId) {
          if (/^RD/i.test(listId)) {
            let mixVid = videoId;
            if (!mixVid) {
              const seedMatch = listId.match(/^(?:RDAMVM|RD)([a-zA-Z0-9_-]{11})$/i);
              if (seedMatch && seedMatch[1]) {
                mixVid = seedMatch[1];
              }
            }
            if (mixVid) {
              return `https://${ytHost}/watch?v=${mixVid}&list=${listId}`;
            }
            const hasPlaynext = u.searchParams.get('playnext') === '1' || /^RD(?:EM|MM|CM|QM|GM|KM)/i.test(listId);
            return `https://${ytHost}/playlist?list=${listId}${hasPlaynext ? '&playnext=1' : ''}`;
          }
          return `https://${ytHost}/playlist?list=${listId}`;
        }

        if (videoId) {
          if (u.pathname.toLowerCase().includes('/shorts/')) {
            return `https://www.youtube.com/shorts/${videoId}`;
          }
          return `https://www.youtube.com/watch?v=${videoId}`;
        }
      }

      const trackingParams = ['si', 'su', 'feature', 'pp', 'igsh', 'fbclid', 'gclid', 'ref', 'source'];
      trackingParams.forEach(p => u.searchParams.delete(p));
      Array.from(u.searchParams.keys()).forEach(key => {
        if (/^utm_/i.test(key)) {
          u.searchParams.delete(key);
        }
      });
      return u.toString();
    } catch (_) {
      const listMatch = trimmed.match(/[?&]list=([a-zA-Z0-9_-]+)/i);
      const vid = extractVidFromStr(trimmed);
      if (listMatch && listMatch[1]) {
        const listId = listMatch[1];
        const ytHost = trimmed.toLowerCase().includes('music.youtube.com') ? 'music.youtube.com' : 'www.youtube.com';
        if (/^RD/i.test(listId)) {
          let mixVid = vid;
          if (!mixVid) {
            const seedMatch = listId.match(/^(?:RDAMVM|RD)([a-zA-Z0-9_-]{11})$/i);
            if (seedMatch && seedMatch[1]) mixVid = seedMatch[1];
          }
          if (mixVid) {
            return `https://${ytHost}/watch?v=${mixVid}&list=${listId}`;
          }
          const hasPlaynext = /[?&]playnext=1(?:&|$)/i.test(trimmed) || /^RD(?:EM|MM|CM|QM|GM|KM)/i.test(listId);
          return `https://${ytHost}/playlist?list=${listId}${hasPlaynext ? '&playnext=1' : ''}`;
        }
        return `https://${ytHost}/playlist?list=${listId}`;
      }
      if (vid) {
        if (trimmed.toLowerCase().includes('/shorts/')) {
          return `https://www.youtube.com/shorts/${vid}`;
        }
        return `https://www.youtube.com/watch?v=${vid}`;
      }
      return trimmed
        .replace(/([?&])(?:si|su|feature|pp|igsh|fbclid|gclid|utm_[a-zA-Z0-9_]+)=[^&\s#]+/gi, '$1')
        .replace(/[?&]+$/, '')
        .replace(/\?&/, '?');
    }
  }

  function cleanAllInputUrls(text) {
    if (!text) return '';
    return text.split('\n').map(line => {
      const trimmedLine = line.trim();
      if (!trimmedLine || trimmedLine.startsWith('#')) return line;
      return line.split(/\s+/).map(token => {
        if (!token) return '';
        if (token.includes('youtu.be') || token.includes('youtube.com') || /^[a-zA-Z0-9_-]{11}$/.test(token) || /[?&](?:si|su|feature|pp|igsh|utm_)/i.test(token)) {
          return cleanYouTubeUrl(token);
        }
        return token;
      }).filter(Boolean).join(' ');
    }).join('\n');
  }

  function extractYouTubeId(url) {
    if (!url) return null;
    const match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/i);
    return match ? match[1] : null;
  }

  // Extract and clean all YouTube URLs from text, URL strings, or an array of inputs (supports Android share intents)
  function extractYouTubeUrls(input) {
    if (!input) return [];
    const inputs = Array.isArray(input) ? input : [input];
    const found = [];
    const seen = new Set();

    const addIfValid = (candidate) => {
      if (!candidate) return;
      const cleanCand = candidate.trim().replace(/[.,;:!?)\]]+$/, '');
      const cleaned = cleanYouTubeUrl(cleanCand);
      if (cleaned && (cleaned.includes('youtube.com') || cleaned.includes('youtu.be')) && !seen.has(cleaned)) {
        seen.add(cleaned);
        found.push(cleaned);
      }
    };

    for (const item of inputs) {
      if (!item || typeof item !== 'string') continue;
      const text = item.trim();
      if (!text) continue;

      // 1. Direct URL regex match
      const urlMatches = text.match(/https?:\/\/[^\s"'<>]+/gi);
      if (urlMatches) {
        for (const m of urlMatches) {
          addIfValid(m);
        }
      }

      // 2. Tokenized match (for youtu.be/xxx or www.youtube.com/xxx without https, or bare 11-char IDs)
      const tokens = text.split(/\s+/);
      for (const token of tokens) {
        if (/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/[^\s]+/i.test(token)) {
          addIfValid(token);
        } else if (/^[a-zA-Z0-9_-]{11}$/.test(token)) {
          addIfValid(token);
        }
      }
    }

    return found;
  }

  // Toast Notification
  let toastTimer = null;
  function showToast(message, duration = 3000) {
    let toast = document.getElementById('trove-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'trove-toast';
      document.body.appendChild(toast);
    }
    toast.className = 'fixed bottom-24 sm:bottom-20 left-1/2 -translate-x-1/2 z-[140] px-5 py-3 sm:px-6 sm:py-3.5 max-w-[90vw] sm:max-w-md bg-jet-black/95 dark:bg-[#1a1f2c]/95 backdrop-blur-md border border-stone-brown/30 dark:border-[#3a4459] text-white dark:text-[#f3f4f6] text-xs sm:text-sm font-semibold rounded-full shadow-[0_12px_36px_rgba(0,0,0,0.35)] dark:shadow-[0_12px_36px_rgba(0,0,0,0.7)] transition-all duration-300 pointer-events-none opacity-0 translate-y-4 select-none flex items-center gap-2.5 overflow-hidden';
    toast.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-emerald-400 shrink-0 shadow-[0_0_8px_rgba(52,211,153,0.8)]"></span><span class="truncate min-w-0 font-medium">${escapeHtml(message)}</span>`;
    toast.classList.remove('opacity-0', 'translate-y-4');
    toast.classList.add('opacity-100', 'translate-y-0');

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('opacity-100', 'translate-y-0');
      toast.classList.add('opacity-0', 'translate-y-4');
    }, duration);
  }

  // Exit Toast Display Helper
  let exitToastTimeout = null;
  function showExitToast(message = 'Press back again to exit') {
    const toast = document.getElementById('trove-exit-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.remove('opacity-0', 'translate-y-3');
    toast.classList.add('opacity-100', 'translate-y-0');

    if (exitToastTimeout) clearTimeout(exitToastTimeout);
    exitToastTimeout = setTimeout(() => {
      toast.classList.remove('opacity-100', 'translate-y-0');
      toast.classList.add('opacity-0', 'translate-y-3');
    }, 2000);
  }

  // =========================================================================
  // MOTION ANIMATION SUITE (Cubic-Bezier Springs & Micro-Interactions)
  // =========================================================================
  const MotionAnim = {
    isAvailable() {
      return typeof window.Motion !== 'undefined' && typeof window.Motion.animate === 'function';
    },

    // 1. App Launch Intro
    playAppIntro() {
      if (!this.isAvailable()) return;
      try {
        const { animate } = window.Motion;
        const header = document.querySelector('header');
        if (header) {
          animate(header, { transform: ['translateY(-16px)', 'translateY(0px)'], opacity: [0, 1] }, { duration: 0.38, easing: [0.22, 1, 0.36, 1] });
        }
        const controls = document.querySelector('main > div:first-child');
        if (controls) {
          animate(controls, { transform: ['translateY(-8px)', 'translateY(0px)'], opacity: [0, 1] }, { duration: 0.35, delay: 0.08, easing: 'ease-out' });
        }
        const fileContainer = document.getElementById('file-list')?.parentElement;
        if (fileContainer) {
          animate(fileContainer, { transform: ['translateY(12px)', 'translateY(0px)'], opacity: [0, 1] }, { duration: 0.4, delay: 0.12, easing: [0.22, 1, 0.36, 1] });
        }
      } catch (err) {
        console.warn('App intro animation warning:', err);
      }
    },

    // 2. File list rows subtle stagger entrance
    animateFileList(container) {
      const fileListEl = container || document.getElementById('file-list');
      if (!this.isAvailable() || !fileListEl) return;
      try {
        const { animate } = window.Motion;
        const stagger = window.Motion.stagger || ((val) => (i) => i * val);
        const rows = fileListEl.querySelectorAll('.file-row-wrapper, .file-row');
        if (!rows || rows.length === 0) return;

        const visibleSlice = Array.from(rows).slice(0, 30);
        animate(
          visibleSlice,
          { transform: ['translateY(8px)', 'translateY(0px)'], opacity: [0, 1] },
          { delay: stagger(0.016), duration: 0.22, easing: 'ease-out' }
        );
      } catch (err) {
        console.warn('File list animation warning:', err);
      }
    },

    // 3. Tactile micro-pop
    pulseButton(btn) {
      if (!this.isAvailable() || !btn) return;
      try {
        const { animate } = window.Motion;
        animate(btn, { transform: ['scale(0.88)', 'scale(1.08)', 'scale(1)'] }, { duration: 0.24, easing: 'ease-out' });
      } catch (_) {}
    },

    // 4. Bottom Play Bar Spring Slide-In
    animateBottomBar(barEl) {
      const el = barEl || document.getElementById('bottom-play-bar');
      if (!this.isAvailable() || !el) return;
      try {
        const { animate } = window.Motion;
        animate(
          el,
          { transform: ['translateY(60px)', 'translateY(0px)'], opacity: [0, 1] },
          { duration: 0.38, easing: [0.32, 0.72, 0, 1] }
        );
      } catch (_) {}
    },

    // 5. Fullscreen / Expanded Player Sheet Opening
    animateExpandedOpen(playerEl, coverArtEl) {
      const el = playerEl || document.getElementById('expanded-player');
      const art = coverArtEl || document.getElementById('expanded-cover-art');
      if (!this.isAvailable() || !el) return;
      try {
        const { animate } = window.Motion;
        animate(
          el,
          { transform: ['translateY(100%)', 'translateY(0%)'] },
          { duration: 0.36, easing: [0.32, 0.72, 0, 1] }
        );
        if (art) {
          animate(
            art,
            { transform: ['scale(0.93)', 'scale(1)'], opacity: [0.7, 1] },
            { duration: 0.35, delay: 0.08, easing: 'ease-out' }
          );
        }
      } catch (_) {}
    },

    // 6. Fullscreen / Expanded Player Sheet Closing
    animateExpandedClose(playerEl, onDone) {
      const el = playerEl || document.getElementById('expanded-player');
      if (!this.isAvailable() || !el) {
        if (onDone) onDone();
        return;
      }
      try {
        const { animate } = window.Motion;
        const anim = animate(
          el,
          { transform: ['translateY(0%)', 'translateY(100%)'] },
          { duration: 0.24, easing: [0.32, 0.72, 0, 1] }
        );
        if (anim && anim.finished) {
          anim.finished.then(() => { if (onDone) onDone(); }).catch(() => { if (onDone) onDone(); });
        } else {
          setTimeout(() => { if (onDone) onDone(); }, 250);
        }
      } catch (_) {
        if (onDone) onDone();
      }
    },

    // 7. Track Artwork Crossfade
    animateTrackArt() {
      if (!this.isAvailable()) return;
      try {
        const { animate } = window.Motion;
        const expandedImg = document.getElementById('expanded-cover-img');
        const barImg = document.getElementById('bar-thumb-img');
        if (expandedImg && !expandedImg.classList.contains('hidden')) {
          animate(expandedImg, { transform: ['scale(0.95)', 'scale(1)'], opacity: [0.7, 1] }, { duration: 0.28, easing: 'ease-out' });
        }
        if (barImg && !barImg.classList.contains('hidden')) {
          animate(barImg, { transform: ['scale(0.9)', 'scale(1)'], opacity: [0.7, 1] }, { duration: 0.22, easing: 'ease-out' });
        }
      } catch (_) {}
    },

    // 8. Modal Entrance
    animateModalIn(modalEl) {
      if (!this.isAvailable() || !modalEl) return;
      try {
        const { animate } = window.Motion;
        const card = modalEl.firstElementChild;
        animate(modalEl, { opacity: [0, 1] }, { duration: 0.18, easing: 'ease-out' });
        if (card) {
          animate(card, { transform: ['scale(0.94) translateY(12px)', 'scale(1) translateY(0px)'] }, { duration: 0.26, easing: [0.22, 1, 0.36, 1] });
        }
      } catch (_) {}
    },

    // 9. Modal Exit
    animateModalOut(modalEl, onDone) {
      if (!this.isAvailable() || !modalEl) {
        if (onDone) onDone();
        return;
      }
      try {
        const { animate } = window.Motion;
        const card = modalEl.firstElementChild;
        if (card) {
          animate(card, { transform: ['scale(1) translateY(0px)', 'scale(0.95) translateY(8px)'] }, { duration: 0.14, easing: 'ease-in' });
        }
        const anim = animate(modalEl, { opacity: [1, 0] }, { duration: 0.15, easing: 'ease-in' });
        if (anim && anim.finished) {
          anim.finished.then(() => { if (onDone) onDone(); }).catch(() => { if (onDone) onDone(); });
        } else {
          setTimeout(() => { if (onDone) onDone(); }, 160);
        }
      } catch (_) {
        if (onDone) onDone();
      }
    },

    // 10. Bottom Sheet Entrance
    animateSheetIn(sheetEl) {
      if (!this.isAvailable() || !sheetEl) return;
      try {
        const { animate } = window.Motion;
        const card = sheetEl.querySelector('.relative') || sheetEl.firstElementChild;
        animate(sheetEl, { opacity: [0, 1] }, { duration: 0.16, easing: 'ease-out' });
        if (card) {
          animate(card, { transform: ['translateY(100%)', 'translateY(0%)'] }, { duration: 0.28, easing: [0.32, 0.72, 0, 1] });
        }
      } catch (_) {}
    },

    // 11. Bottom Sheet Exit
    animateSheetOut(sheetEl, onDone) {
      if (!this.isAvailable() || !sheetEl) {
        if (onDone) onDone();
        return;
      }
      try {
        const { animate } = window.Motion;
        const card = sheetEl.querySelector('.relative') || sheetEl.firstElementChild;
        if (card) {
          animate(card, { transform: ['translateY(0%)', 'translateY(100%)'] }, { duration: 0.2, easing: [0.32, 0.72, 0, 1] });
        }
        const anim = animate(sheetEl, { opacity: [1, 0] }, { duration: 0.18, easing: 'ease-in' });
        if (anim && anim.finished) {
          anim.finished.then(() => { if (onDone) onDone(); }).catch(() => { if (onDone) onDone(); });
        } else {
          setTimeout(() => { if (onDone) onDone(); }, 200);
        }
      } catch (_) {
        if (onDone) onDone();
      }
    },

    // 12. Top Drawer Entrance
    animateTopDrawerIn(drawerEl) {
      if (!this.isAvailable() || !drawerEl) return;
      try {
        const { animate } = window.Motion;
        const card = drawerEl.querySelector('.relative') || drawerEl.firstElementChild;
        animate(drawerEl, { opacity: [0, 1] }, { duration: 0.16, easing: 'ease-out' });
        if (card) {
          animate(card, { transform: ['translateY(-100%)', 'translateY(0%)'] }, { duration: 0.28, easing: [0.32, 0.72, 0, 1] });
        }
      } catch (_) {}
    },

    // 13. Top Drawer Exit
    animateTopDrawerOut(drawerEl, onDone) {
      if (!this.isAvailable() || !drawerEl) {
        if (onDone) onDone();
        return;
      }
      try {
        const { animate } = window.Motion;
        const card = drawerEl.querySelector('.relative') || drawerEl.firstElementChild;
        if (card) {
          animate(card, { transform: ['translateY(0%)', 'translateY(-100%)'] }, { duration: 0.2, easing: [0.32, 0.72, 0, 1] });
        }
        const anim = animate(drawerEl, { opacity: [1, 0] }, { duration: 0.18, easing: 'ease-in' });
        if (anim && anim.finished) {
          anim.finished.then(() => { if (onDone) onDone(); }).catch(() => { if (onDone) onDone(); });
        } else {
          setTimeout(() => { if (onDone) onDone(); }, 200);
        }
      } catch (_) {
        if (onDone) onDone();
      }
    }
  };

  // =========================================================================
  // PERSISTENT INDEXEDDB STORAGE (Media Blobs, Thumbnails & Lyrics)
  // =========================================================================
  const IDB_NAME = 'TroveMediaStorage';
  const IDB_VERSION = 3;
  const IDB_STORE_MEDIA = 'media_blobs';
  const IDB_STORE_THUMBS = 'thumbnails';
  const IDB_STORE_LYRICS = 'lyrics';
  const MAX_THUMB_CACHE = storage.maxCachedThumbnails || 50;

  function getDeviceMaxMediaCache() {
    try {
      const custom = localStorage.getItem('trove_device_max_media_cache');
      if (custom !== null) {
        const val = parseInt(custom, 10);
        if (!isNaN(val) && val >= 1) return val;
      }
    } catch (_) {}
    return storage.maxMediaBlobs || 10;
  }

  function setDeviceMaxMediaCache(num) {
    try {
      const n = Math.max(1, Math.min(200, parseInt(num, 10) || 10));
      localStorage.setItem('trove_device_max_media_cache', String(n));
      return n;
    } catch (_) {
      return 10;
    }
  }

  let idbPromise = null;
  function getIDB() {
    if (!idbPromise) {
      idbPromise = new Promise((resolve) => {
        if (!('indexedDB' in window)) {
          resolve(null);
          return;
        }
        try {
          const request = indexedDB.open(IDB_NAME, IDB_VERSION);
          request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(IDB_STORE_MEDIA)) {
              const store = db.createObjectStore(IDB_STORE_MEDIA, { keyPath: 'path' });
              store.createIndex('cachedAt', 'cachedAt', { unique: false });
            }
            if (!db.objectStoreNames.contains(IDB_STORE_THUMBS)) {
              const thumbStore = db.createObjectStore(IDB_STORE_THUMBS, { keyPath: 'path' });
              thumbStore.createIndex('cachedAt', 'cachedAt', { unique: false });
            }
            if (!db.objectStoreNames.contains(IDB_STORE_LYRICS)) {
              const lyricsStore = db.createObjectStore(IDB_STORE_LYRICS, { keyPath: 'path' });
              lyricsStore.createIndex('cachedAt', 'cachedAt', { unique: false });
            }
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => resolve(null);
        } catch (e) {
          resolve(null);
        }
      });
    }
    return idbPromise;
  }

  async function saveThumbnailBlobToIDB(path, blob) {
    try {
      const db = await getIDB();
      if (!db) return;
      const tx = db.transaction(IDB_STORE_THUMBS, 'readwrite');
      const store = tx.objectStore(IDB_STORE_THUMBS);
      store.put({ path, blob, cachedAt: Date.now() });

      const getAllReq = store.index('cachedAt').getAll();
      getAllReq.onsuccess = () => {
        const records = getAllReq.result;
        if (records && records.length > MAX_THUMB_CACHE) {
          records.sort((a, b) => (a.cachedAt || 0) - (b.cachedAt || 0));
          const excess = records.length - MAX_THUMB_CACHE;
          const deleteTx = db.transaction(IDB_STORE_THUMBS, 'readwrite');
          const deleteStore = deleteTx.objectStore(IDB_STORE_THUMBS);
          for (let i = 0; i < excess; i++) {
            deleteStore.delete(records[i].path);
          }
        }
      };
    } catch (e) {
      console.warn('Could not save thumbnail blob to IndexedDB:', e);
    }
  }

  async function getThumbnailBlobFromIDB(path) {
    try {
      const db = await getIDB();
      if (!db) return null;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_THUMBS, 'readonly');
        const store = tx.objectStore(IDB_STORE_THUMBS);
        const req = store.get(path);
        req.onsuccess = () => resolve(req.result ? req.result.blob : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function saveMediaToIDB(path, blob) {
    try {
      const db = await getIDB();
      if (!db) return;
      const tx = db.transaction(IDB_STORE_MEDIA, 'readwrite');
      const store = tx.objectStore(IDB_STORE_MEDIA);
      store.put({ path, blob, cachedAt: Date.now() });

      const maxLimit = getDeviceMaxMediaCache();
      const getAllReq = store.index('cachedAt').getAll();
      getAllReq.onsuccess = () => {
        const records = getAllReq.result;
        if (records && records.length > maxLimit) {
          records.sort((a, b) => (a.cachedAt || 0) - (b.cachedAt || 0));
          const excess = records.length - maxLimit;
          const deleteTx = db.transaction(IDB_STORE_MEDIA, 'readwrite');
          const deleteStore = deleteTx.objectStore(IDB_STORE_MEDIA);
          for (let i = 0; i < excess; i++) {
            deleteStore.delete(records[i].path);
          }
        }
      };
    } catch (e) {
      console.warn('IDB write failed:', e);
    }
  }

  async function getMediaFromIDB(path) {
    try {
      const db = await getIDB();
      if (!db) return null;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_MEDIA, 'readonly');
        const store = tx.objectStore(IDB_STORE_MEDIA);
        const req = store.get(path);
        req.onsuccess = () => resolve(req.result ? req.result.blob : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function getAllDownloadedMediaPaths() {
    try {
      const db = await getIDB();
      if (!db) return [];
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_MEDIA, 'readonly');
        const store = tx.objectStore(IDB_STORE_MEDIA);
        const req = store.getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    } catch (e) {
      return [];
    }
  }

  async function clearMediaIDB() {
    try {
      const db = await getIDB();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_MEDIA, 'readwrite');
        const store = tx.objectStore(IDB_STORE_MEDIA);
        const req = store.clear();
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }

  async function clearThumbsIDB() {
    try {
      const db = await getIDB();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_THUMBS, 'readwrite');
        const store = tx.objectStore(IDB_STORE_THUMBS);
        const req = store.clear();
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }

  // =========================================================================
  // PERSISTENT LYRICS STORAGE (IndexedDB Cache)
  // =========================================================================
  async function saveLyricsToIDB(path, data) {
    if (!path || !data) return;
    try {
      const db = await getIDB();
      if (!db) return;
      const tx = db.transaction(IDB_STORE_LYRICS, 'readwrite');
      const store = tx.objectStore(IDB_STORE_LYRICS);
      store.put({ path, data, cachedAt: Date.now() });
    } catch (e) {
      console.warn('IDB lyrics write failed:', e);
    }
  }

  async function getLyricsFromIDB(path) {
    if (!path) return null;
    try {
      const db = await getIDB();
      if (!db) return null;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_LYRICS, 'readonly');
        const store = tx.objectStore(IDB_STORE_LYRICS);
        const req = store.get(path);
        req.onsuccess = () => resolve(req.result ? req.result.data : null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function clearLyricsIDB() {
    try {
      const db = await getIDB();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE_LYRICS, 'readwrite');
        const store = tx.objectStore(IDB_STORE_LYRICS);
        const req = store.clear();
        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }

  // =========================================================================
  // FAVORITES / LIKED SONGS (Local State & Sync Dispatcher)
  // =========================================================================
  function getFavorites() {
    try {
      const raw = localStorage.getItem('trove_favorites');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function isFavorite(path) {
    if (!path) return false;
    const favs = getFavorites();
    return favs.includes(path);
  }

  function toggleFavorite(path) {
    if (!path) return false;
    try {
      let favs = getFavorites();
      let isFav = false;
      if (favs.includes(path)) {
        favs = favs.filter(p => p !== path);
        isFav = false;
      } else {
        favs.push(path);
        isFav = true;
      }
      localStorage.setItem('trove_favorites', JSON.stringify(favs));
      window.dispatchEvent(new CustomEvent('trove:favorites-changed', {
        detail: { path, isFavorite: isFav, favorites: favs }
      }));
      return isFav;
    } catch (_) {
      return false;
    }
  }

  function updateUrlParams(updates) {
    try {
      if (!window.history || !window.history.replaceState) return;
      const url = new URL(window.location.href);
      for (const [k, v] of Object.entries(updates || {})) {
        if (v === null || v === undefined || v === '') {
          url.searchParams.delete(k);
        } else {
          url.searchParams.set(k, String(v));
        }
      }
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState(window.history.state, '', nextUrl);
    } catch (_) {}
  }

  // Export to Trove namespace
  window.Trove.utils = {
    getFileInfo,
    formatBytes,
    formatTime,
    formatDuration,
    formatRelativeTime,
    escapeHtml,
    cleanYouTubeUrl,
    cleanAllInputUrls,
    extractYouTubeId,
    extractYouTubeUrls,
    showToast,
    showExitToast,
    MotionAnim,
    getIDB,
    getDeviceMaxMediaCache,
    setDeviceMaxMediaCache,
    saveThumbnailBlobToIDB,
    getThumbnailBlobFromIDB,
    clearThumbsIDB,
    saveMediaToIDB,
    getMediaFromIDB,
    getAllDownloadedMediaPaths,
    clearMediaIDB,
    saveLyricsToIDB,
    getLyricsFromIDB,
    clearLyricsIDB,
    getFavorites,
    isFavorite,
    toggleFavorite,
    updateUrlParams
  };

  // Backwards compatibility alias
  window.MotionAnim = MotionAnim;
})();

