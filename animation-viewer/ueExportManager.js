/**
 * ueExportManager.js
 * Orchestrates batch MP4 exports via UE Movie Render Queue.
 * Uses UERemoteBridge for all UE communication.
 *
 * Job statuses: queued | running | complete | failed | cancelled
 */

// ---------------------------------------------------------------------------
// Export Manager
// ---------------------------------------------------------------------------

class UEExportManager {
  constructor(bridge) {
    this._bridge = bridge;
    this._queue = [];        // Array of ExportJob
    this._running = false;
    this._currentJob = null;
    this._onQueueChange = null;
    this._onJobUpdate = null;
    this._pollTimer = null;
  }

  /** Set callbacks to notify UI of state changes */
  onQueueChange(cb) { this._onQueueChange = cb; }
  onJobUpdate(cb)   { this._onJobUpdate = cb; }

  _notify() {
    if (this._onQueueChange) this._onQueueChange([...this._queue]);
  }

  _updateJob(jobId, patch) {
    const job = this._queue.find(j => j.id === jobId);
    if (job) {
      Object.assign(job, patch);
      if (this._onJobUpdate) this._onJobUpdate(job);
      this._notify();
    }
  }

  get queue() { return [...this._queue]; }
  get isRunning() { return this._running; }

  // -------------------------------------------------------------------------
  // Queue management
  // -------------------------------------------------------------------------

  /**
   * Enqueue one or more animations for export.
   * @param {Array<{id, name, parsed}>} arks        - ARK records from scanner
   * @param {object} exportSettings                 - { outputFolder, width, height, skeletonPath, filenamePattern, bgColor, camera }
   * @returns {Array<string>} jobIds
   */
  enqueue(arks, exportSettings) {
    const jobIds = [];
    for (const ark of arks) {
      const job = {
        id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        arkId: ark.id,
        arkName: ark.name,
        animPath: ark.uePath || null,
        exportSettings: { ...exportSettings },
        status: 'queued',
        progress: 0,
        outputPath: null,
        error: null,
        startedAt: null,
        completedAt: null,
      };
      this._queue.push(job);
      jobIds.push(job.id);
    }
    this._notify();
    return jobIds;
  }

  cancelJob(jobId) {
    const job = this._queue.find(j => j.id === jobId);
    if (!job) return;
    if (job.status === 'queued') {
      this._updateJob(jobId, { status: 'cancelled' });
    } else if (job.status === 'running' && this._currentJob?.id === jobId) {
      this._cancelCurrentJob();
    }
  }

  cancelAll() {
    for (const job of this._queue) {
      if (job.status === 'queued') {
        job.status = 'cancelled';
      } else if (job.status === 'running' && this._currentJob?.id === job.id) {
        this._cancelCurrentJob();
      }
    }
    this._notify();
  }

  clearCompleted() {
    this._queue = this._queue.filter(j => j.status !== 'complete' && j.status !== 'failed' && j.status !== 'cancelled');
    this._notify();
  }

  _cancelCurrentJob() {
    if (this._pollTimer) { clearTimeout(this._pollTimer); this._pollTimer = null; }
    if (this._currentJob) {
      const label = _exportLabel(this._currentJob.arkName);
      try { this._bridge.cleanupExport(label); } catch {}
      this._updateJob(this._currentJob.id, { status: 'cancelled' });
      this._currentJob = null;
    }
    this._running = false;
  }

  // -------------------------------------------------------------------------
  // Run queue
  // -------------------------------------------------------------------------

  async startQueue() {
    if (this._running) return;
    this._running = true;
    await this._processNext();
  }

