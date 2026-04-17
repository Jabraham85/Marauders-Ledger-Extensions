/* =========================================================================
 *  File Lock Manager — Copy-on-write concurrency control for multi-agent
 *  file editing. Uses .agent-wip sidecar files as both working copies and
 *  lock indicators.
 *
 *  Protocol:
 *    1. acquireLock(path, agentId)  — if no .agent-wip exists, copies the
 *       original and returns the working path. If another agent holds it,
 *       returns { locked: true, holder }.
 *    2. All writes go to the .agent-wip file.
 *    3. releaseLock(path, agentId)  — copies .agent-wip back over the
 *       original and deletes the sidecar.
 *    4. cleanupStaleLocks(root)     — sweeps orphaned .agent-wip files
 *       older than STALE_THRESHOLD_MS.
 * ========================================================================= */

var LOCK_SUFFIX = '.agent-wip';
var STALE_THRESHOLD_MS = 5 * 60 * 1000;

var _activeLocks = {};

function _invoke(cmd, args) {
  var api = window.appAPI || window.electronAPI;
  if (api && typeof api.tauriInvoke === 'function') return api.tauriInvoke(cmd, args);
  if (window.__TAURI__?.core?.invoke) return window.__TAURI__.core.invoke(cmd, args);
  return Promise.reject(new Error('Tauri invoke not available'));
}

