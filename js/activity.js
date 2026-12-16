/**
 * Trove Media Vault - Ingestion Activity Monitor
 * Real-time adaptive monitoring (while drawer is open) with dual-channel D1 + GitHub Actions sync,
 * pipeline stage tracking, run history switcher, queue filters, and Retry Failed / Sync Library controls.
 */
(function() {
  window.Trove = window.Trove || {};

  const CONFIG = window.APP_CONFIG || {};
  const storage = CONFIG.storage || {};
  const { MotionAnim, formatDuration, formatBytes, escapeHtml, showToast } = window.Trove.utils || {};

  const ActivityManager = {
    elements: {},
    currentRunId: null,
    isLoading: false,
    activeFilter: 'all',
    lastRun: null,
    lastItems: [],
    _pollTimer: null,
    _elapsedTimer: null,
    _lastRenderedStatus: null,
    _lastSyncedRunId: null,
    _hasPinnedRun: false,

    get isOpen() {
      return this.elements.modal && this.elements.modal.style.display === 'flex';
    },

    init() {
      this.elements = {
        modal: document.getElementById('activity-modal'),
        backdrop: document.getElementById('activity-backdrop'),
        closeBtn: document.getElementById('close-activity-modal-btn'),
        dismissBtn: document.getElementById('dismiss-activity-btn'),
        refreshBtn: document.getElementById('refresh-activity-btn'),
        refreshIcon: document.getElementById('activity-refresh-icon'),
        activityBtn: document.getElementById('activity-btn'),
        activityBtnDot: document.getElementById('activity-btn-dot'),
        mobileActivityBtn: document.getElementById('mobile-activity-btn'),
        activityStatusPill: document.getElementById('activity-status-pill'),
        activityPulseDot: document.getElementById('activity-pulse-dot'),
        activityStageBar: document.getElementById('activity-stage-bar'),
        activityHistorySelect: document.getElementById('activity-history-select'),
        activityStepInfo: document.getElementById('activity-step-info'),
        activityTimeElapsed: document.getElementById('activity-time-elapsed'),
        activityProgressBar: document.getElementById('activity-progress-bar'),
        activityCounts: document.getElementById('activity-counts'),
        activityGithubLink: document.getElementById('activity-github-link'),
        activityMetaBadges: document.getElementById('activity-meta-badges'),
        activityQuickActions: document.getElementById('activity-quick-actions'),
        btnRetryFailed: document.getElementById('btn-activity-retry-failed'),
        btnRetryLabel: document.getElementById('btn-activity-retry-label'),
        btnSyncLibrary: document.getElementById('btn-activity-sync-library'),
        btnResolveRun: document.getElementById('btn-activity-resolve-run'),
        activityFilterTabs: document.getElementById('activity-filter-tabs'),
        activityItemsList: document.getElementById('activity-items-list'),
        activityRunIdLabel: document.getElementById('activity-run-id-label'),
        mobileNavMenu: document.getElementById('mobile-nav-menu')
      };

      this.setupEventListeners();
      this.syncHeaderDot();
    },

    setupEventListeners() {
      if (this.elements.activityBtn) {
        this.elements.activityBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.open();
        });
      }
      if (this.elements.mobileActivityBtn) {
        this.elements.mobileActivityBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.elements.mobileNavMenu) this.elements.mobileNavMenu.classList.add('hidden');
          this.open();
        });
      }
      if (this.elements.closeBtn) {
        this.elements.closeBtn.addEventListener('click', () => this.close());
      }
      if (this.elements.dismissBtn) {
        this.elements.dismissBtn.addEventListener('click', () => this.close());
      }
      if (this.elements.refreshBtn) {
        this.elements.refreshBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.fetchStatus(true);
          this.fetchHistory();
        });
      }
      if (this.elements.backdrop) {
        this.elements.backdrop.addEventListener('click', () => this.close());
      }
      if (this.elements.modal) {
        this.elements.modal.addEventListener('click', (e) => {
          const card = this.elements.modal.querySelector('.relative');
          if (card && !card.contains(e.target)) {
            this.close();
          }
        });
      }
      if (this.elements.activityHistorySelect) {
        this.elements.activityHistorySelect.addEventListener('change', (e) => {
          const selectedId = (e.target.value || '').trim();
          this.currentRunId = selectedId || null;
          this._hasPinnedRun = Boolean(selectedId);
          this.fetchStatus(false);
        });
      }
      if (this.elements.activityFilterTabs) {
        this.elements.activityFilterTabs.querySelectorAll('.activity-filter-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            this.setFilter(btn.dataset.filter || 'all');
          });
        });
      }
      if (this.elements.btnRetryFailed) {
        this.elements.btnRetryFailed.addEventListener('click', () => this.retryFailedItems());
      }
      if (this.elements.btnSyncLibrary) {
        this.elements.btnSyncLibrary.addEventListener('click', () => this.syncLibraryNow());
      }
      if (this.elements.btnResolveRun) {
        this.elements.btnResolveRun.addEventListener('click', () => this.resolveStuckRun());
      }
    },

    syncHeaderDot(isActive = null) {
      if (!this.elements.activityBtnDot) return;
      const active = isActive !== null
        ? isActive
        : Boolean(sessionStorage.getItem('trove_current_run_id') || sessionStorage.getItem('trove_current_job_id'));
      this.elements.activityBtnDot.classList.toggle('hidden', !active);
    },

    notifyDispatched(runId) {
      if (runId) {
        this.currentRunId = runId;
        this._hasPinnedRun = false;
      }
      this.syncHeaderDot(true);
      if (this.isOpen) {
        this.fetchStatus(true);
        this.fetchHistory();
      }
    },

    getWorkerConfig(extraHeaders = {}) {
      const workerUrl = CONFIG.getWorkerEndpoint ? CONFIG.getWorkerEndpoint('/ingest') : null;
      const workerToken = CONFIG.getWorkerToken
        ? CONFIG.getWorkerToken()
        : (localStorage.getItem(storage.workerTokenKey) || '').trim();
      if (!workerUrl || !workerToken) return { workerUrl, workerToken, headers: null };

      const ghToken = (localStorage.getItem(storage.ghTokenKey) || '').trim();
      const baseHeaders = { 'Accept': 'application/json', ...extraHeaders };
      if (ghToken) {
        baseHeaders['X-GitHub-Token'] = ghToken;
      }
      const headers = CONFIG.getWorkerAuthHeaders
        ? CONFIG.getWorkerAuthHeaders(baseHeaders)
        : {
            ...baseHeaders,
            'Authorization': `Bearer ${workerToken}`,
            'X-API-Key': workerToken
          };
      return { workerUrl: workerUrl.replace(/\/+$/, ''), workerToken, headers };
    },

    open(runId = null) {
      if (!this.elements.modal) return;
      if (runId) {
        this.currentRunId = runId;
        this._hasPinnedRun = true;
      } else {
        this._hasPinnedRun = false;
        this.currentRunId = sessionStorage.getItem('trove_current_run_id') || sessionStorage.getItem('trove_current_job_id') || null;
      }

      this.elements.modal.style.display = 'flex';
      if (window.lucide) window.lucide.createIcons();
      if (MotionAnim) MotionAnim.animateSheetIn(this.elements.modal);

      this.fetchStatus(false);
      this.fetchHistory();
    },

    close() {
      this.stopTimers();
      if (!this.isOpen) return;
      if (MotionAnim) {
        MotionAnim.animateSheetOut(this.elements.modal, () => {
          this.elements.modal.style.display = 'none';
        });
      } else {
        this.elements.modal.style.display = 'none';
      }
    },

    stopTimers() {
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
      if (this._elapsedTimer) {
        clearInterval(this._elapsedTimer);
        this._elapsedTimer = null;
      }
    },

    syncTimersForRun(run) {
      const isRunning = Boolean(run && (run.status === 'queued' || run.status === 'in_progress'));
      if (!this.isOpen || !isRunning) {
        this.stopTimers();
        return;
      }

      if (!this._pollTimer) {
        this._pollTimer = setInterval(() => {
          if (!this.isOpen) {
            this.stopTimers();
            return;
          }
          this.fetchStatus(false, { silent: true });
        }, 4500);
      }

      if (!this._elapsedTimer) {
        this._elapsedTimer = setInterval(() => {
          if (!this.isOpen || !this.lastRun) {
            this.stopTimers();
            return;
          }
          const r = this.lastRun;
          if (r.status !== 'queued' && r.status !== 'in_progress') {
            this.stopTimers();
            return;
          }
          const startTime = r.started_at || r.created_at || Date.now();
          const elapsedSec = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
          if (this.elements.activityTimeElapsed) {
            this.elements.activityTimeElapsed.innerText = formatDuration ? formatDuration(elapsedSec) : `${elapsedSec}s`;
          }
        }, 1000);
      }
    },

    // Backward compatibility stubs
    startPolling() {},
    stopPolling() { this.stopTimers(); },
    showButton() {},
    hideButton() {},

    setFilter(filter) {
      this.activeFilter = filter || 'all';
      if (this.elements.activityFilterTabs) {
        this.elements.activityFilterTabs.querySelectorAll('.activity-filter-btn').forEach(btn => {
          const isMatch = (btn.dataset.filter || 'all') === this.activeFilter;
          btn.classList.toggle('bg-jet-black', isMatch);
          btn.classList.toggle('text-white', isMatch);
          btn.classList.toggle('dark:bg-[#f3f4f6]', isMatch);
          btn.classList.toggle('dark:text-[#0e1116]', isMatch);
          btn.classList.toggle('text-stone-brown', !isMatch);
          btn.classList.toggle('dark:text-[#9aa4b2]', !isMatch);
        });
      }
      if (this.lastRun) {
        this.renderItemsList(this.lastRun, this.lastItems);
        if (window.lucide) window.lucide.createIcons();
      }
    },

    async fetchHistory() {
      const selectEl = this.elements.activityHistorySelect;
      if (!selectEl) return;
      const { workerUrl, workerToken, headers } = this.getWorkerConfig();
      if (!workerUrl || !workerToken || !headers) return;

      try {
        const res = await fetch(`${workerUrl}/history?limit=12`, { headers, cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        const runs = Array.isArray(json.runs) ? json.runs : [];
        if (runs.length <= 1) {
          selectEl.classList.add('hidden');
          return;
        }

        const currentId = this.currentRunId || this.lastRun?.id || runs[0].id;
        selectEl.innerHTML = runs.map((r, i) => {
          const labelStatus = r.status === 'in_progress'
            ? 'Live'
            : (r.status === 'queued' ? 'Queued' : (r.status === 'failed' ? 'Failed' : 'Done'));
          const dt = r.created_at ? new Date(r.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          const summary = `${i === 0 ? 'Latest • ' : ''}${labelStatus} (${r.succeeded_tracks || 0}/${r.total_tracks || 0})${dt ? ' ' + dt : ''}`;
          return `<option value="${escapeHtml(r.id)}" ${r.id === currentId ? 'selected' : ''}>${escapeHtml(summary)}</option>`;
        }).join('');
        selectEl.classList.remove('hidden');
      } catch (_) {}
    },

    async fetchStatus(isManual = false, { silent = false } = {}) {
      if (this.isLoading) return;
      this.isLoading = true;

      if (isManual) {
        this._hasPinnedRun = false;
        this.currentRunId = null;
      }

      if (!silent) {
        if (this.elements.refreshBtn) {
          this.elements.refreshBtn.disabled = true;
          this.elements.refreshBtn.classList.add('opacity-75', 'pointer-events-none');
          const span = this.elements.refreshBtn.querySelector('span');
          if (span) span.innerText = 'Refreshing...';
        }
        if (this.elements.refreshIcon) {
          this.elements.refreshIcon.classList.add('animate-spin');
        }
      }

      const { workerUrl, workerToken, headers } = this.getWorkerConfig();
      if (!workerUrl) {
        this.stopTimers();
        this.renderEmpty('Cloudflare Worker endpoint not configured in settings.');
        this._finishLoading();
        return;
      }

      if (!workerToken) {
        this.stopTimers();
        this.renderEmpty('Worker API Secret (256-bit key) is required in Settings to view activity.');
        this._finishLoading();
        return;
      }

      try {
        const reqRunId = this._hasPinnedRun ? (this.currentRunId || '') : (this.currentRunId || '');
        const query = (this._hasPinnedRun && reqRunId) ? `?run_id=${encodeURIComponent(reqRunId)}` : '';
        const fetchUrl = `${workerUrl}/status${query}`;

        const res = await fetch(fetchUrl, { headers, cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (data.success && data.run) {
            this.currentRunId = data.run.id;
            this.render(data.run, data.items || []);
          } else {
            this.stopTimers();
            this.renderEmpty(data.message || 'No ingestion runs recorded yet.');
          }
        } else if (!silent) {
          let errDetail = `Worker returned status ${res.status}.`;
          try {
            const errJson = await res.json();
            if (errJson && errJson.error) errDetail = errJson.error;
          } catch (_) {}
          if (res.status === 401) {
            errDetail = 'Unauthorized (401): Verify your 256-bit Worker API Secret in Settings.';
          }
          this.stopTimers();
          this.renderEmpty(errDetail);
        }
      } catch (err) {
        console.warn('Activity fetch note:', err);
        if (!silent) {
          this.renderEmpty('Could not connect to Worker. Check network or settings.');
        }
      } finally {
        this._finishLoading();
      }
    },

    _finishLoading() {
      this.isLoading = false;
      if (this.elements.refreshBtn) {
        this.elements.refreshBtn.disabled = false;
        this.elements.refreshBtn.classList.remove('opacity-75', 'pointer-events-none');
        const span = this.elements.refreshBtn.querySelector('span');
        if (span) span.innerText = 'Refresh';
      }
      if (this.elements.refreshIcon) {
        this.elements.refreshIcon.classList.remove('animate-spin');
      }
      if (window.lucide) window.lucide.createIcons();
    },

    updateStageBar(run) {
      if (!this.elements.activityStageBar) return;
      const phase = (run?.phase || run?.status || 'queued').toLowerCase();
      let activeStage = 'queued';
      if (run?.status === 'completed' || run?.status === 'failed' || phase === 'completed' || phase === 'failed') {
        activeStage = 'done';
      } else if (['downloading', 'uploading', 'finalizing'].includes(phase)) {
        activeStage = 'transfer';
      } else if (['setup', 'network', 'expanding'].includes(phase) || run?.status === 'in_progress') {
        activeStage = 'prepare';
      }

      const order = ['queued', 'prepare', 'transfer', 'done'];
      const activeIdx = order.indexOf(activeStage);
      const isFailed = run?.status === 'failed';

      this.elements.activityStageBar.querySelectorAll('[data-stage]').forEach(el => {
        const idx = order.indexOf(el.dataset.stage);
        const isCurrent = idx === activeIdx;
        const isDone = idx < activeIdx || (activeStage === 'done' && !isFailed);

        el.className = 'px-2 py-0.5 rounded-md whitespace-nowrap transition ';
        if (isCurrent && activeStage === 'done' && isFailed) {
          el.className += 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-bold';
        } else if (isDone) {
          el.className += 'bg-emerald-100/80 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300';
        } else if (isCurrent) {
          el.className += 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 font-bold';
        } else {
          el.className += 'bg-almond-cream/50 dark:bg-[#202532] text-stone-brown/60 dark:text-[#758092]';
        }
      });
    },

    renderEmpty(message) {
      this.lastRun = null;
      this.lastItems = [];
      this.syncHeaderDot(false);
      if (this.elements.activityStatusPill) {
        this.elements.activityStatusPill.innerText = 'Idle';
        this.elements.activityStatusPill.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-gray-100 dark:bg-[#202532] text-stone-brown dark:text-[#9aa4b2]';
      }
      if (this.elements.activityPulseDot) {
        this.elements.activityPulseDot.className = 'w-2 h-2 rounded-full bg-stone-brown/40 dark:bg-[#758092]';
      }
      if (this.elements.activityStepInfo) this.elements.activityStepInfo.innerText = 'Ready';
      if (this.elements.activityTimeElapsed) this.elements.activityTimeElapsed.innerText = '--:--';
      if (this.elements.activityProgressBar) this.elements.activityProgressBar.style.width = '0%';
      if (this.elements.activityCounts) this.elements.activityCounts.innerText = '0 / 0 processed';
      if (this.elements.activityGithubLink) this.elements.activityGithubLink.classList.add('hidden');
      if (this.elements.activityMetaBadges) this.elements.activityMetaBadges.classList.add('hidden');
      if (this.elements.activityQuickActions) this.elements.activityQuickActions.classList.add('hidden');
      if (this.elements.activityRunIdLabel) this.elements.activityRunIdLabel.innerText = '';
      if (this.elements.activityItemsList) {
        this.elements.activityItemsList.innerHTML = `
          <div class="p-4 text-center text-xs text-stone-brown dark:text-[#9aa4b2] bg-almond-cream/15 dark:bg-[#1a1e26] rounded-xl border border-dashed border-almond-cream dark:border-[#2b3240] flex flex-col items-center gap-1.5">
            <i data-lucide="info" class="w-4 h-4 text-stone-brown/60 dark:text-[#758092]"></i>
            <span>${escapeHtml(message)}</span>
          </div>
        `;
      }
    },

    render(run, items = []) {
      const prevStatus = this._lastRenderedStatus;
      this.lastRun = run;
      this.lastItems = items;

      const isRunning = run.status === 'in_progress' || run.status === 'queued';
      const isCompleted = run.status === 'completed';
      this.syncHeaderDot(isRunning);

      if (isCompleted || run.status === 'failed') {
        sessionStorage.removeItem('trove_current_run_id');
        sessionStorage.removeItem('trove_current_job_id');
      }

      this._lastRenderedStatus = run.status;
      this.syncTimersForRun(run);
      this.updateStageBar(run);

      const startTime = run.started_at || run.created_at || Date.now();
      const endTime = isRunning ? Date.now() : (run.ended_at || run.updated_at || Date.now());
      const elapsedSec = Math.max(0, Math.floor((endTime - startTime) / 1000));
      if (this.elements.activityTimeElapsed) {
        this.elements.activityTimeElapsed.innerText = formatDuration ? formatDuration(elapsedSec) : `${elapsedSec}s`;
      }

      const itemSucceeded = items.filter(it => it.status === 'succeeded').length;
      const itemSkipped = items.filter(it => it.status === 'skipped_archive').length;
      const itemFailed = items.filter(it => it.status === 'failed').length;
      const succeededCount = Math.max(Number(run.succeeded_tracks || 0), itemSucceeded);
      const skippedCount = Math.max(Number(run.skipped_tracks || 0), itemSkipped);
      const failedCount = Math.max(Number(run.failed_tracks || 0), itemFailed);
      const totalExpected = Math.max(Number(run.total_tracks || 0), items.length, succeededCount + failedCount);
      const processedInQueue = Math.min(totalExpected, succeededCount + failedCount + itemSkipped);
      const activeItem = items.find(it => it.status === 'downloading');
      const meta = run.meta || {};

      // Auto-sync Explorer & Playlists once when a watched run transitions to completed
      if ((prevStatus === 'queued' || prevStatus === 'in_progress') && isCompleted && this._lastSyncedRunId !== run.id) {
        if (succeededCount > 0 || (meta.playlist_added_count || 0) > 0) {
          this._lastSyncedRunId = run.id;
          if (succeededCount > 0 && window.Trove.explorer && typeof window.Trove.explorer.loadRepository === 'function') {
            window.Trove.explorer.loadRepository(true);
          }
          if (meta.target_playlist_id && window.Trove.playlists && typeof window.Trove.playlists.fetchFromD1 === 'function') {
            window.Trove.playlists.fetchFromD1();
          }
          if (showToast) {
            showToast(meta.target_playlist_name
              ? `Synced vault & "${meta.target_playlist_name}" playlist!`
              : `Imported ${succeededCount} track(s) — library synced!`);
          }
        }
      }

      // Header Pill & Pulse
      if (this.elements.activityStatusPill && this.elements.activityPulseDot) {
        if (isRunning) {
          this.elements.activityStatusPill.innerText = run.status === 'queued' ? 'Queued' : 'In Progress';
          this.elements.activityStatusPill.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 shrink-0';
          this.elements.activityPulseDot.className = 'w-2 h-2 rounded-full bg-amber-500 animate-pulse';
        } else if (isCompleted) {
          this.elements.activityStatusPill.innerText = failedCount > 0 ? 'Partial' : 'Completed';
          this.elements.activityStatusPill.className = failedCount > 0
            ? 'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 shrink-0'
            : 'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 shrink-0';
          this.elements.activityPulseDot.className = failedCount > 0 ? 'w-2 h-2 rounded-full bg-amber-500' : 'w-2 h-2 rounded-full bg-emerald-500';
        } else {
          this.elements.activityStatusPill.innerText = 'Failed';
          this.elements.activityStatusPill.className = 'px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 shrink-0';
          this.elements.activityPulseDot.className = 'w-2 h-2 rounded-full bg-red-500';
        }
      }

      // Step headline
      if (this.elements.activityStepInfo) {
        if (run.phase_detail) {
          this.elements.activityStepInfo.innerText = run.phase_detail;
        } else if (isRunning) {
          this.elements.activityStepInfo.innerText = activeItem
            ? `Downloading: ${activeItem.title || activeItem.url}`
            : (run.status === 'queued' ? 'Queued in GitHub Actions...' : `Processing ${totalExpected} track(s)...`);
        } else if (isCompleted) {
          this.elements.activityStepInfo.innerText = `Finished (${succeededCount} imported${failedCount ? ', ' + failedCount + ' failed' : ''})`;
        } else {
          this.elements.activityStepInfo.innerText = 'Ingest run failed';
        }
      }

      // Progress bar
      if (this.elements.activityProgressBar) {
        if (isRunning) {
          const ratio = totalExpected > 0 ? (processedInQueue / totalExpected) : 0;
          const pct = Math.min(95, Math.max(8, Math.round(ratio * 100)));
          this.elements.activityProgressBar.style.width = `${pct}%`;
          this.elements.activityProgressBar.className = 'bg-amber-500 h-full rounded-full transition-all duration-300';
        } else if (isCompleted) {
          this.elements.activityProgressBar.style.width = '100%';
          this.elements.activityProgressBar.className = failedCount > 0 ? 'bg-amber-500 h-full rounded-full' : 'bg-emerald-500 h-full rounded-full';
        } else {
          this.elements.activityProgressBar.style.width = '100%';
          this.elements.activityProgressBar.className = 'bg-red-500 h-full rounded-full';
        }
      }

      // Counts strip
      if (this.elements.activityCounts) {
        const countParts = [`${succeededCount} done`];
        if (skippedCount > 0) countParts.push(`${skippedCount} cached`);
        if (failedCount > 0) countParts.push(`${failedCount} failed`);
        this.elements.activityCounts.innerText = `${countParts.join(' • ')} / ${totalExpected}`;
      }

      // GitHub Actions link
      if (this.elements.activityGithubLink) {
        if (run.github_run_id) {
          const defaultRepo = (CONFIG.github?.owner && CONFIG.github?.repo) ? `${CONFIG.github.owner}/${CONFIG.github.repo}` : 'mnswamedia/trove';
          const rawRepo = (run.owner && run.repo) ? `${run.owner}/${run.repo}` : (localStorage.getItem(storage.ghRepoKey) || defaultRepo);
          this.elements.activityGithubLink.href = `https://github.com/${rawRepo}/actions/runs/${run.github_run_id}`;
          this.elements.activityGithubLink.classList.remove('hidden');
          this.elements.activityGithubLink.classList.add('inline-flex');
        } else {
          this.elements.activityGithubLink.classList.add('hidden');
        }
      }

      // Meta telemetry badges
      if (this.elements.activityMetaBadges) {
        const badges = [];
        if (meta.warp_active === true) {
          const renewTag = meta.warp_renews ? ` • Renewed ×${meta.warp_renews}` : '';
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">WARP Active${escapeHtml(renewTag)}</span>`);
        } else if (meta.warp_active === false) {
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-stone-brown/10 text-stone-brown dark:text-[#9aa4b2] border border-stone-brown/20">Direct Network</span>`);
        }
        if (meta.chunks_uploaded || meta.uploaded_media) {
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/20">HF Upload: ${meta.uploaded_media || 0} (Chunk ${meta.chunks_uploaded || 0})</span>`);
        }
        if (meta.target_playlist_name) {
          const addedTag = meta.playlist_added_count ? ` (+${meta.playlist_added_count})` : '';
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-violet-500/10 text-violet-700 dark:text-violet-300 border border-violet-500/20">Playlist: ${escapeHtml(meta.target_playlist_name)}${escapeHtml(addedTag)}</span>`);
        }
        if (meta.runner_step && isRunning) {
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-almond-cream/60 dark:bg-[#202532] text-stone-brown dark:text-[#c6ac8f]">Step: ${escapeHtml(meta.runner_step)}</span>`);
        }
        const staleTelemetry = isRunning && run.status === 'in_progress' &&
          (!meta.last_telemetry_at || (Date.now() - Number(run.created_at || 0) > 45000 && Number(meta.last_telemetry_at) <= Number(run.created_at || 0) + 1000));
        if (staleTelemetry && meta.runner_step && /ingest/i.test(meta.runner_step)) {
          badges.push(`<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30" title="Set CF_WORKER_TOKEN in GitHub Actions secrets for live per-song updates">GitHub Sync Only (check CF_WORKER_TOKEN secret)</span>`);
        }

        if (badges.length > 0) {
          this.elements.activityMetaBadges.innerHTML = badges.join('');
          this.elements.activityMetaBadges.classList.remove('hidden');
          this.elements.activityMetaBadges.classList.add('flex');
        } else {
          this.elements.activityMetaBadges.classList.add('hidden');
        }
      }

      // Quick actions bar
      if (this.elements.activityQuickActions) {
        const failedItems = items.filter(it => it.status === 'failed' && it.url);
        const showRetry = !isRunning && failedItems.length > 0;
        const showSync = succeededCount > 0;
        const lastActivityAt = Math.max(Number(run.updated_at || 0), Number(run.started_at || 0), Number(run.created_at || 0));
        const showResolve = isRunning && (Date.now() - lastActivityAt > 120000);

        if (this.elements.btnRetryFailed) {
          this.elements.btnRetryFailed.classList.toggle('hidden', !showRetry);
          this.elements.btnRetryFailed.classList.toggle('inline-flex', showRetry);
          if (this.elements.btnRetryLabel) {
            this.elements.btnRetryLabel.innerText = `Retry Failed (${failedItems.length})`;
          }
        }
        if (this.elements.btnSyncLibrary) {
          this.elements.btnSyncLibrary.classList.toggle('hidden', !showSync);
          this.elements.btnSyncLibrary.classList.toggle('inline-flex', showSync);
        }
        if (this.elements.btnResolveRun) {
          this.elements.btnResolveRun.classList.toggle('hidden', !showResolve);
          this.elements.btnResolveRun.classList.toggle('inline-flex', showResolve);
        }

        const anyAction = showRetry || showSync || showResolve;
        this.elements.activityQuickActions.classList.toggle('hidden', !anyAction);
        this.elements.activityQuickActions.classList.toggle('flex', anyAction);
      }

      if (this.elements.activityRunIdLabel) {
        this.elements.activityRunIdLabel.innerText = run.id || '';
      }

      this.renderItemsList(run, items);
    },

    renderItemsList(run, items = []) {
      if (!this.elements.activityItemsList) return;
      const isRunning = run.status === 'in_progress' || run.status === 'queued';

      if (items.length === 0) {
        const msg = (run.skipped_tracks > 0 && run.status === 'completed')
          ? `All ${run.skipped_tracks} track(s) were already in your library.`
          : (isRunning ? 'Preparing queue and extracting tracks...' : 'No tracks recorded.');
        this.elements.activityItemsList.innerHTML = `
          <div class="p-3 text-center text-xs text-stone-brown dark:text-[#9aa4b2] bg-almond-cream/15 dark:bg-[#1a1e26] rounded-xl border border-dashed border-almond-cream dark:border-[#2b3240]">
            ${escapeHtml(msg)}
          </div>
        `;
        return;
      }

      const filtered = items.filter(it => {
        if (this.activeFilter === 'all') return true;
        if (this.activeFilter === 'active') return it.status === 'downloading' || it.status === 'pending';
        return it.status === this.activeFilter;
      });

      if (filtered.length === 0) {
        this.elements.activityItemsList.innerHTML = `
          <div class="p-3 text-center text-xs text-stone-brown dark:text-[#9aa4b2] bg-almond-cream/15 dark:bg-[#1a1e26] rounded-xl border border-dashed border-almond-cream dark:border-[#2b3240]">
            No tracks matching "${escapeHtml(this.activeFilter)}" filter.
          </div>
        `;
        return;
      }

      let listHtml = '';
      filtered.forEach((it, idx) => {
        const trackNum = it.track_index || (idx + 1);
        const displayTitle = it.title || it.url || `Track #${trackNum}`;

        let badgeHtml = '';
        let rowBg = 'bg-almond-cream/15 border-almond-cream/60 dark:bg-[#1a1e26] dark:border-[#2b3240]';
        let metaHtml = '';

        if (it.status === 'succeeded') {
          badgeHtml = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 shrink-0"><i data-lucide="check" class="w-3 h-3"></i>Done</span>';
          rowBg = 'bg-emerald-50/40 border-emerald-200/50 dark:bg-emerald-950/20 dark:border-emerald-800/30';
          const parts = [];
          if (it.size_bytes) parts.push(formatBytes ? formatBytes(it.size_bytes) : `${Math.round(it.size_bytes / 1024)} KB`);
          if (it.duration_seconds) parts.push(formatDuration ? formatDuration(it.duration_seconds) : `${it.duration_seconds}s`);
          if (parts.length > 0) {
            metaHtml = `<span class="text-[10px] text-stone-brown/60 dark:text-[#8b95a5]">${parts.join(' • ')}</span>`;
          }
        } else if (it.status === 'skipped_archive') {
          badgeHtml = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 shrink-0"><i data-lucide="check-check" class="w-3 h-3"></i>Cached</span>';
          rowBg = 'bg-blue-50/40 border-blue-200/50 dark:bg-blue-950/20 dark:border-blue-800/30';
          metaHtml = '<span class="text-[10px] text-blue-600 dark:text-blue-400">Already in library</span>';
        } else if (it.status === 'downloading') {
          badgeHtml = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 shrink-0"><i data-lucide="loader-2" class="w-3 h-3 animate-spin"></i>Downloading</span>';
          rowBg = 'bg-amber-50/50 border-amber-300/60 dark:bg-amber-950/20 dark:border-amber-700/40';
          metaHtml = `<span class="text-[10px] text-amber-600 dark:text-amber-400">${run.meta?.warp_active ? 'Downloading stream via WARP...' : 'Downloading audio stream...'}</span>`;
        } else if (it.status === 'failed') {
          badgeHtml = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 shrink-0" title="${escapeHtml(it.error || 'Failed')}"><i data-lucide="alert-circle" class="w-3 h-3"></i>Failed</span>`;
          rowBg = 'bg-red-50/40 border-red-200/50 dark:bg-red-950/20 dark:border-red-800/30';
          if (it.error) {
            metaHtml = `<span class="text-[10px] text-red-600 dark:text-red-400 truncate" title="${escapeHtml(it.error)}">${escapeHtml(it.error)}</span>`;
          }
        } else {
          badgeHtml = '<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-gray-100 text-stone-brown dark:bg-[#202532] dark:text-[#9aa4b2] shrink-0"><i data-lucide="clock" class="w-3 h-3"></i>Queued</span>';
          metaHtml = '<span class="text-[10px] text-stone-brown/60 dark:text-[#758092]">Waiting in queue...</span>';
        }

        const safeHref = it.url && /^https?:\/\//i.test(it.url) ? escapeHtml(it.url) : '';
        const linkBtn = safeHref
          ? `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" class="p-1 rounded-md text-stone-brown/50 hover:text-jet-black dark:text-[#758092] dark:hover:text-white shrink-0" title="Open source link"><i data-lucide="external-link" class="w-3 h-3"></i></a>`
          : '';

        listHtml += `
          <div class="p-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 transition ${rowBg}">
            <div class="flex items-center gap-2 min-w-0 flex-1">
              <span class="font-mono text-[10px] text-stone-brown/60 dark:text-[#758092] shrink-0">#${trackNum}</span>
              <div class="flex flex-col min-w-0 flex-1">
                <span class="font-semibold text-black dark:text-[#f3f4f6] truncate" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</span>
                ${metaHtml}
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${linkBtn}
              ${badgeHtml}
            </div>
          </div>
        `;
      });
      this.elements.activityItemsList.innerHTML = listHtml;
    },

    async retryFailedItems() {
      const failedUrls = (this.lastItems || [])
        .filter(it => it.status === 'failed' && it.url)
        .map(it => it.url);
      if (failedUrls.length === 0 || !window.Trove.importer) return;

      const btn = this.elements.btnRetryFailed;
      if (btn) btn.disabled = true;
      try {
        const res = await window.Trove.importer.dispatchIngest({
          targets: failedUrls.join('\n'),
          format: this.lastRun?.format || 'm4a',
          targetPlaylistId: this.lastRun?.meta?.target_playlist_id || '',
          targetPlaylistName: this.lastRun?.meta?.target_playlist_name || ''
        });
        if (showToast) showToast(`Re-queued ${failedUrls.length} failed track(s)!`);
        if (res?.jobId) {
          this.currentRunId = res.jobId;
          this._hasPinnedRun = false;
        }
        this.fetchStatus(true);
        this.fetchHistory();
      } catch (err) {
        if (showToast) showToast(err.message || 'Retry dispatch failed.');
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    syncLibraryNow() {
      if (window.Trove.explorer && typeof window.Trove.explorer.loadRepository === 'function') {
        window.Trove.explorer.loadRepository(true);
      }
      if (window.Trove.playlists && typeof window.Trove.playlists.fetchFromD1 === 'function') {
        window.Trove.playlists.fetchFromD1();
      }
      if (showToast) showToast('Refreshing vault library...');
    },

    async resolveStuckRun() {
      if (!this.lastRun?.id) return;
      const { workerUrl, workerToken, headers } = this.getWorkerConfig({ 'Content-Type': 'application/json' });
      if (!workerUrl || !workerToken || !headers) return;

      try {
        const res = await fetch(`${workerUrl}/resolve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ run_id: this.lastRun.id })
        });
        if (res.ok) {
          if (showToast) showToast('Closed stuck ingestion run.');
          this.fetchStatus(true);
          this.fetchHistory();
        }
      } catch (err) {
        if (showToast) showToast('Could not close run: ' + (err.message || 'network error'));
      }
    }
  };

  window.Trove.activity = ActivityManager;

  document.addEventListener('DOMContentLoaded', () => {
    ActivityManager.init();
  });
})();
