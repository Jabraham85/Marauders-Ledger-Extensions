/* =========================================================================
 *  Trigram Index — In-memory trigram inverted index for fast file search.
 *  Inspired by Cursor's approach: decompose search patterns into trigrams,
 *  intersect posting lists to narrow candidate files before running grep.
 * ========================================================================= */

var STORAGE_PREFIX = 'trigramIdx_';
var MAX_FILES = 5000;
var MAX_FILE_SIZE = 200000;
var SKIP_DIRS = /[\\/](node_modules|\.git|dist|target|\.next|__pycache__|\.cache|\.vs|bin|obj|gen)[\\/]/i;
var SKIP_EXT = /\.(exe|dll|pdb|obj|o|a|lib|png|jpg|jpeg|gif|bmp|ico|svg|woff|woff2|ttf|eot|mp3|mp4|wav|zip|tar|gz|rar|7z|bin|dat|db|sqlite|pyc|class)$/i;

var _index = null;
var _fileList = [];
var _workspaceRoot = '';
var _building = false;

function _hashWorkspace(root) {
  var h = 0;
  for (var i = 0; i < root.length; i++) { h = ((h << 5) - h + root.charCodeAt(i)) | 0; }
  return 'ws' + Math.abs(h);
}

function _extractTrigrams(text) {
  var lc = text.toLowerCase();
  var tris = new Set();
  for (var i = 0; i <= lc.length - 3; i++) {
    tris.add(lc.substring(i, i + 3));
  }
  return tris;
}

function _invoke(cmd, args) {
  var api = window.appAPI || window.electronAPI;
  if (api && typeof api.tauriInvoke === 'function') return api.tauriInvoke(cmd, args);
  if (window.__TAURI__?.core?.invoke) return window.__TAURI__.core.invoke(cmd, args);
  return Promise.reject(new Error('Tauri invoke not available'));
}

function _psOutput(result) {
  if (result && typeof result === 'object' && 'stdout' in result) return result.stdout || '';
  return String(result || '');
}

async function buildIndex(workspaceRoot) {
  if (_building) return;
  if (!workspaceRoot) return;
  _building = true;
  _workspaceRoot = workspaceRoot;
  var t0 = performance.now();

  console.log('[Trigram] Building index for:', workspaceRoot);

  try {
    var listResult = await _invoke('run_powershell', {
      script: 'Get-ChildItem -Path "' + workspaceRoot.replace(/"/g, '`"') + '" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First ' + MAX_FILES + ' | ForEach-Object { $_.FullName }'
    });
    var allFiles = _psOutput(listResult).trim().split('\n').filter(Boolean);

    var filtered = [];
    for (var i = 0; i < allFiles.length; i++) {
      var f = allFiles[i].trim();
      if (!f) continue;
      if (SKIP_DIRS.test(f)) continue;
      if (SKIP_EXT.test(f)) continue;
      filtered.push(f);
    }

    if (filtered.length > MAX_FILES) filtered = filtered.slice(0, MAX_FILES);

    var index = new Map();
    var indexed = 0;

    for (var fi = 0; fi < filtered.length; fi++) {
      try {
        var content = await _invoke('marketplace_read_text_file', { path: filtered[fi] });
        if (!content || content.length > MAX_FILE_SIZE) continue;

        var trigrams = _extractTrigrams(content);
        trigrams.forEach(function (tri) {
          var set = index.get(tri);
          if (!set) { set = new Set(); index.set(tri, set); }
          set.add(filtered[fi]);
        });

        var nameTrigrams = _extractTrigrams(filtered[fi].split(/[\\/]/).pop() || '');
        nameTrigrams.forEach(function (tri) {
          var set = index.get(tri);
          if (!set) { set = new Set(); index.set(tri, set); }
          set.add(filtered[fi]);
        });

        indexed++;
      } catch (e) { /* skip unreadable files */ }

      if (fi > 0 && fi % 200 === 0) {
        console.log('[Trigram] Indexed', fi, '/', filtered.length, 'files...');
        await new Promise(function (r) { setTimeout(r, 10); });
      }
    }

    _index = index;
    _fileList = filtered;

    _persistIndex(workspaceRoot);

    var elapsed = Math.round(performance.now() - t0);
    console.log('[Trigram] Index built:', indexed, 'files,', index.size, 'trigrams,', elapsed + 'ms');
  } catch (e) {
    console.warn('[Trigram] Build failed:', e);
  } finally {
    _building = false;
  }
}

function queryIndex(pattern) {
  if (!_index || _index.size === 0) return [];

  var trigrams = _extractTrigrams(pattern);
  if (trigrams.size === 0) return _fileList.slice();

  var candidates = null;
  trigrams.forEach(function (tri) {
    var posting = _index.get(tri);
    if (!posting) { candidates = new Set(); return; }
    if (candidates === null) { candidates = new Set(posting); }
    else {
      var next = new Set();
      candidates.forEach(function (f) { if (posting.has(f)) next.add(f); });
      candidates = next;
    }
  });

  return candidates ? Array.from(candidates) : [];
}

function updateFile(path, content) {
  if (!_index) return;
  removeFile(path);
  if (!content || content.length > MAX_FILE_SIZE) return;

  var trigrams = _extractTrigrams(content);
  trigrams.forEach(function (tri) {
    var set = _index.get(tri);
    if (!set) { set = new Set(); _index.set(tri, set); }
    set.add(path);
  });

  if (_fileList.indexOf(path) < 0) _fileList.push(path);
}

function removeFile(path) {
  if (!_index) return;
  _index.forEach(function (set) { set.delete(path); });
  _fileList = _fileList.filter(function (f) { return f !== path; });
}

function getStats() {
  return {
    files: _fileList.length,
    trigrams: _index ? _index.size : 0,
    workspace: _workspaceRoot,
    building: _building,
  };
}

function _persistIndex(root) {
  try {
    var key = STORAGE_PREFIX + _hashWorkspace(root);
    var data = { root: root, files: _fileList.length, ts: Date.now() };
    localStorage.setItem(key, JSON.stringify(data));
  } catch (e) { /* quota or unavailable */ }
}

function isStale(root) {
  try {
    var key = STORAGE_PREFIX + _hashWorkspace(root);
    var raw = localStorage.getItem(key);
    if (!raw) return true;
    var data = JSON.parse(raw);
    var age = Date.now() - (data.ts || 0);
    return age > 30 * 60 * 1000;
  } catch (e) { return true; }
}

export { buildIndex, queryIndex, updateFile, removeFile, getStats, isStale };