function _psEscape(s) {
  return String(s || '').replace(/"/g, '`"').replace(/\$/g, '`$');
}

function wipPath(filePath) {
  return filePath + LOCK_SUFFIX;
}

function _buildMeta(agentId) {
  return JSON.stringify({ agentId: agentId, lockedAt: Date.now() });
}

function _parseMeta(raw) {
  try {
    var firstLine = String(raw || '').split('\n')[0];
    return JSON.parse(firstLine);
  } catch (e) { return null; }
}

// ─── Public API ─────────────────────────────────────────────────────────────

async function acquireLock(filePath, agentId) {
  var wp = wipPath(filePath);
  console.log('[FileLock] acquireLock:', filePath, 'agent:', agentId);

  try {
    var exists = await _invoke('marketplace_path_exists', { path: wp });
    if (exists) {
      try {
        var raw = await _invoke('marketplace_read_text_file', { path: wp });
        var meta = _parseMeta(raw);
        if (meta && meta.agentId && meta.agentId !== agentId) {
          var age = Date.now() - (meta.lockedAt || 0);
          if (age < STALE_THRESHOLD_MS) {
            console.log('[FileLock] Locked by', meta.agentId, '(' + Math.round(age / 1000) + 's ago)');
            return { locked: true, holder: meta.agentId, lockedAt: meta.lockedAt };
          }
          console.warn('[FileLock] Stale lock from', meta.agentId, '— forcing release');
          await forceRelease(filePath);
        }
      } catch (readErr) {
        console.warn('[FileLock] Could not read existing wip, forcing release:', readErr);
        await forceRelease(filePath);
      }
    }
  } catch (e) { /* path check failed — assume no lock */ }

  try {
    var original = '';
    try {
      original = await _invoke('marketplace_read_text_file', { path: filePath }) || '';
    } catch (e) { /* file may not exist yet — that's fine for new files */ }

    var metaLine = _buildMeta(agentId);
    var wipContent = metaLine + '\n' + original;
    await _invoke('marketplace_write_text_file', { path: wp, contents: wipContent });

    _activeLocks[filePath] = { agentId: agentId, wipPath: wp, lockedAt: Date.now() };
    console.log('[FileLock] Lock acquired:', filePath);
    return { locked: false, workingPath: wp, agentId: agentId };
  } catch (e) {
    console.error('[FileLock] Failed to acquire lock:', e);
    return { locked: false, error: 'Failed to create working copy: ' + (e.message || e) };
  }
}

async function readWorkingCopy(filePath, agentId) {
  var wp = wipPath(filePath);
  try {
    var exists = await _invoke('marketplace_path_exists', { path: wp });
    if (!exists) return null;

    var raw = await _invoke('marketplace_read_text_file', { path: wp });
    var meta = _parseMeta(raw);
    if (meta && meta.agentId === agentId) {
      var firstNewline = String(raw || '').indexOf('\n');
      return firstNewline >= 0 ? raw.slice(firstNewline + 1) : '';
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function writeWorkingCopy(filePath, agentId, content) {
  var wp = wipPath(filePath);
  var metaLine = _buildMeta(agentId);
  await _invoke('marketplace_write_text_file', { path: wp, contents: metaLine + '\n' + content });
}

async function releaseLock(filePath, agentId) {
  var wp = wipPath(filePath);
  console.log('[FileLock] releaseLock:', filePath, 'agent:', agentId);

  try {
    var exists = await _invoke('marketplace_path_exists', { path: wp });
    if (!exists) {
      delete _activeLocks[filePath];
      return { ok: true, message: 'No working copy to merge' };
    }

    var raw = await _invoke('marketplace_read_text_file', { path: wp });
    var meta = _parseMeta(raw);
    if (meta && meta.agentId !== agentId) {
      console.warn('[FileLock] Lock held by different agent:', meta.agentId, '— not releasing');
      return { ok: false, error: 'Lock held by agent ' + meta.agentId };
    }

    var firstNewline = String(raw || '').indexOf('\n');
    var content = firstNewline >= 0 ? raw.slice(firstNewline + 1) : '';
    await _invoke('marketplace_write_text_file', { path: filePath, contents: content });

    try {
      await _invoke('run_powershell', { script: 'Remove-Item -Path "' + _psEscape(wp) + '" -Force -ErrorAction SilentlyContinue' });
    } catch (e) {
      console.warn('[FileLock] Could not delete wip file:', e);
    }

    delete _activeLocks[filePath];
    console.log('[FileLock] Lock released and merged:', filePath);
    return { ok: true, merged: true };
  } catch (e) {
    console.error('[FileLock] releaseLock error:', e);
    return { ok: false, error: 'Release failed: ' + (e.message || e) };
  }
}

async function releaseAllLocks(agentId) {
  var paths = Object.keys(_activeLocks);
  var results = [];
  for (var i = 0; i < paths.length; i++) {
    if (_activeLocks[paths[i]].agentId === agentId) {
      results.push(await releaseLock(paths[i], agentId));
    }
  }
  console.log('[FileLock] releaseAllLocks for', agentId, ':', results.length, 'locks released');
  return results;
}

async function isLocked(filePath) {
  var wp = wipPath(filePath);
  try {
    var exists = await _invoke('marketplace_path_exists', { path: wp });
    if (!exists) return false;
    var raw = await _invoke('marketplace_read_text_file', { path: wp });
    var meta = _parseMeta(raw);
    if (!meta) return false;
    var age = Date.now() - (meta.lockedAt || 0);
    return age < STALE_THRESHOLD_MS;
  } catch (e) { return false; }
}

async function forceRelease(filePath) {
  var wp = wipPath(filePath);
  try {
    await _invoke('run_powershell', { script: 'Remove-Item -Path "' + _psEscape(wp) + '" -Force -ErrorAction SilentlyContinue' });
    delete _activeLocks[filePath];
    console.log('[FileLock] Force-released:', filePath);
  } catch (e) {
    console.warn('[FileLock] forceRelease failed:', e);
  }
}

async function cleanupStaleLocks(workspaceRoot) {
  if (!workspaceRoot) return { cleaned: 0 };
  console.log('[FileLock] Scanning for stale locks in:', workspaceRoot);

  try {
    var script = 'Get-ChildItem -Path "' + _psEscape(workspaceRoot) + '" -Recurse -Filter "*' + LOCK_SUFFIX + '" -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }';
    var output = await _invoke('run_powershell', { script: script });
    var files = String(output || '').trim().split('\n').filter(Boolean);

    var cleaned = 0;
    for (var i = 0; i < files.length; i++) {
      try {
        var raw = await _invoke('marketplace_read_text_file', { path: files[i] });
        var meta = _parseMeta(raw);
        var age = meta ? (Date.now() - (meta.lockedAt || 0)) : STALE_THRESHOLD_MS + 1;
        if (age >= STALE_THRESHOLD_MS) {
          await _invoke('run_powershell', { script: 'Remove-Item -Path "' + _psEscape(files[i]) + '" -Force -ErrorAction SilentlyContinue' });
          cleaned++;
          console.log('[FileLock] Cleaned stale lock:', files[i]);
        }
      } catch (e) {
        console.warn('[FileLock] Cleanup error for', files[i], ':', e);
      }
    }

    console.log('[FileLock] Cleanup complete:', cleaned, 'stale locks removed');
    return { cleaned: cleaned, total: files.length };
  } catch (e) {
    console.warn('[FileLock] cleanupStaleLocks error:', e);
    return { cleaned: 0, error: e.message || String(e) };
  }
}

function getActiveLocks() {
  return Object.assign({}, _activeLocks);
}

export {
  acquireLock,
  releaseLock,
  releaseAllLocks,
  readWorkingCopy,
  writeWorkingCopy,
  isLocked,
  forceRelease,
  cleanupStaleLocks,
  getActiveLocks,
  wipPath,
  LOCK_SUFFIX,
  STALE_THRESHOLD_MS,
};