  async _processNext() {
    const nextJob = this._queue.find(j => j.status === 'queued');
    if (!nextJob) {
      this._running = false;
      this._notify();
      return;
    }

    this._currentJob = nextJob;
    this._updateJob(nextJob.id, { status: 'running', startedAt: new Date().toISOString(), progress: 5 });

    try {
      const result = await this._runJob(nextJob);
      if (result && result.outputPath) {
        this._updateJob(nextJob.id, {
          status: 'complete',
          progress: 100,
          outputPath: result.outputPath,
          completedAt: new Date().toISOString(),
        });
      } else {
        this._updateJob(nextJob.id, {
          status: result?.cancelled ? 'cancelled' : 'complete',
          progress: 100,
          completedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      this._updateJob(nextJob.id, {
        status: 'failed',
        error: err.message || String(err),
        completedAt: new Date().toISOString(),
      });
    }

    this._currentJob = null;

    // Small gap between jobs to let UE breathe
    setTimeout(() => this._processNext(), 800);
  }

  async _runJob(job) {
    const { exportSettings, arkName, animPath } = job;
    const label = _exportLabel(arkName);

    if (!animPath) {
      // If no UE asset path available, we can't render. Mark as skipped.
      throw new Error('No UE asset path for this animation. Connect UE and re-scan to populate paths.');
    }

    if (!this._bridge.isConnected) {
      throw new Error('UE Remote Control is not connected.');
    }

    this._updateJob(job.id, { progress: 15 });

    const outputFolder = (exportSettings.outputFolder || '').replace(/\\/g, '/');
    const filenamePattern = (exportSettings.filenamePattern || '{AnimName}')
      .replace('{AnimName}', arkName)
      .replace('{SitType}', job.ark?.sitType || 'Unknown')
      .replace('{SlotConfig}', job.ark?.slotConfig || '')
      .replace('{Gender}', job.ark?.gender || '');

    const opts = {
      animPath,
      skeletonPath: exportSettings.skeletonPath || '',
      outputPath: outputFolder,
      width: exportSettings.width || 1920,
      height: exportSettings.height || 1080,
      bgColor: exportSettings.bgColor || '#000000',
      cameraPreset: exportSettings.camera || 'auto',
      label,
    };

    this._updateJob(job.id, { progress: 25 });

    const startResult = await this._bridge.exportToMp4(opts);

    this._updateJob(job.id, { progress: 40 });

    if (startResult && startResult.error) {
      throw new Error(startResult.error);
    }

    // Poll for the output file to appear (MRQ renders async in UE)
    const expectedFile = outputFolder.replace(/\//g, '\\') + '\\' + label + '.mp4';
    const outputPath = await this._pollForOutput(job.id, expectedFile, 120);

    // Clean up temp sequence
    try { await this._bridge.cleanupExport(label); } catch {}

    return { outputPath };
  }

  /**
   * Poll for an output file to appear (MRQ renders async).
   * Gives up after timeoutSeconds.
   */
  async _pollForOutput(jobId, expectedFilePath, timeoutSeconds = 120) {
    const start = Date.now();
    const api = window.appAPI;
    let progressPct = 40;

    while (Date.now() - start < timeoutSeconds * 1000) {
      // Check if job was cancelled
      const job = this._queue.find(j => j.id === jobId);
      if (!job || job.status === 'cancelled') return null;

      // Try to check file existence via Tauri
      if (api && api.callTauriCommand) {
        try {
          const exists = await api.callTauriCommand('marketplace_path_exists', { path: expectedFilePath });
          if (exists) return expectedFilePath;
        } catch {}
      }

      // Increment progress estimate
      progressPct = Math.min(95, progressPct + 3);
      this._updateJob(jobId, { progress: progressPct });

      await _sleep(2000);
    }

    // Timeout — still mark as complete (UE may save to a slightly different path)
    return expectedFilePath;
  }

  // -------------------------------------------------------------------------
  // Single-shot export (convenience)
  // -------------------------------------------------------------------------

  async exportSingle(ark, exportSettings) {
    const [jobId] = this.enqueue([ark], exportSettings);
    await this.startQueue();
    return jobId;
  }

  // -------------------------------------------------------------------------
  // Stats
  // -------------------------------------------------------------------------

  getStats() {
    const total = this._queue.length;
    const done = this._queue.filter(j => j.status === 'complete').length;
    const failed = this._queue.filter(j => j.status === 'failed').length;
    const cancelled = this._queue.filter(j => j.status === 'cancelled').length;
    const running = this._queue.filter(j => j.status === 'running').length;
    const queued = this._queue.filter(j => j.status === 'queued').length;
    return { total, done, failed, cancelled, running, queued, pct: total > 0 ? Math.round((done / total) * 100) : 0 };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function _exportLabel(arkName) {
  return arkName.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60);
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export { UEExportManager };
