import React, { useState, useEffect, useCallback, useId, useRef } from 'react';

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.json', '.jsonl', '.ndjson', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
  '.css', '.scss', '.html', '.htm', '.xml', '.svg', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log',
  '.sql', '.sh', '.ps1', '.bat', '.cmd', '.py', '.rs', '.go', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.lua',
  '.usf', '.hlsl', '.glsl', '.vert', '.frag', '.uproject', '.uplugin',
]);

const SR_ONLY = {
  position: 'absolute', width: '1px', height: '1px', padding: 0,
  margin: '-1px', overflow: 'hidden', clip: 'rect(0,0,0,0)',
  whiteSpace: 'nowrap', borderWidth: 0,
};

async function extractPdfText(file) {
  try {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46) return null;
    const cap = Math.min(bytes.length, 8 * 1024 * 1024);
    const raw = new TextDecoder('iso-8859-1').decode(bytes.subarray(0, cap));
    let text = '';
    const btEtRe = /BT([\s\S]*?)ET/g;
    let m;
    while ((m = btEtRe.exec(raw)) !== null && text.length < 500000) {
      const block = m[1];
      const tjRe = /\(([^)\\]*(?:\\.[^)\\]*)*)\)\s*Tj|\[([^\]]*)\]\s*TJ/g;
      let t;
      while ((t = tjRe.exec(block)) !== null) {
        const s = (t[1] || t[2] || '').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\(.)/g, '$1');
        text += s + ' ';
      }
    }
    if (text.trim().length < 100) {
      const runs = raw.match(/[ -~]{8,}/g) || [];
      text = runs.filter(s => /[a-zA-Z ]{4,}/.test(s) && !/^[0-9 .]+$/.test(s)).join(' ');
    }
    return text.trim().length > 30 ? text.trim() : null;
  } catch (_) { return null; }
}

function fileExt(name) { const i = name.lastIndexOf('.'); return i >= 0 ? name.slice(i).toLowerCase() : ''; }
function slugify(s) { return String(s || 'source').replace(/[^a-z0-9_\-.]+/gi, '_').replace(/_+/g, '_').slice(0, 64); }

function splitIntoChunks(text, maxLen) {
  const t = text.trim();
  if (!t) return [];
  if (t.length <= maxLen) return [t];
  const chunks = [];
  let start = 0;
  while (start < t.length) {
    let end = Math.min(start + maxLen, t.length);
    if (end < t.length) {
      let br = t.lastIndexOf('\n\n', end);
      if (br <= start) br = t.lastIndexOf('\n', end);
      if (br <= start) br = t.lastIndexOf(' ', end);
      if (br > start) end = br;
    }
    const piece = t.slice(start, end).trim();
    if (piece.length) chunks.push(piece);
    start = end;
  }
  return chunks;
}

const FILE_ICONS = {
  pdf: '\u{1F4C4}', docx: '\u{1F4DD}', xlsx: '\u{1F4CA}', xls: '\u{1F4CA}', csv: '\u{1F4CA}',
  json: '{ }', txt: '\u{1F4C3}', md: '\u{1F4C3}', html: '\u{1F310}', url: '\u{1F517}',
  crawl: '\u{1F578}\uFE0F', folder: '\u{1F4C1}', wiki: '\u{1F4DA}', reference: '\u{1F4D6}',
  chat: '\u{1F4AC}', files: '\u{1F4C1}', tasks: '\u2713', kb: '\u{1F4DA}', custom: '\u{1F4C4}',
  cpp: '\u2699\uFE0F', h: '\u2699\uFE0F', hpp: '\u2699\uFE0F', c: '\u2699\uFE0F', cs: '\u2699\uFE0F',
  py: '\u{1F40D}', js: '\u{1F4DC}', ts: '\u{1F4DC}',
};

// ---------------------------------------------------------------------------
// UE Content Reshard (self-contained, no EXE rebuild needed)
// ---------------------------------------------------------------------------
var _UE_SHARD_DEFS = [
  { id: 'ue__Content_Story',      label: 'UE Story & Narrative', dir: 'Story',      tax: { root: 'ue', group: 'story',      path: ['ue', 'story'] } },
  { id: 'ue__Content_Missions',   label: 'UE Missions',          dir: 'Missions',   tax: { root: 'ue', group: 'missions',   path: ['ue', 'missions'] } },
  { id: 'ue__Content_Gameplay',   label: 'UE Gameplay',          dir: 'Gameplay',    tax: { root: 'ue', group: 'gameplay',   path: ['ue', 'gameplay'] } },
  { id: 'ue__Content_Animation',  label: 'UE Animation',         dir: 'Animation',  tax: { root: 'ue', group: 'animation',  path: ['ue', 'animation'] } },
  { id: 'ue__Content_Character',  label: 'UE Characters',        dir: 'Character',  tax: { root: 'ue', group: 'character',  path: ['ue', 'character'] } },
  { id: 'ue__Content_Cinematics', label: 'UE Cinematics',        dir: 'Cinematics', tax: { root: 'ue', group: 'cinematics', path: ['ue', 'cinematics'] } },
];
var _UE_ASSET_TYPES = {
  'DA_': 'Data Asset', 'DL_': 'Data Layer', 'DT_': 'Data Table',
  'BP_': 'Blueprint', 'WBP_': 'Widget Blueprint', 'ABP_': 'Animation Blueprint',
  'SK_': 'Skeletal Mesh', 'SM_': 'Static Mesh',
  'SMIC_': 'Smart Mesh Instance Collection', 'SMI_': 'Smart Mesh Instance', 'SMART_': 'Smart Mesh',
  'ARK_': 'Animation ARK', 'ARKC_': 'Character Animation ARK',
  'CIN_': 'Cinematic', 'CIV_': 'Cinematic Variant', 'CNVF_': 'Conversation Fragment',
  'MA_': 'Map/Level Asset', 'MI_': 'Material Instance', 'AN_': 'Anim Notify',
  'AS_': 'Anim Sequence', 'AM_': 'Anim Montage', 'BS_': 'Blend Space',
};

function _ueClassify(relPath) {
  var bare = relPath.replace(/\.uasset$/i, '');
  var slash = bare.lastIndexOf('\\'); if (slash >= 0) bare = bare.slice(slash + 1);
  for (var pfx in _UE_ASSET_TYPES) {
    if (bare.startsWith(pfx)) return { prefix: pfx, type: _UE_ASSET_TYPES[pfx], name: bare };
  }
  if (bare.endsWith('_anm')) return { prefix: '', type: 'Animation Sequence', name: bare };
  return { prefix: '', type: 'Asset', name: bare };
}

function _ueBuildText(relPath, asset, dirName) {
  var l = ['Asset: ' + asset.name, 'Type: ' + asset.type, 'Path: /Game/' + relPath.replace(/\\/g, '/')];
  var parts = relPath.split('\\');
  if (parts.length > 2) l.push('Category: ' + parts.slice(0, -1).join(' > '));
  var sm = asset.name.match(/^(?:DA|ARK|BP|SMIC)_Station_(.+?)(?:_Behavior|_InteractionType)?$/i);
  if (sm) l.push('Station: ' + sm[1].split('_')[0]);
  if (dirName === 'Animation' || dirName === 'Character') {
    if (/_TrIn_/i.test(asset.name))  l.push('Transition: In');
    if (/_TrOut_/i.test(asset.name)) l.push('Transition: Out');
    if (/_1SH_/i.test(asset.name))   l.push('Event Response: OneShot');
    if (/_ATT_/i.test(asset.name))   l.push('Event Response: Attentive');
  }
  if (dirName === 'Story') {
    if (/^CNVF_/i.test(asset.name))     l.push('Narrative Type: Conversation Fragment');
    else if (/^CIN_/i.test(asset.name)) l.push('Narrative Type: Cinematic');
    else if (/^CIV_/i.test(asset.name)) l.push('Narrative Type: Cinematic Variant');
  }
  return l.join('\n');
}

function _ueHash(text) {
  var h = 0x811c9dc5;
  for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0') + ((h >>> 0 ^ text.length) >>> 0).toString(16).padStart(8, '0');
}

async function _writeChunksAsShard(tauriInvoke, ragPath, shardId, label, sourceType, taxonomy, chunks) {
  if (!tauriInvoke) throw new Error('No Tauri invoke bridge available');
  var registryPath = ragPath + '\\shard-registry.json';
  var registry = {};
  try {
    var regExists = await tauriInvoke('marketplace_path_exists', { path: registryPath });
    if (regExists) {
      var raw = await tauriInvoke('marketplace_read_text_file', { path: registryPath });
      registry = JSON.parse((raw || '').replace(/^\uFEFF/, '')) || {};
    }
  } catch (e) { console.warn('[KS:Shard] Registry read error (non-fatal):', e); }

  var lines = [];
  for (var i = 0; i < chunks.length; i++) {
    var c = chunks[i];
    lines.push(JSON.stringify({
      contentHash: _ueHash(c.id || (shardId + ':' + i)),
      sourceType: sourceType,
      sourceLabel: c.sourceLabel || label,
      title: c.title || 'Untitled',
      text: c.text || '',
      url: c.url || null,
      lastModified: null,
      taxonomy: c.taxonomy || taxonomy,
      extra: { sourceKind: c.sourceKind || sourceType, sourceLabel: c.sourceLabel || label },
    }));
  }

  if (lines.length > 0) {
    var shardDir = ragPath + '\\shards\\' + shardId;
    console.log('[KS:Shard] Writing', lines.length, 'chunks to', shardDir);
    try { await tauriInvoke('run_powershell', { script: 'New-Item -ItemType Directory -Force -Path "' + shardDir.replace(/\\/g, '\\\\') + '" | Out-Null' }); } catch (e) { console.warn('[KS:Shard] mkdir warning:', e); }
    await tauriInvoke('marketplace_write_text_file', { path: shardDir + '\\meta.jsonl', contents: lines.join('\n') });
    registry[shardId] = { id: shardId, label: label, sourceType: sourceType, taxonomy: taxonomy, chunkCount: lines.length, lastIndexed: new Date().toISOString() };
    await tauriInvoke('marketplace_write_text_file', { path: registryPath, contents: JSON.stringify(registry, null, 2) });
    console.log('[KS:Shard] Done:', shardId, lines.length, 'chunks');
  }
  return lines.length;
}

async function _runUeReshard(invoke, contentRoot, api, onProgress) {
  var MAX_PER_SHARD = 25000;
  var ragPath = api?.ragGetConfig?.()?.sharedPath || '';
  console.log('[KS:UE] Reshard: contentRoot=' + contentRoot + ' ragPath=' + ragPath);

  var rootExists = await invoke('marketplace_path_exists', { path: contentRoot });
  if (!rootExists) return { ok: false, error: 'Content root not found: ' + contentRoot };

  var registryPath = ragPath + '\\shard-registry.json';
  var registry = {};
  try {
    var regExists = await invoke('marketplace_path_exists', { path: registryPath });
    if (regExists) {
      var raw = await invoke('marketplace_read_text_file', { path: registryPath });
      registry = JSON.parse((raw || '').replace(/^\uFEFF/, '')) || {};
    }
  } catch (_) {}

  var results = [];
  for (var si = 0; si < _UE_SHARD_DEFS.length; si++) {
    var def = _UE_SHARD_DEFS[si];
    var scanDir = contentRoot + '\\' + def.dir;
    if (onProgress) onProgress({ stage: 'scanning', message: 'Scanning ' + def.dir + '\u2026', shardIndex: si, shardCount: _UE_SHARD_DEFS.length, shardId: def.id });

    var psScript = '$ErrorActionPreference = "SilentlyContinue"; '
      + 'if (-not (Test-Path "' + scanDir.replace(/\\/g, '\\\\') + '")) { Write-Output "[]"; exit }; '
      + '$f = Get-ChildItem -Path "' + scanDir.replace(/\\/g, '\\\\') + '" -Recurse -File -Filter "*.uasset" | Select-Object -First ' + (MAX_PER_SHARD * 2) + '; '
      + '$o = @(); foreach ($x in $f) { $o += $x.FullName.Replace("' + contentRoot.replace(/\\/g, '\\\\') + '\\\\", "") }; '
      + 'ConvertTo-Json $o -Compress';

    var psResult = await invoke('run_powershell', { script: psScript });
    if (psResult.exit_code !== 0) {
      console.warn('[KS:UE] Scan failed for', def.dir, psResult.stderr);
      results.push({ id: def.id, dir: def.dir, files: 0, chunks: 0, error: 'Scan failed' });
      continue;
    }

    var filePaths = [];
    try { filePaths = JSON.parse(psResult.stdout.trim()) || []; }
    catch (e) { console.warn('[KS:UE] Parse failed for', def.dir); }
    if (!Array.isArray(filePaths)) filePaths = typeof filePaths === 'string' ? [filePaths] : [];

    console.log('[KS:UE]', def.dir, ':', filePaths.length, 'files');
    if (onProgress) onProgress({ stage: 'chunking', message: def.dir + ': ' + filePaths.length.toLocaleString() + ' assets\u2026', shardIndex: si, shardCount: _UE_SHARD_DEFS.length, shardId: def.id });

    var lines = [];
    var cap = Math.min(filePaths.length, MAX_PER_SHARD);
    for (var fi = 0; fi < cap; fi++) {
      var relPath = filePaths[fi];
      var asset = _ueClassify(relPath);
      var text = _ueBuildText(relPath, asset, def.dir);
      lines.push(JSON.stringify({
        contentHash: _ueHash(relPath),
        sourceType: 'ue',
        title: asset.name,
        text: text,
        url: '/Game/' + relPath.replace(/\\/g, '/'),
        lastModified: null,
        taxonomy: def.tax,
        extra: { type: 'ue', assetType: asset.type, prefix: asset.prefix || null, contentArea: def.dir },
      }));
    }

    if (lines.length > 0) {
      if (onProgress) onProgress({ stage: 'writing', message: 'Writing ' + def.id + ' (' + lines.length.toLocaleString() + ' chunks)\u2026', shardIndex: si, shardCount: _UE_SHARD_DEFS.length, shardId: def.id });
      var shardDir = ragPath + '\\shards\\' + def.id;
      try { await invoke('run_powershell', { script: 'New-Item -ItemType Directory -Force -Path "' + shardDir.replace(/\\/g, '\\\\') + '" | Out-Null' }); } catch (_) {}
      await invoke('marketplace_write_text_file', { path: shardDir + '\\meta.jsonl', contents: lines.join('\n') });
      registry[def.id] = { id: def.id, label: def.label, sourceType: 'ue', taxonomy: def.tax, chunkCount: lines.length, fileCount: filePaths.length, lastIndexed: new Date().toISOString() };
    }
    results.push({ id: def.id, dir: def.dir, files: filePaths.length, chunks: lines.length, capped: filePaths.length > MAX_PER_SHARD ? filePaths.length - MAX_PER_SHARD : 0 });
  }

  await invoke('marketplace_write_text_file', { path: registryPath, contents: JSON.stringify(registry, null, 2) });
  var totalChunks = results.reduce(function (s, r) { return s + r.chunks; }, 0);
  var totalFiles  = results.reduce(function (s, r) { return s + r.files; }, 0);
  console.log('[KS:UE] Complete:', totalChunks, 'chunks from', totalFiles, 'files');
  if (onProgress) onProgress({ stage: 'done', message: 'Done \u2014 ' + totalChunks.toLocaleString() + ' chunks' });
  return { ok: true, totalChunks: totalChunks, totalFiles: totalFiles, shards: results, ragPath: ragPath };
}

// ---------------------------------------------------------------------------
// Site Crawler — MediaWiki API for Fandom/wiki, BFS HTML for others
// ---------------------------------------------------------------------------

function _isMediaWiki(url) {
  try {
    var h = new URL(url).hostname.toLowerCase();
    return h.includes('fandom.com') || h.includes('wikia.com') || h.includes('mediawiki') || h.includes('wikipedia.org') || h.includes('fextralife.com');
  } catch (_) { return false; }
}

function _wikiApiBase(url) {
  try {
    var u = new URL(url);
    return u.origin + '/api.php';
  } catch (_) { return null; }
}

function _wikiPageUrl(url, title) {
  try {
    var u = new URL(url);
    return u.origin + '/wiki/' + encodeURIComponent(title.replace(/ /g, '_'));
  } catch (_) { return null; }
}

function _stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '')
    .replace(/<aside[\s\S]*?<\/aside>/gi, '')
    .replace(/<table[^>]*class="[^"]*infobox[\s\S]*?<\/table>/gi, '')
    .replace(/<sup[\s\S]*?<\/sup>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function _mwApiGet(apiBase, params, httpFn) {
  var qs = Object.keys(params).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
  var url = apiBase + '?' + qs + '&format=json&origin=*';
  var resp;
  if (httpFn) {
    resp = await httpFn({ url: url, method: 'GET', headers: { Accept: 'application/json' } });
    if (resp.status && resp.status >= 400) throw new Error('MW API HTTP ' + resp.status);
    return resp.data || (typeof resp.raw === 'string' ? JSON.parse(resp.raw) : null);
  }
  var fr = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!fr.ok) throw new Error('MW API HTTP ' + fr.status);
  return fr.json();
}

async function _crawlMediaWiki(startUrl, maxPages, addFn, httpFn, onProgress, invoke, ragPath) {
  var apiBase = _wikiApiBase(startUrl);
  if (!apiBase) return { ok: false, error: 'Could not determine MediaWiki API endpoint.' };

  console.log('[KS:Wiki] Using MediaWiki API:', apiBase, '| maxPages:', maxPages);
  if (onProgress) onProgress({ phase: 'crawling', url: 'Enumerating wiki pages\u2026', indexed: 0, queued: 0, max: maxPages });

  var allTitles = [];
  var apcontinue = null;
  for (var batch = 0; batch < 200 && allTitles.length < maxPages; batch++) {
    var params = { action: 'query', list: 'allpages', aplimit: '500' };
    if (apcontinue) params.apcontinue = apcontinue;
    try {
      var data = await _mwApiGet(apiBase, params, httpFn);
      var pages = (data && data.query && data.query.allpages) || [];
      for (var pi = 0; pi < pages.length && allTitles.length < maxPages; pi++) {
        var t = pages[pi].title;
        if (!/^(File|Category|Template|MediaWiki|Module|User|User talk|Talk|Help):/i.test(t)) {
          allTitles.push(t);
        }
      }
      apcontinue = data && data['continue'] && data['continue'].apcontinue;
      if (!apcontinue || pages.length === 0) break;
      if (onProgress) onProgress({ phase: 'crawling', url: 'Enumerating pages\u2026 (' + allTitles.length + ' found)', indexed: 0, queued: allTitles.length, max: maxPages });
    } catch (e) {
      console.warn('[KS:Wiki] allpages batch error:', e);
      break;
    }
  }

  console.log('[KS:Wiki] Found', allTitles.length, 'article titles');
  if (allTitles.length === 0) return { ok: false, error: 'No wiki pages found.' };

  var indexed = 0;
  var errors = [];
  var wikiHost;
  try { wikiHost = new URL(startUrl).hostname.replace(/\./g, '_'); } catch (_) { wikiHost = 'wiki'; }
  var sharedSourceId = 'wiki_' + slugify(wikiHost) + '_' + Date.now().toString(36);
  sharedSourceId = sharedSourceId.slice(0, 100);
  var wikiLabel;
  try { wikiLabel = new URL(startUrl).hostname.replace('.fandom.com', '').replace('.wikia.com', '').replace(/-/g, ' '); } catch (_) { wikiLabel = 'Wiki'; }
  wikiLabel = wikiLabel.charAt(0).toUpperCase() + wikiLabel.slice(1) + ' Wiki';

  console.log('[KS:Wiki] Source ID:', sharedSourceId, '| Label:', wikiLabel);

  // Probe: try prop=extracts on 3 test pages to see if this wiki supports TextExtracts
  var useExtracts = false;
  try {
    var testTitles = allTitles.slice(0, 3).join('|');
    var testData = await _mwApiGet(apiBase, {
      action: 'query', titles: testTitles, prop: 'extracts', explaintext: '1', exlimit: 'max',
    }, httpFn);
    var testPages = (testData && testData.query && testData.query.pages) || {};
    var testIds = Object.keys(testPages);
    var gotExtract = false;
    for (var ti = 0; ti < testIds.length; ti++) {
      var tp = testPages[testIds[ti]];
      if (tp && tp.extract && tp.extract.length > 30) { gotExtract = true; break; }
    }
    if (gotExtract) {
      useExtracts = true;
      console.log('[KS:Wiki] TextExtracts probe succeeded, using batch mode');
    } else {
      console.log('[KS:Wiki] TextExtracts probe returned empty, falling back to action=parse');
    }
  } catch (probeErr) {
    console.log('[KS:Wiki] TextExtracts probe failed:', probeErr?.message, '- falling back to action=parse');
  }

  var allChunks = [];
  var chunkIdx = 0;
  var wikiTax = { root: 'website', group: 'wiki', path: ['website', 'wiki'], labelPath: ['Website', 'Wiki'] };

  function _makeChunks(title, text, pageUrl) {
    var parts = splitIntoChunks(text, 6000);
    for (var ci = 0; ci < parts.length; ci++) {
      allChunks.push({
        id: sharedSourceId + ':' + chunkIdx, sourceId: sharedSourceId, sourceKind: 'web_crawl', sourceLabel: wikiLabel,
        taxonomy: wikiTax,
        title: parts.length > 1 ? title + ' (part ' + (ci + 1) + '/' + parts.length + ')' : title,
        text: parts[ci], url: pageUrl,
      });
      chunkIdx++;
    }
  }

  if (useExtracts) {
    var BATCH_SIZE = 15;
    for (var bi = 0; bi < allTitles.length; bi += BATCH_SIZE) {
      var batchTitles = allTitles.slice(bi, bi + BATCH_SIZE);
      if (onProgress) onProgress({ phase: 'crawling', url: batchTitles[0] + (batchTitles.length > 1 ? ' \u2026 +' + (batchTitles.length - 1) : ''), indexed: indexed, queued: allTitles.length - bi, max: allTitles.length });
      try {
        var joined = batchTitles.join('|');
        var extData = await _mwApiGet(apiBase, {
          action: 'query', titles: joined, prop: 'extracts', explaintext: '1', exlimit: 'max',
        }, httpFn);
        var queryPages = (extData && extData.query && extData.query.pages) || {};
        var pageIds = Object.keys(queryPages);
        for (var pk = 0; pk < pageIds.length; pk++) {
          var pg = queryPages[pageIds[pk]];
          if (!pg || pg.missing !== undefined) continue;
          var extract = pg.extract || '';
          if (extract.length < 30) continue;
          _makeChunks(pg.title || 'Untitled', extract, _wikiPageUrl(startUrl, pg.title || 'Untitled'));
          indexed++;
        }
      } catch (e) {
        errors.push('batch ' + bi + ': ' + (e?.message || 'error'));
      }
      if (bi % (BATCH_SIZE * 4) === 0 && bi > 0) await new Promise(function (r) { setTimeout(r, 0); });
    }
  } else {
    for (var pi = 0; pi < allTitles.length; pi++) {
      var title = allTitles[pi];
      if (onProgress) onProgress({ phase: 'crawling', url: title, indexed: indexed, queued: allTitles.length - pi, max: allTitles.length });
      if (pi % 50 === 0 && pi > 0) console.log('[KS:Wiki] Progress:', indexed, '/', pi, 'of', allTitles.length);
      try {
        var parseData = await _mwApiGet(apiBase, {
          action: 'parse', page: title, prop: 'text', disablelimitreport: '1', disableeditsection: '1', disabletoc: '1',
        }, httpFn);
        var htmlContent = parseData && parseData.parse && parseData.parse.text;
        if (typeof htmlContent === 'object' && htmlContent['*']) htmlContent = htmlContent['*'];
        if (typeof htmlContent !== 'string' || htmlContent.length < 50) continue;
        var text = _stripHtml(htmlContent);
        if (text.length < 30) continue;
        _makeChunks(title, text, _wikiPageUrl(startUrl, title));
        indexed++;
      } catch (e) {
        errors.push(title + ' (' + (e?.message || 'error') + ')');
      }
      if (pi % 10 === 0 && pi > 0) await new Promise(function (r) { setTimeout(r, 0); });
    }
  }

  // Write as disk shard if invoke is available (persistent across restarts)
  if (invoke && ragPath && allChunks.length > 0) {
    if (onProgress) onProgress({ phase: 'writing', url: 'Writing ' + allChunks.length + ' chunks to shard\u2026', indexed: indexed, queued: 0, max: allTitles.length });
    try {
      await _writeChunksAsShard(invoke, ragPath, sharedSourceId, wikiLabel, 'web_crawl', wikiTax, allChunks);
      console.log('[KS:Wiki] Wrote shard to disk:', sharedSourceId, allChunks.length, 'chunks');
    } catch (shardErr) {
      console.warn('[KS:Wiki] Shard write failed, falling back to personal registry:', shardErr);
      if (typeof addFn === 'function') {
        try { await addFn({ registry: 'personal', sourceId: sharedSourceId, chunks: allChunks }); } catch (_) {}
      }
    }
  } else if (typeof addFn === 'function' && allChunks.length > 0) {
    try { await addFn({ registry: 'personal', sourceId: sharedSourceId, chunks: allChunks }); } catch (_) {}
  }

  console.log('[KS:Wiki] Done:', indexed, 'pages indexed,', chunkIdx, 'total chunks,', errors.length, 'errors');
  return { ok: indexed > 0, indexed: indexed, errors: errors };
}

async function _crawlGenericSite(startUrl, maxPages, addFn, httpFn, onProgress, invoke, ragPath) {
  var visited = new Set();
  var queue = [{ url: startUrl, depth: 0 }];
  var MAX_DEPTH = 3;
  var indexed = 0;
  var errors = [];

  var siteHost;
  try { siteHost = new URL(startUrl).hostname.replace(/\./g, '_'); } catch (_) { siteHost = 'site'; }
  var sharedSourceId = 'crawl_' + slugify(siteHost) + '_' + Date.now().toString(36);
  sharedSourceId = sharedSourceId.slice(0, 100);
  var siteLabel;
  try { siteLabel = new URL(startUrl).hostname; } catch (_) { siteLabel = startUrl; }

  var allChunks = [];
  var chunkIdx = 0;
  var crawlTax = { root: 'website', group: 'crawl', path: ['website', 'crawl'], labelPath: ['Website', 'Web Crawl'] };

  function _normalizeUrl(raw, base) {
    try {
      var u = new URL(raw, base);
      u.hash = '';
      u.search = '';
      var s = u.toString();
      if (s.endsWith('/')) s = s.slice(0, -1);
      return s;
    } catch (_) { return null; }
  }

  function _sameDomain(a, b) {
    try { return new URL(a).hostname === new URL(b).hostname; } catch (_) { return false; }
  }

  function _extractLinks(html, baseUrl) {
    var links = [];
    var re = /href\s*=\s*["']([^"'#]+)/gi;
    var m;
    while ((m = re.exec(html)) !== null) {
      var href = m[1];
      if (/\.(png|jpg|jpeg|gif|svg|ico|css|js|woff|woff2|ttf|eot|mp4|mp3|zip|pdf|exe)(\?|$)/i.test(href)) continue;
      var abs = _normalizeUrl(href, baseUrl);
      if (abs && _sameDomain(abs, baseUrl) && !visited.has(abs)) links.push(abs);
    }
    return links;
  }

  var startNorm = _normalizeUrl(startUrl, startUrl) || startUrl;
  visited.add(startNorm);

  while (queue.length > 0 && indexed < maxPages) {
    var item = queue.shift();
    var url = item.url;
    var depth = item.depth;

    if (onProgress) onProgress({ phase: 'crawling', url: url, indexed: indexed, queued: queue.length, max: maxPages });
    console.log('[KS:Crawl] Fetching (' + (indexed + 1) + '/' + maxPages + '):', url);

    try {
      var resp;
      if (httpFn) {
        resp = await httpFn({ url: url, method: 'GET', headers: { Accept: 'text/html,application/xhtml+xml,*/*', 'User-Agent': 'MaraudersLedger/1.0' } });
      } else {
        var fr = await fetch(url);
        resp = { status: fr.status, raw: await fr.text() };
      }
      if (!resp || (resp.status && resp.status >= 400)) {
        errors.push(url + ' (HTTP ' + (resp?.status || '?') + ')');
        continue;
      }
      var html = resp.raw || resp.data || '';
      if (typeof html !== 'string' || html.length < 50) continue;

      if (depth < MAX_DEPTH) {
        var newLinks = _extractLinks(html, url);
        for (var li = 0; li < newLinks.length && queue.length + indexed < maxPages * 2; li++) {
          if (!visited.has(newLinks[li])) {
            visited.add(newLinks[li]);
            queue.push({ url: newLinks[li], depth: depth + 1 });
          }
        }
      }

      var titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      var pageTitle = titleMatch ? titleMatch[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#\d+;/g, '').trim() : url;
      var text = _stripHtml(html);
      if (text.length < 30) continue;

      var parts = splitIntoChunks(text, 6000);
      for (var ci = 0; ci < parts.length; ci++) {
        allChunks.push({
          id: sharedSourceId + ':' + chunkIdx, sourceId: sharedSourceId, sourceKind: 'web_crawl', sourceLabel: siteLabel,
          taxonomy: crawlTax,
          title: parts.length > 1 ? pageTitle + ' (part ' + (ci + 1) + '/' + parts.length + ')' : pageTitle,
          text: parts[ci], url: url,
        });
        chunkIdx++;
      }
      indexed++;
    } catch (e) {
      errors.push(url + ' (' + (e?.message || 'error') + ')');
    }

    if (indexed % 5 === 0) await new Promise(function (r) { setTimeout(r, 0); });
  }

  if (invoke && ragPath && allChunks.length > 0) {
    if (onProgress) onProgress({ phase: 'writing', url: 'Writing ' + allChunks.length + ' chunks to shard\u2026', indexed: indexed, queued: 0, max: maxPages });
    try {
      await _writeChunksAsShard(invoke, ragPath, sharedSourceId, siteLabel, 'web_crawl', crawlTax, allChunks);
    } catch (shardErr) {
      console.warn('[KS:Crawl] Shard write failed, falling back to personal registry:', shardErr);
      if (typeof addFn === 'function') {
        try { await addFn({ registry: 'personal', sourceId: sharedSourceId, chunks: allChunks }); } catch (_) {}
      }
    }
  } else if (typeof addFn === 'function' && allChunks.length > 0) {
    try { await addFn({ registry: 'personal', sourceId: sharedSourceId, chunks: allChunks }); } catch (_) {}
  }

  console.log('[KS:Crawl] Done:', indexed, 'pages indexed,', chunkIdx, 'total chunks,', errors.length, 'errors');
  return { ok: indexed > 0, indexed: indexed, errors: errors };
}

async function _crawlSite(startUrl, maxPages, addFn, httpFn, onProgress, invoke, ragPath) {
  if (_isMediaWiki(startUrl)) {
    console.log('[KS:Crawl] Detected MediaWiki/Fandom site, using API scraper');
    return _crawlMediaWiki(startUrl, maxPages, addFn, httpFn, onProgress, invoke, ragPath);
  }
  console.log('[KS:Crawl] Using generic HTML crawler');
  return _crawlGenericSite(startUrl, maxPages, addFn, httpFn, onProgress, invoke, ragPath);
}

// ---------------------------------------------------------------------------
// PotterDB REST API sync (characters, spells, potions, books/chapters, movies)
// ---------------------------------------------------------------------------
var _POTTERDB_BASE = 'https://api.potterdb.com/v1';
var _POTTERDB_SOURCE_PREFIX = 'potterdb';

async function _fetchPotterPages(endpoint, httpFn, onCount) {
  var items = [];
  var url = _POTTERDB_BASE + endpoint + '?page[size]=100';
  for (var safety = 0; safety < 100 && url; safety++) {
    var resp;
    if (httpFn) {
      resp = await httpFn({ url: url, method: 'GET', headers: { Accept: 'application/json' } });
    } else {
      var fr = await fetch(url, { headers: { Accept: 'application/json' } });
      resp = { data: await fr.json() };
    }
    var body = resp?.data;
    if (!body) break;
    if (Array.isArray(body.data)) items = items.concat(body.data);
    if (onCount) onCount(items.length);
    var next = (body.links && body.links.next) || null;
    url = next || null;
  }
  return items;
}

function _potterChunk(type, item) {
  var a = item.attributes || {};
  var parts = [];
  if (type === 'spell') {
    if (a.incantation)  parts.push('Incantation: ' + a.incantation);
    if (a.effect)       parts.push('Effect: ' + a.effect);
    if (a.category)     parts.push('Category: ' + a.category);
    if (a.type)         parts.push('Type: ' + a.type);
    if (a.light)        parts.push('Light colour: ' + a.light);
    if (a.hand)         parts.push('Hand movement: ' + a.hand);
    if (a.creator)      parts.push('Creator: ' + a.creator);
  } else if (type === 'potion') {
    if (a.effect)          parts.push('Effect: ' + a.effect);
    if (a.characteristics) parts.push('Characteristics: ' + a.characteristics);
    if (a.difficulty)      parts.push('Difficulty: ' + a.difficulty);
    if (a.ingredients)     parts.push('Ingredients: ' + a.ingredients);
    if (a.inventors)       parts.push('Inventors: ' + a.inventors);
    if (a.side_effects)    parts.push('Side effects: ' + a.side_effects);
    if (a.time)            parts.push('Brewing time: ' + a.time);
  } else if (type === 'character') {
    if (a.species)    parts.push('Species: ' + a.species);
    if (a.gender)     parts.push('Gender: ' + a.gender);
    if (a.house)      parts.push('House: ' + a.house);
    if (a.ancestry)   parts.push('Ancestry: ' + a.ancestry);
    if (a.wand)       parts.push('Wand: ' + a.wand);
    if (a.patronus)   parts.push('Patronus: ' + a.patronus);
    if (a.animagus)   parts.push('Animagus form: ' + a.animagus);
    if (a.born)       parts.push('Born: ' + a.born);
    if (a.died)       parts.push('Died: ' + a.died);
    if (a.jobs)       parts.push('Jobs: ' + a.jobs);
    if (a.boggart)    parts.push('Boggart: ' + a.boggart);
    if (a.eye_color)  parts.push('Eye colour: ' + a.eye_color);
    if (a.hair_color) parts.push('Hair colour: ' + a.hair_color);
    if (a.marital_status) parts.push('Marital status: ' + a.marital_status);
    if (a.nationality)    parts.push('Nationality: ' + a.nationality);
    if (a.blood_status)   parts.push('Blood status: ' + a.blood_status);
    if (a.titles)         parts.push('Titles: ' + a.titles);
    if (a.alias_names && a.alias_names.length) parts.push('Also known as: ' + (Array.isArray(a.alias_names) ? a.alias_names.join(', ') : a.alias_names));
    if (a.family_members && a.family_members.length) parts.push('Family: ' + (Array.isArray(a.family_members) ? a.family_members.join(', ') : a.family_members));
  } else if (type === 'book') {
    if (a.author)       parts.push('Author: ' + a.author);
    if (a.release_date) parts.push('Released: ' + a.release_date);
    if (a.pages)        parts.push('Pages: ' + a.pages);
    if (a.dedication)   parts.push('Dedication: ' + a.dedication);
    if (a.summary)      parts.push(a.summary);
  } else if (type === 'movie') {
    if (a.director)      parts.push('Director: ' + a.director);
    if (a.release_date)  parts.push('Released: ' + a.release_date);
    if (a.budget)        parts.push('Budget: ' + a.budget);
    if (a.box_office)    parts.push('Box office: ' + a.box_office);
    if (a.running_time)  parts.push('Runtime: ' + a.running_time);
    if (a.rating)        parts.push('Rating: ' + a.rating);
    if (a.screenwriters && a.screenwriters.length) parts.push('Screenwriters: ' + (Array.isArray(a.screenwriters) ? a.screenwriters.join(', ') : a.screenwriters));
    if (a.producers && a.producers.length) parts.push('Producers: ' + (Array.isArray(a.producers) ? a.producers.join(', ') : a.producers));
    if (a.summary)       parts.push(a.summary);
  } else if (type === 'chapter') {
    if (a.order)   parts.push('Chapter ' + a.order);
    if (a.summary) parts.push(a.summary);
  }
  var name = a.name || a.title || item.id;
  var suffix = type === 'chapter' ? 'chapter' : type;
  return {
    id: _POTTERDB_SOURCE_PREFIX + '-' + type + '-' + item.id,
    sourceId: _POTTERDB_SOURCE_PREFIX,
    sourceKind: 'potterdb',
    sourceLabel: 'Potter DB',
    taxonomy: { root: 'website', group: 'potterdb', path: ['website', 'potterdb'], labelPath: ['Website', 'Potter DB'] },
    title: name + ' (' + suffix + ')',
    text: parts.join('\n') || name,
    url: a.wiki || null,
  };
}

async function _syncPotterDb(httpFn, addFn, removeFn, onProgress, invoke, ragPath) {
  console.log('[KS:Potter] Starting PotterDB sync...');
  if (typeof removeFn === 'function') {
    try { removeFn({ registry: 'personal', sourceId: _POTTERDB_SOURCE_PREFIX }); } catch (_) {}
  }
  var chunks = [];
  var errors = [];
  var resources = [
    { type: 'spell',     endpoint: '/spells' },
    { type: 'potion',    endpoint: '/potions' },
    { type: 'character', endpoint: '/characters' },
    { type: 'book',      endpoint: '/books' },
    { type: 'movie',     endpoint: '/movies' },
  ];
  for (var ri = 0; ri < resources.length; ri++) {
    var r = resources[ri];
    if (onProgress) onProgress({ phase: r.type, count: 0, total: resources.length, idx: ri });
    try {
      var items = await _fetchPotterPages(r.endpoint, httpFn, function (n) {
        if (onProgress) onProgress({ phase: r.type, count: n, total: resources.length, idx: ri });
      });
      for (var j = 0; j < items.length; j++) chunks.push(_potterChunk(r.type, items[j]));
      console.log('[KS:Potter]', r.type + ':', items.length, 'items');

      if (r.type === 'book') {
        for (var bi = 0; bi < items.length; bi++) {
          try {
            var chapItems = await _fetchPotterPages('/books/' + items[bi].id + '/chapters', httpFn, null);
            for (var ci = 0; ci < chapItems.length; ci++) chunks.push(_potterChunk('chapter', chapItems[ci]));
            console.log('[KS:Potter] chapters for', items[bi].attributes?.title || items[bi].id + ':', chapItems.length);
          } catch (ce) { errors.push('chapters: ' + (ce.message || ce)); }
        }
      }
    } catch (e) { errors.push(r.type + ': ' + (e.message || e)); }
  }
  if (chunks.length === 0) {
    return { ok: false, error: 'No data returned from Potter DB. ' + (errors.length ? errors.join('; ') : 'Check network.') };
  }
  var potterTax = { root: 'website', group: 'potterdb', path: ['website', 'potterdb'], labelPath: ['Website', 'Potter DB'] };
  if (invoke && ragPath) {
    try {
      await _writeChunksAsShard(invoke, ragPath, 'potterdb', 'Potter DB', 'potterdb', potterTax, chunks);
      console.log('[KS:Potter] Wrote shard to disk:', chunks.length, 'chunks');
    } catch (shardErr) {
      console.warn('[KS:Potter] Shard write failed, falling back to personal registry:', shardErr);
      if (typeof addFn === 'function') {
        try { await addFn({ registry: 'personal', sourceId: _POTTERDB_SOURCE_PREFIX, chunks: chunks }); } catch (_) {}
      }
    }
  } else if (typeof addFn === 'function') {
    await addFn({ registry: 'personal', sourceId: _POTTERDB_SOURCE_PREFIX, chunks: chunks });
  }
  try { localStorage.setItem('maraudersLedger_potterdb_status', JSON.stringify({ synced: true, chunkCount: chunks.length, lastSync: new Date().toISOString() })); } catch (_) {}
  console.log('[KS:Potter] Sync complete:', chunks.length, 'chunks');
  return { ok: true, chunkCount: chunks.length, errors: errors.length ? errors : undefined };
}

const TAXONOMY_ROOT_LABELS = {
  confluence: 'Confluence', ue: 'Unreal Engine', website: 'Website',
  kb: 'Knowledge Base', slack: 'Slack', jira: 'Jira', custom: 'Other',
  potterdb: 'Potter DB',
};
const TAXONOMY_ROOT_ICONS = {
  confluence: '\u{1F4DA}', ue: '\u2699\uFE0F', website: '\u{1F310}',
  kb: '\u{1F4D6}', slack: '\u{1F4AC}', jira: '\u2713', custom: '\u{1F4C4}',
  potterdb: '\u2728',
};
const TAXONOMY_ROOT_COLORS = {
  confluence: 'border-blue-400',
  ue:        'border-cyan-400',
  website:   'border-amber-400',
  kb:        'border-purple-400',
  slack:     'border-green-400',
  jira:      'border-indigo-400',
  custom:    'border-gray-300',
};
const TAXONOMY_ROOT_BG = {
  confluence: 'bg-blue-50 dark:bg-blue-900/20',
  ue:        'bg-cyan-50 dark:bg-cyan-900/20',
  website:   'bg-amber-50 dark:bg-amber-900/20',
  kb:        'bg-purple-50 dark:bg-purple-900/20',
  slack:     'bg-green-50 dark:bg-green-900/20',
  jira:      'bg-indigo-50 dark:bg-indigo-900/20',
  custom:    'bg-gray-50 dark:bg-gray-800/40',
};

function inferSourceTaxonomy(s) {
  const api = typeof window !== 'undefined' ? (window.appAPI || window.electronAPI) : null;
  if (s.taxonomy && s.taxonomy.path && s.taxonomy.path.length) return s.taxonomy;
  if (typeof api?.inferTaxonomy === 'function') return api.inferTaxonomy(s);
  const kind = String(s.sourceKind || s.type || 'custom').toLowerCase();
  if (kind === 'confluence') return { root: 'confluence', group: 'pages', path: ['confluence', 'pages'], labelPath: ['Confluence', 'Pages'] };
  if (kind === 'potterdb') return { root: 'website', group: 'potterdb', path: ['website', 'potterdb'], labelPath: ['Website', 'Potter DB'] };
  if (kind === 'slack') return { root: 'slack', group: 'messages', path: ['slack', 'messages'], labelPath: ['Slack', 'Messages'] };
  if (kind === 'kb' || kind === 'knowledge-base') return { root: 'kb', group: 'manual', path: ['kb', 'manual'], labelPath: ['Knowledge Base', 'Manual'] };
  if (kind === 'wiki' || kind === 'web_crawl') return { root: 'website', group: 'crawl', path: ['website', 'crawl'], labelPath: ['Website', 'Web Crawl'] };
  const haystack = ((s.sourceId || '') + ' ' + (s.sourceLabel || '') + ' ' + (s.name || '')).toLowerCase();
  if (/ue__|unreal|\.uasset|blueprint|articy|station/i.test(haystack)) return { root: 'ue', group: 'general', path: ['ue', 'general'], labelPath: ['Unreal Engine', 'General'] };
  return { root: 'custom', group: null, path: ['custom'], labelPath: ['Other'] };
}

function normalizeSource(s) {
  const id = s.sourceId || s.id;
  const name = s.sourceLabel || s.name || id || 'source';
  const chunkCount = s.chunkCount || 0;
  const indexed = chunkCount > 0;
  const kind = String(s.sourceKind || s.type || 'custom').toLowerCase();
  const type = s.type || (kind === 'wiki' ? 'crawl' : kind === 'files' ? 'folder' : 'file');
  const fileType = s.fileType || kind;
  const isBundled = type === 'folder' || type === 'crawl' || kind === 'wiki';
  const taxonomy = inferSourceTaxonomy(s);
  return { ...s, id, name, chunkCount, indexed, type, fileType, isBundled, taxonomy, active: s.active !== false };
}

function groupSourcesByTaxonomy(sources) {
  const groups = new Map();
  for (const s of sources) {
    const root = s.taxonomy?.root || 'custom';
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(s);
  }
  const order = ['confluence', 'ue', 'website', 'kb', 'slack', 'jira', 'custom'];
  const sorted = [];
  for (const key of order) { if (groups.has(key)) sorted.push([key, groups.get(key)]); }
  for (const [key, items] of groups) { if (!order.includes(key)) sorted.push([key, items]); }
  return sorted;
}

// ---------------------------------------------------------------------------
// Tab: Overview
// ---------------------------------------------------------------------------
function OverviewTab({ sources, confData, shardInfo, onTabSwitch }) {
  const grouped = groupSourcesByTaxonomy(sources);
  const totalChunks = sources.reduce((sum, s) => sum + (s.chunkCount || 0), 0);
  const totalActive = sources.filter(s => s.active !== false).length;

  return (
    <div className="space-y-3">
      {/* Stats bar */}
      <div className="flex items-center gap-3 text-[10px] text-hp-muted dark:text-hp-muted-dark">
        <span>{totalActive}/{sources.length} sources active</span>
        <span className="w-px h-3 bg-hp-border dark:bg-hp-border-dark" />
        <span>{totalChunks.toLocaleString()} total chunks</span>
        {confData && confData.pages?.length > 0 && (
          <>
            <span className="w-px h-3 bg-hp-border dark:bg-hp-border-dark" />
            <span>{confData.pages.length} Confluence pages synced</span>
          </>
        )}
        {shardInfo.length > 0 && (
          <>
            <span className="w-px h-3 bg-hp-border dark:bg-hp-border-dark" />
            <span>{shardInfo.length} shared shards loaded</span>
          </>
        )}
      </div>

      {/* Per-root summary cards */}
      {grouped.length > 0 ? (
        <div className="grid grid-cols-2 gap-2">
          {grouped.map(([rootKey, groupSources]) => {
            const rootLabel = TAXONOMY_ROOT_LABELS[rootKey] || rootKey;
            const rootIcon = TAXONOMY_ROOT_ICONS[rootKey] || '\u{1F4C4}';
            const rootBg = TAXONOMY_ROOT_BG[rootKey] || TAXONOMY_ROOT_BG.custom;
            const borderColor = TAXONOMY_ROOT_COLORS[rootKey] || TAXONOMY_ROOT_COLORS.custom;
            const chunkSum = groupSources.reduce((sum, s) => sum + (s.chunkCount || 0), 0);
            const activeCount = groupSources.filter(s => s.active !== false).length;
            const subGroups = new Map();
            for (const s of groupSources) {
              const g = s.taxonomy?.group || 'general';
              if (!subGroups.has(g)) subGroups.set(g, 0);
              subGroups.set(g, subGroups.get(g) + 1);
            }
            const isConnector = rootKey === 'confluence' || rootKey === 'ue' || rootKey === 'jira' || rootKey === 'slack';
            const targetTab = isConnector ? 'connectors' : 'custom';
            return (
              <button
                key={rootKey}
                type="button"
                onClick={() => onTabSwitch(targetTab)}
                className={`text-left rounded-lg border-l-[3px] ${borderColor} ${rootBg} p-3 hover:shadow-sm transition-shadow cursor-pointer`}
              >
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-base">{rootIcon}</span>
                  <span className="text-xs font-semibold text-hp-text dark:text-hp-text-dark">{rootLabel}</span>
                </div>
                <div className="text-[10px] text-hp-muted dark:text-hp-muted-dark space-y-0.5">
                  <div>{activeCount}/{groupSources.length} sources &middot; {chunkSum.toLocaleString()} chunks</div>
                  {subGroups.size > 1 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {[...subGroups.entries()].map(([g, count]) => (
                        <span key={g} className="px-1.5 py-0.5 rounded bg-white/60 dark:bg-black/20 text-[9px]">{g} ({count})</span>
                      ))}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="text-center py-6">
          <p className="text-xs text-hp-muted dark:text-hp-muted-dark mb-2">No knowledge sources indexed yet.</p>
          <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
            Go to <button type="button" onClick={() => onTabSwitch('connectors')} className="text-blue-500 underline">Connectors</button> to sync Confluence or shared shards,
            or <button type="button" onClick={() => onTabSwitch('custom')} className="text-blue-500 underline">Custom Sources</button> to add files and URLs.
          </p>
        </div>
      )}

      {/* Confluence quick status */}
      {confData && (
        <div className="rounded-lg border border-blue-200 dark:border-blue-800/40 bg-blue-50/50 dark:bg-blue-900/10 p-2.5 flex items-center gap-3">
          <span className="text-base">{TAXONOMY_ROOT_ICONS.confluence}</span>
          <div className="flex-1 min-w-0">
            <span className="text-[11px] font-medium text-hp-text dark:text-hp-text-dark">Confluence</span>
            <span className="text-[10px] text-hp-muted dark:text-hp-muted-dark ml-2">
              {confData.pages?.length || 0} pages synced
              {confData.hasMore && ` · ${confData.totalAvailable ? (confData.totalAvailable - (confData.pages?.length || 0)) + ' more available' : 'more available'}`}
              {confData.lastSync && ` · Last: ${new Date(confData.lastSync).toLocaleDateString()}`}
            </span>
          </div>
          <button type="button" onClick={() => onTabSwitch('connectors')} className="text-[10px] text-blue-500 hover:text-blue-600 whitespace-nowrap">
            Manage &rarr;
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab: Connectors
// ---------------------------------------------------------------------------
function ConnectorsTab({ sources, api, confData, setConfData, shardInfo, reloadShards, reloadingShard, onToggleSource, loadSources }) {
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState(null);
  const [resharding, setResharding] = useState(false);
  const [reshardProgress, setReshardProgress] = useState(null);
  const [reshardResult, setReshardResult] = useState(null);
  const [ueContentRoot, setUeContentRoot] = useState('D:\\sun-dev\\Sundance\\Content');
  const [potterSyncing, setPotterSyncing] = useState(false);
  const [potterProgress, setPotterProgress] = useState(null);
  const [potterResult, setPotterResult] = useState(null);
  const hasConf = typeof api?.confluenceGetData === 'function';
  const hasShards = typeof api?.ragGetShardInfo === 'function';
  const _tauri = api?.tauriInvoke || (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) || null;
  const hasReshard = !!_tauri;

  var potterStatus = null;
  try { var _ps = localStorage.getItem('maraudersLedger_potterdb_status'); if (_ps) potterStatus = JSON.parse(_ps); } catch (_) {}

  async function handlePotterSync() {
    setPotterSyncing(true);
    setPotterResult(null);
    setPotterProgress({ phase: 'starting', count: 0, idx: 0, total: 5 });
    var httpFn = api?.httpRequestJson || api?.tauriHttpJson || null;
    var _ragPath = api?.ragGetConfig?.()?.sharedPath || '';
    var _tauriInvoke = api?.tauriInvoke || _tauri || null;
    console.log('[KS:Potter] invoke available:', !!_tauriInvoke, '| ragPath:', _ragPath);
    try {
      var res = await _syncPotterDb(httpFn, api?.ragAddSource, api?.ragRemoveSource, function (p) { setPotterProgress(p); }, _tauriInvoke, _ragPath);
      if (res?.ok) {
        var shardCheck = '';
        if (_tauriInvoke) {
          try {
            var exists = await _tauriInvoke('marketplace_path_exists', { path: _ragPath + '\\shards\\potterdb\\meta.jsonl' });
            shardCheck = exists ? ' \u2713 shard on disk' : ' (shard file not found!)';
          } catch (_) {}
        }
        setPotterResult({ ok: true, message: res.chunkCount.toLocaleString() + ' chunks indexed' + shardCheck + (res.errors?.length ? ' (' + res.errors.length + ' warnings)' : '') });
        if (typeof api?.ragLoadShared === 'function') {
          try { await api.ragLoadShared(); } catch (_) {}
        }
        loadSources();
      } else {
        setPotterResult({ ok: false, message: res?.error || 'Sync failed' });
      }
    } catch (e) {
      console.error('[KS:Potter] Sync error:', e);
      setPotterResult({ ok: false, message: e?.message || 'Sync error' });
    } finally {
      setPotterSyncing(false);
      setPotterProgress(null);
    }
  }

  function handlePotterClear() {
    if (typeof api?.ragRemoveSource === 'function') {
      api.ragRemoveSource({ registry: 'personal', sourceId: _POTTERDB_SOURCE_PREFIX });
    }
    try { localStorage.removeItem('maraudersLedger_potterdb_chunks'); } catch (_) {}
    try { localStorage.removeItem('maraudersLedger_potterdb_status'); } catch (_) {}
    setPotterResult(null);
    loadSources();
  }

  async function handleConfSync() {
    if (!api?.confluenceSync) return;
    setSyncing(true);
    setSyncMsg(null);
    console.log('[KS:Hub] Triggering Confluence sync...');
    try {
      const res = await api.confluenceSync();
      if (res?.ok) {
        // Force shard write from extension side (host setTimeout may not await properly)
        var ragCfg = api?.ragGetConfig?.();
        var sp = ragCfg?.sharedPath;
        if (sp && typeof api?.confluenceWriteRagShard === 'function') {
          try {
            var shardRes = await api.confluenceWriteRagShard(sp);
            console.log('[KS:Hub] Confluence shard write:', shardRes);
            setSyncMsg('Sync complete \u2014 ' + (shardRes?.chunksWritten || 0) + ' chunks written to shard');
          } catch (se) {
            console.warn('[KS:Hub] Confluence shard write failed:', se);
            setSyncMsg('Sync complete (shard write failed: ' + (se?.message || 'error') + ')');
          }
        } else {
          setSyncMsg('Sync complete');
        }
        const fresh = await api.confluenceGetData?.();
        if (fresh) setConfData(fresh);
        if (typeof api?.ragLoadShared === 'function') {
          try { await api.ragLoadShared(); } catch (_) {}
        }
        loadSources();
      } else {
        setSyncMsg(res?.error || 'Sync failed');
      }
    } catch (e) {
      setSyncMsg(e?.message || 'Sync error');
    } finally {
      setSyncing(false);
    }
  }

  async function handleConfSyncMore() {
    if (!api?.confluenceSyncMore) return;
    setSyncing(true);
    setSyncMsg(null);
    console.log('[KS:Hub] Triggering Confluence sync more...');
    try {
      const res = await api.confluenceSyncMore();
      if (res?.ok) {
        var ragCfg = api?.ragGetConfig?.();
        var sp = ragCfg?.sharedPath;
        if (sp && res.added > 0 && typeof api?.confluenceWriteRagShard === 'function') {
          try {
            var shardRes = await api.confluenceWriteRagShard(sp);
            console.log('[KS:Hub] Confluence shard write after syncMore:', shardRes);
            setSyncMsg('Added ' + (res.added || 0) + ' pages \u2014 shard updated (' + (shardRes?.chunksWritten || 0) + ' chunks)');
          } catch (_) {
            setSyncMsg('Added ' + (res.added || 0) + ' new pages');
          }
        } else {
          setSyncMsg('Added ' + (res.added || 0) + ' new pages');
        }
        const fresh = await api.confluenceGetData?.();
        if (fresh) setConfData(fresh);
        if (typeof api?.ragLoadShared === 'function') {
          try { await api.ragLoadShared(); } catch (_) {}
        }
        loadSources();
      } else {
        setSyncMsg(res?.error || 'Sync more failed');
      }
    } catch (e) {
      setSyncMsg(e?.message || 'Sync error');
    } finally {
      setSyncing(false);
    }
  }

  async function handleUeReshard() {
    if (!_tauri) return;
    setResharding(true);
    setReshardResult(null);
    setReshardProgress({ stage: 'starting', message: 'Starting UE reshard\u2026' });
    console.log('[KS:UE] Triggering reshard for:', ueContentRoot);
    try {
      var res = await _runUeReshard(_tauri, ueContentRoot, api, function (p) { setReshardProgress(p); });
      if (res?.ok) {
        setReshardResult({ ok: true, message: res.totalChunks.toLocaleString() + ' chunks from ' + res.totalFiles.toLocaleString() + ' files across ' + res.shards.length + ' shards', shards: res.shards });
        reloadShards();
      } else {
        setReshardResult({ ok: false, message: res?.error || 'Reshard failed' });
      }
    } catch (e) {
      console.error('[KS:UE] Reshard error:', e);
      setReshardResult({ ok: false, message: e?.message || 'Reshard error' });
    } finally {
      setResharding(false);
      setReshardProgress(null);
    }
  }

  const confSources = sources.filter(s => s.taxonomy?.root === 'confluence');
  const confChunks = confSources.reduce((sum, s) => sum + (s.chunkCount || 0), 0);

  const shardSources = sources.filter(s => s.registry === 'shared');
  const shardGroups = groupSourcesByTaxonomy(shardSources);

  return (
    <div className="space-y-4">
      {/* Confluence connector */}
      <div className="rounded-lg border border-blue-200 dark:border-blue-800/40 overflow-hidden">
        <div className="flex items-center gap-3 px-3 py-2.5 bg-blue-50 dark:bg-blue-900/20">
          <span className="text-base">{TAXONOMY_ROOT_ICONS.confluence}</span>
          <div className="flex-1 min-w-0">
            <span className="text-xs font-semibold text-hp-text dark:text-hp-text-dark">Confluence</span>
            {hasConf ? (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">connected</span>
            ) : (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-800 text-gray-500">not available</span>
            )}
          </div>
          {hasConf && (
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={handleConfSync} disabled={syncing}
                className="px-2.5 py-1 text-[10px] font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-md transition-colors">
                {syncing ? 'Syncing...' : 'Sync Now'}
              </button>
              {confData?.hasMore && (
                <button type="button" onClick={handleConfSyncMore} disabled={syncing}
                  className="px-2.5 py-1 text-[10px] font-medium border border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-md transition-colors">
                  Sync More
                </button>
              )}
            </div>
          )}
        </div>
        {hasConf && (
          <div className="px-3 py-2 space-y-1 text-[10px] text-hp-muted dark:text-hp-muted-dark">
            <div className="flex items-center gap-4">
              <span>{confData?.pages?.length || 0} pages synced</span>
              {confData?.totalAvailable > 0 && (
                <span>{confData.totalAvailable} total available</span>
              )}
              <span>{confChunks.toLocaleString()} chunks in RAG</span>
            </div>
            {confData?.lastSync && (
              <div>Last sync: {new Date(confData.lastSync).toLocaleString()}</div>
            )}
            {syncMsg && (
              <div className={`mt-1 text-[10px] font-medium ${syncMsg.includes('fail') || syncMsg.includes('error') ? 'text-red-500' : 'text-green-600 dark:text-green-400'}`}>
                {syncMsg}
              </div>
            )}
            {confSources.length > 0 && (
              <div className="mt-1.5 space-y-0.5">
                {confSources.map(s => (
                  <div key={s.id} className="flex items-center gap-2">
                    <span className="text-[10px] truncate flex-1">{s.name}</span>
                    <span className="text-[9px] px-1 py-0.5 rounded bg-blue-100 dark:bg-blue-900/30 text-blue-500 shrink-0">{(s.chunkCount || 0).toLocaleString()} chunks</span>
                    <ToggleSwitch active={s.active !== false} onToggle={() => onToggleSource(s.id, !(s.active !== false))} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {!hasConf && (
          <div className="px-3 py-3 text-[10px] text-hp-muted dark:text-hp-muted-dark">
            Enable the Confluence extension and connect your account to sync pages into RAG.
          </div>
        )}
      </div>

      {/* Shared Shards */}
      <div className="rounded-lg border border-cyan-200 dark:border-cyan-800/40 overflow-hidden">
        <div className="flex items-center gap-3 px-3 py-2.5 bg-cyan-50 dark:bg-cyan-900/20">
          <span className="text-base">{TAXONOMY_ROOT_ICONS.ue}</span>
          <div className="flex-1 min-w-0">
            <span className="text-xs font-semibold text-hp-text dark:text-hp-text-dark">Shared Shards</span>
            {hasShards && shardInfo.length > 0 ? (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">
                {shardInfo.length} loaded
              </span>
            ) : (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-800 text-gray-500">
                {hasShards ? 'none loaded' : 'not available'}
              </span>
            )}
          </div>
          {hasShards && (
            <button type="button" onClick={reloadShards} disabled={reloadingShard}
              className="px-2.5 py-1 text-[10px] font-medium bg-cyan-600 hover:bg-cyan-700 disabled:opacity-40 text-white rounded-md transition-colors">
              {reloadingShard ? 'Reloading...' : 'Reload All'}
            </button>
          )}
        </div>
        {shardInfo.length > 0 ? (
          <div className="px-3 py-2 space-y-1.5 max-h-48 overflow-y-auto">
            {shardGroups.map(([rootKey, groupSources]) => {
              const rootLabel = TAXONOMY_ROOT_LABELS[rootKey] || rootKey;
              const rootIcon = TAXONOMY_ROOT_ICONS[rootKey] || '\u{1F4C4}';
              return (
                <div key={rootKey}>
                  <div className="flex items-center gap-1.5 mb-0.5">
                    <span className="text-xs">{rootIcon}</span>
                    <span className="text-[10px] font-semibold text-hp-text dark:text-hp-text-dark uppercase tracking-wider">{rootLabel}</span>
                  </div>
                  {groupSources.map(s => (
                    <div key={s.id} className="flex items-center gap-2 pl-5 py-0.5">
                      <span className="text-[10px] text-hp-text dark:text-hp-text-dark truncate flex-1 min-w-0 font-mono">{s.id}</span>
                      <span className="text-[9px] px-1 py-0.5 rounded bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400 shrink-0">
                        {(s.chunkCount || 0).toLocaleString()} chunks
                      </span>
                      <ToggleSwitch active={s.active !== false} onToggle={() => onToggleSource(s.id, !(s.active !== false))} />
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        ) : hasShards ? (
          <div className="px-3 py-3 text-[10px] text-hp-muted dark:text-hp-muted-dark">
            No shared shards found. Configure a shared RAG path in the RAG Engine settings, then click Reload All.
          </div>
        ) : (
          <div className="px-3 py-3 text-[10px] text-hp-muted dark:text-hp-muted-dark">
            Enable the RAG extension to load shared shard data.
          </div>
        )}
      </div>

      {/* UE Content Resharding */}
      <div className="rounded-lg border border-cyan-200 dark:border-cyan-800/40 overflow-hidden">
        <div className="flex items-center gap-3 px-3 py-2.5 bg-cyan-50 dark:bg-cyan-900/20">
          <span className="text-base">{'\u2699\uFE0F'}</span>
          <div className="flex-1 min-w-0">
            <span className="text-xs font-semibold text-hp-text dark:text-hp-text-dark">Unreal Engine Content</span>
            {reshardResult?.ok ? (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">resharded</span>
            ) : (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-800 text-gray-500">
                {hasReshard ? 'ready' : 'not available'}
              </span>
            )}
          </div>
          {hasReshard && (
            <button type="button" onClick={handleUeReshard} disabled={resharding}
              className="px-2.5 py-1 text-[10px] font-medium bg-cyan-600 hover:bg-cyan-700 disabled:opacity-40 text-white rounded-md transition-colors">
              {resharding ? 'Resharding\u2026' : 'Reshard Now'}
            </button>
          )}
        </div>
        <div className="px-3 py-2 space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-hp-muted dark:text-hp-muted-dark whitespace-nowrap shrink-0">Content root:</span>
            <input value={ueContentRoot} onChange={function (e) { setUeContentRoot(e.target.value); }}
              disabled={resharding}
              className="flex-1 px-2 py-1 text-[10px] font-mono bg-white dark:bg-gray-950 border border-hp-border dark:border-hp-border-dark rounded text-hp-text dark:text-hp-text-dark focus:outline-none focus:border-cyan-500"
              placeholder="D:\sun-dev\Sundance\Content" />
          </div>
          <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
            Scans .uasset files across Story, Missions, Gameplay, Animation, Character, and Cinematics folders. Run weekly to stay current.
          </p>

          {/* Progress */}
          {resharding && reshardProgress && (
            <div className="flex items-center gap-2 py-1">
              <span className="w-3 h-3 border-2 border-cyan-300 border-t-cyan-600 rounded-full animate-spin shrink-0" />
              <span className="text-[10px] font-medium text-cyan-700 dark:text-cyan-300 truncate">{reshardProgress.message}</span>
              {reshardProgress.shardIndex != null && reshardProgress.shardCount && (
                <span className="text-[9px] text-cyan-500 dark:text-cyan-400 shrink-0">
                  ({reshardProgress.shardIndex + 1}/{reshardProgress.shardCount})
                </span>
              )}
            </div>
          )}

          {/* Result */}
          {reshardResult && (
            <div className={`rounded-lg p-2 text-[10px] ${reshardResult.ok ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300' : 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-300'}`}>
              <div className="font-medium">{reshardResult.ok ? '\u2713 ' : '\u2717 '}{reshardResult.message}</div>
              {reshardResult.shards && (
                <div className="mt-1 space-y-0.5">
                  {reshardResult.shards.map(function (s) {
                    return (
                      <div key={s.id} className="flex items-center gap-2">
                        <span className="font-mono truncate flex-1">{s.id}</span>
                        <span className="shrink-0">{s.chunks.toLocaleString()} chunks</span>
                        {s.capped > 0 && <span className="text-amber-500 shrink-0">({s.capped.toLocaleString()} capped)</span>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Potter DB (Harry Potter Lore) */}
      <div className="rounded-lg border border-purple-200 dark:border-purple-800/40 overflow-hidden">
        <div className="flex items-center gap-3 px-3 py-2.5 bg-purple-50 dark:bg-purple-900/20">
          <span className="text-base">{'\u2728'}</span>
          <div className="flex-1 min-w-0">
            <span className="text-xs font-semibold text-hp-text dark:text-hp-text-dark">Potter DB</span>
            {potterStatus?.synced ? (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400">
                {(potterStatus.chunkCount || 0).toLocaleString()} chunks
              </span>
            ) : (
              <span className="ml-2 text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-800 text-gray-500">not synced</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={handlePotterSync} disabled={potterSyncing}
              className="px-2.5 py-1 text-[10px] font-medium bg-purple-600 hover:bg-purple-700 disabled:opacity-40 text-white rounded-md transition-colors">
              {potterSyncing ? 'Syncing\u2026' : potterStatus?.synced ? 'Re-sync' : 'Sync Now'}
            </button>
            {potterStatus?.synced && (
              <button type="button" onClick={handlePotterClear}
                className="px-2 py-1 text-[10px] font-medium border border-purple-300 dark:border-purple-700 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30 rounded-md transition-colors">
                Clear
              </button>
            )}
          </div>
        </div>
        <div className="px-3 py-2 space-y-1.5">
          <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
            Pulls characters, spells, potions, books (with chapters), and movies from the{' '}
            <span className="font-medium">Potter DB REST API</span> into RAG. One sync is all you need {'\u2014'} data persists across restarts.
          </p>
          {potterStatus?.lastSync && (
            <div className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
              Last sync: {new Date(potterStatus.lastSync).toLocaleString()}
            </div>
          )}
          {potterSyncing && potterProgress && (
            <div className="flex items-center gap-2 py-1">
              <span className="w-3 h-3 border-2 border-purple-300 border-t-purple-600 rounded-full animate-spin shrink-0" />
              <span className="text-[10px] font-medium text-purple-700 dark:text-purple-300 capitalize">{potterProgress.phase || 'Syncing'}</span>
              {potterProgress.count > 0 && (
                <span className="text-[9px] text-purple-500 dark:text-purple-400">({potterProgress.count} items)</span>
              )}
              {potterProgress.total > 0 && (
                <span className="text-[9px] text-purple-400">
                  {'\u2014'} {potterProgress.idx + 1}/{potterProgress.total} categories
                </span>
              )}
            </div>
          )}
          {potterResult && (
            <div className={`rounded-lg p-2 text-[10px] ${potterResult.ok ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-300' : 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-300'}`}>
              <span className="font-medium">{potterResult.ok ? '\u2713 ' : '\u2717 '}{potterResult.message}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab: Custom Sources
// ---------------------------------------------------------------------------
function CustomSourcesTab({ sources, api, loadSources, bridgeError, setBridgeError }) {
  const [urlInput, setUrlInput] = useState('');
  const [showUrl, setShowUrl] = useState(false);
  const [crawlSite, setCrawlSite] = useState(true);
  const [maxPages, setMaxPages] = useState(2000);
  const [indexing, setIndexing] = useState(false);
  const [crawling, setCrawling] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState(null);
  const [consolidating, setConsolidating] = useState(false);
  const uid = useId();
  const filesInputId = `ks-files-${uid.replace(/:/g, '')}`;
  const folderInputId = `ks-folder-${uid.replace(/:/g, '')}`;

  var fragmentedWikiSources = sources.filter(function (s) {
    var id = s.sourceId || s.id || '';
    return /^(wiki_|crawl_)/.test(id) && (s.chunkCount || 0) <= 5 && (s.registry === 'personal' || !s.registry);
  });

  async function consolidateWikiSources() {
    if (fragmentedWikiSources.length < 2) return;
    setConsolidating(true);
    setBridgeError(null);
    console.log('[KS:Consolidate] Merging', fragmentedWikiSources.length, 'fragmented wiki sources');
    try {
      var groups = {};
      for (var i = 0; i < fragmentedWikiSources.length; i++) {
        var s = fragmentedWikiSources[i];
        var id = s.sourceId || s.id || '';
        var kind = s.sourceKind || s.type || 'web_crawl';
        var label = s.sourceLabel || s.name || '';
        var groupKey = kind === 'potterdb' ? 'potterdb' : 'wiki_crawl';
        if (!groups[groupKey]) groups[groupKey] = { sources: [], label: groupKey === 'potterdb' ? 'Potter DB' : 'Wiki Crawl' };
        groups[groupKey].sources.push(s);
      }

      var addFn = api?.ragAddSource;
      var removeFn = api?.ragRemoveSource;
      var fetchFn = api?.ragFetchPinnedChunks;
      if (!addFn || !removeFn || !fetchFn) {
        setBridgeError('RAG service not available for consolidation.');
        return;
      }

      var totalMerged = 0;
      var groupKeys = Object.keys(groups);
      for (var gi = 0; gi < groupKeys.length; gi++) {
        var gk = groupKeys[gi];
        var group = groups[gk];
        var mergedSourceId = 'consolidated_' + gk + '_' + Date.now().toString(36);
        mergedSourceId = mergedSourceId.slice(0, 100);
        var mergedChunks = [];
        var chunkIdx = 0;

        for (var si = 0; si < group.sources.length; si++) {
          var src = group.sources[si];
          var srcId = src.sourceId || src.id;
          var res = fetchFn({ sourceId: srcId, topN: 500 });
          var chunks = (res && res.chunks) || [];
          for (var ci = 0; ci < chunks.length; ci++) {
            var c = chunks[ci];
            mergedChunks.push({
              id: mergedSourceId + ':' + chunkIdx,
              sourceId: mergedSourceId,
              sourceKind: c.sourceKind || 'web_crawl',
              sourceLabel: group.label,
              taxonomy: c.taxonomy || { root: 'website', group: 'wiki', path: ['website', 'wiki'], labelPath: ['Website', 'Wiki'] },
              title: c.title,
              text: c.text,
              url: c.url || null,
            });
            chunkIdx++;
          }
        }

        if (mergedChunks.length > 0) {
          await addFn({ registry: 'personal', sourceId: mergedSourceId, chunks: mergedChunks });
          console.log('[KS:Consolidate] Created', mergedSourceId, 'with', mergedChunks.length, 'chunks');
        }

        for (var ri = 0; ri < group.sources.length; ri++) {
          var oldId = group.sources[ri].sourceId || group.sources[ri].id;
          removeFn({ registry: 'personal', sourceId: oldId });
        }
        totalMerged += group.sources.length;
      }

      setBridgeError(totalMerged + ' sources consolidated into ' + groupKeys.length + ' group(s)');
      console.log('[KS:Consolidate] Done:', totalMerged, 'sources merged');
      loadSources();
    } catch (e) {
      console.error('[KS:Consolidate] Error:', e);
      setBridgeError('Consolidation failed: ' + (e?.message || 'Unknown error'));
    } finally {
      setConsolidating(false);
    }
  }

  useEffect(() => {
    const cleanup = api?.onRagProgress?.((data) => {
      if (data.stage === 'done' || data.stage === 'error') setProgress(null);
      else setProgress(data);
    });
    return () => cleanup?.();
  }, [api]);

  const customSources = sources.filter(s => s.registry === 'personal' || s.taxonomy?.root === 'kb' || s.taxonomy?.root === 'custom');
  const customChunks = customSources.reduce((sum, s) => sum + (s.chunkCount || 0), 0);

  const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB per file
  const YIELD_EVERY = 8; // yield to event loop every N files

  function _looksLikeBinary(text) {
    var sample = text.slice(0, 512);
    var nul = 0;
    for (var i = 0; i < sample.length; i++) { if (sample.charCodeAt(i) === 0) nul++; }
    return nul > 4;
  }

  async function ingestFileList(fileList) {
    const add = api?.ragAddSource;
    if (typeof add !== 'function') {
      setBridgeError('RAG service is not loaded \u2014 enable the RAG extension or reload the app.');
      return;
    }
    const files = Array.from(fileList || []).filter(Boolean);
    if (files.length === 0) return;
    setImporting(true);
    setBridgeError(null);
    setProgress({ stage: 'scanning', name: `Scanning ${files.length} files\u2026` });
    console.log('[KS:Folder] Starting ingestion of', files.length, 'files');
    const skipped = [];
    let sourcesAdded = 0;
    let filesProcessed = 0;
    try {
      for (const file of files) {
        filesProcessed++;
        if (filesProcessed % YIELD_EVERY === 0) {
          setProgress({ stage: 'parsing', name: `${filesProcessed}/${files.length} \u2014 ${file.name}` });
          await new Promise(function (r) { setTimeout(r, 0); });
        }
        if (file.size > MAX_FILE_SIZE) {
          skipped.push(`${file.name} (>${Math.round(MAX_FILE_SIZE / 1024 / 1024)}MB)`);
          continue;
        }
        const ext = fileExt(file.name);
        const isPdf = ext === '.pdf';
        const looksText = TEXT_EXTENSIONS.has(ext) || (file.type && file.type.startsWith('text/'));
        if (!isPdf && !looksText) {
          skipped.push(`${file.name} (unsupported format)`);
          continue;
        }
        let text;
        try {
          if (isPdf) {
            text = await extractPdfText(file);
            if (!text) { skipped.push(`${file.name} (PDF extraction failed)`); continue; }
          } else {
            text = await file.text();
          }
        } catch (e) {
          console.warn('[KS:Folder] Read error:', file.name, e);
          skipped.push(`${file.name} (read failed)`);
          continue;
        }
        if (!text || text.trim().length < 3) { skipped.push(`${file.name} (empty)`); continue; }
        if (_looksLikeBinary(text)) { skipped.push(`${file.name} (binary)`); continue; }
        const label = file.webkitRelativePath || file.name;
        const base = `custom_${slugify(label)}_${Date.now().toString(36)}`;
        const sourceId = base.slice(0, 120);
        const parts = splitIntoChunks(text, 6000);
        const chunks = parts.map((part, i) => ({
          id: `${sourceId}:${i}`, sourceId, sourceKind: 'custom', sourceLabel: label,
          taxonomy: { root: 'kb', group: 'uploads', leaf: null, path: ['kb', 'uploads'], labelPath: ['Knowledge Base', 'File Uploads'] },
          title: parts.length > 1 ? `${file.name} (${i + 1}/${parts.length})` : file.name,
          text: part,
        }));
        try {
          const res = await add({ registry: 'personal', sourceId, chunks });
          if (res?.ok) sourcesAdded += 1;
          else skipped.push(`${file.name} (add failed)`);
        } catch (addErr) {
          console.warn('[KS:Folder] ragAddSource error:', file.name, addErr);
          if (addErr?.name === 'QuotaExceededError' || /quota/i.test(addErr?.message || '')) {
            skipped.push(`${file.name} (storage full \u2014 stop)`);
            setBridgeError(`Storage quota exceeded after ${sourcesAdded} files. Use shared shards for large datasets.`);
            break;
          }
          skipped.push(`${file.name} (add error)`);
        }
      }
      console.log('[KS:Folder] Done:', sourcesAdded, 'added,', skipped.length, 'skipped out of', files.length);
      if (skipped.length) {
        const msg = skipped.length <= 4 ? skipped.join(' \u00B7 ') : `${skipped.slice(0, 3).join(' \u00B7 ')} \u00B7 +${skipped.length - 3} more`;
        setBridgeError(`${sourcesAdded} added. Some files skipped: ${msg}`);
      }
      if (sourcesAdded > 0 && skipped.length === 0) setBridgeError(null);
    } catch (topErr) {
      console.error('[KS:Folder] Fatal error during ingestion:', topErr);
      setBridgeError(`Ingestion failed after ${sourcesAdded} files: ${topErr?.message || 'Unknown error'}`);
    } finally {
      setImporting(false);
      setProgress(null);
      await loadSources();
    }
  }

  function onFilesPicked(e) { const list = e.target.files; e.target.value = ''; if (list?.length) ingestFileList(list); }
  function onFolderPicked(e) { const list = e.target.files; e.target.value = ''; if (list?.length) ingestFileList(list); }

  async function addUrl() {
    if (!urlInput.trim()) return;
    var url = urlInput.trim();
    var add = api?.ragAddSource;
    if (typeof add !== 'function') {
      setBridgeError('RAG service is not loaded \u2014 enable the RAG extension or reload the app.');
      return;
    }
    setCrawling(true);
    setBridgeError(null);
    var httpFn = api?.httpRequestJson || api?.tauriHttpJson || null;

    if (crawlSite) {
      console.log('[KS:Crawl] Starting site crawl:', url, 'maxPages:', maxPages);
      var _tauriInvoke = api?.tauriInvoke || (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) || null;
      var _ragPath = api?.ragGetConfig?.()?.sharedPath || '';
      console.log('[KS:Crawl] invoke available:', !!_tauriInvoke, '| ragPath:', _ragPath);
      try {
        var crawlRes = await _crawlSite(url, maxPages, add, httpFn, function (p) {
          setProgress(p);
        }, _tauriInvoke, _ragPath);
        if (crawlRes?.ok) {
          var msg = crawlRes.indexed + ' pages indexed (saved to RAG shard on disk)';
          if (crawlRes.errors?.length) msg += ' (' + crawlRes.errors.length + ' errors)';
          setBridgeError(msg);
          setUrlInput(''); setShowUrl(false);
          if (typeof api?.ragLoadShared === 'function') {
            try { await api.ragLoadShared(); } catch (_) {}
          }
          loadSources();
        } else {
          setBridgeError('Crawl returned no results.');
        }
      } catch (e) {
        console.error('[KS:Crawl] Error:', e);
        setBridgeError('Crawl failed: ' + (e?.message || 'Unknown error'));
      } finally {
        setCrawling(false);
        setProgress(null);
      }
      return;
    }

    console.log('[KS:URL] Fetching:', url);
    try {
      var resp;
      if (httpFn) {
        resp = await httpFn({ url: url, method: 'GET', headers: { Accept: 'text/html,application/xhtml+xml,*/*' } });
      } else {
        var fetchResp = await fetch(url);
        resp = { status: fetchResp.status, raw: await fetchResp.text() };
      }
      if (!resp || (resp.status && resp.status >= 400)) {
        setBridgeError('Failed to fetch URL (HTTP ' + (resp?.status || '?') + ')');
        return;
      }
      var html = resp.raw || resp.data || '';
      if (typeof html !== 'string' || html.length < 10) {
        setBridgeError('Page returned empty content.');
        return;
      }
      var titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      var pageTitle = titleMatch ? titleMatch[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#\d+;/g, '').trim() : url;
      var text = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<nav[\s\S]*?<\/nav>/gi, '')
        .replace(/<header[\s\S]*?<\/header>/gi, '')
        .replace(/<footer[\s\S]*?<\/footer>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#\d+;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length < 30) {
        setBridgeError('Could not extract meaningful text from the page.');
        return;
      }
      var sourceId = 'url_' + slugify(pageTitle || url) + '_' + Date.now().toString(36);
      sourceId = sourceId.slice(0, 120);
      var parts = splitIntoChunks(text, 6000);
      var chunks = parts.map(function (part, i) {
        return {
          id: sourceId + ':' + i, sourceId: sourceId, sourceKind: 'web_crawl', sourceLabel: pageTitle,
          taxonomy: { root: 'website', group: 'docs', leaf: null, path: ['website', 'docs'], labelPath: ['Website', 'Documentation'] },
          title: parts.length > 1 ? pageTitle + ' (part ' + (i + 1) + '/' + parts.length + ')' : pageTitle,
          text: part, url: url,
        };
      });
      var res = await add({ registry: 'personal', sourceId: sourceId, chunks: chunks });
      if (res?.ok) {
        console.log('[KS:URL] Indexed:', pageTitle, '(' + chunks.length + ' chunks)');
        setUrlInput(''); setShowUrl(false); loadSources();
      } else {
        setBridgeError('Failed to index URL content.');
      }
    } catch (e) {
      console.error('[KS:URL] Error:', e);
      setBridgeError('URL fetch failed: ' + (e?.message || 'Unknown error'));
    } finally {
      setCrawling(false);
    }
  }

  async function toggleSource(id, active) {
    await api?.ragToggleSource?.({ id, active });
    loadSources();
  }

  async function buildIndex() {
    setIndexing(true);
    setBridgeError(null);
    try {
      const res = await api?.ragIndexCustom?.();
      if (res && res.ok === false && res.error) setBridgeError(res.error);
    } catch (e) {
      setBridgeError(e?.message || 'Index failed');
    } finally {
      setIndexing(false);
      loadSources();
    }
  }

  return (
    <div className="space-y-3">
      {/* Header stats + build */}
      <div className="flex items-center justify-between">
        <span className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
          {customSources.length} custom sources &middot; {customChunks.toLocaleString()} chunks
        </span>
        {customSources.length > 0 && (
          <button onClick={buildIndex} disabled={indexing}
            className="px-2.5 py-1 text-[10px] font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-md transition-colors flex items-center gap-1.5">
            {indexing ? <><span className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" /> Indexing...</> : 'Build Knowledge'}
          </button>
        )}
      </div>

      {/* Consolidation banner */}
      {fragmentedWikiSources.length >= 5 && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-800/40 bg-amber-50 dark:bg-amber-900/20 p-2.5 flex items-center gap-3">
          <span className="text-base shrink-0">{'\u26A0\uFE0F'}</span>
          <div className="flex-1 min-w-0">
            <span className="text-[11px] font-medium text-amber-800 dark:text-amber-200">
              {fragmentedWikiSources.length} wiki pages stored as separate sources
            </span>
            <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">
              These should be grouped under one entry. Click to merge them.
            </p>
          </div>
          <button type="button" onClick={consolidateWikiSources} disabled={consolidating}
            className="px-2.5 py-1 text-[10px] font-medium bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white rounded-md transition-colors whitespace-nowrap">
            {consolidating ? 'Merging\u2026' : 'Consolidate Now'}
          </button>
        </div>
      )}

      {/* Progress */}
      {(indexing || progress) && (
        <div className="rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800/40 p-3 space-y-2">
          <div className="flex items-center gap-2">
            <span className="w-3 h-3 border-2 border-blue-300 border-t-blue-600 rounded-full animate-spin shrink-0" />
            <span className="text-xs font-medium text-blue-700 dark:text-blue-300 truncate">
              {progress ? (
                <>
                  {progress.stage === 'parsing' && (progress.name || 'Parsing files...')}
                  {progress.stage === 'scanning' && (progress.name || 'Scanning files...')}
                  {progress.stage === 'scan-done' && (progress.name || 'Scan complete')}
                  {progress.stage === 'chunking' && `Chunking ${progress.sourceType || 'source'}... (${(progress.chunked || 0).toLocaleString()} chunks)`}
                  {progress.stage === 'chunking-done' && `Chunked: ${(progress.newChunks || 0).toLocaleString()} new, ${(progress.reused || 0).toLocaleString()} cached`}
                  {progress.stage === 'embedding' && (progress.name || `Embedding ${progress.sourceType || 'source'}...`)}
                  {progress.stage === 'starting' && 'Starting indexer...'}
                  {progress.phase === 'crawling' && `Crawling (${progress.indexed || 0}/${progress.max || '?'} indexed, ${progress.queued || 0} queued): ${progress.url || ''}`}
                  {!['parsing', 'scanning', 'scan-done', 'chunking', 'chunking-done', 'embedding', 'starting'].includes(progress.stage) && !progress.phase && (progress.stage || 'Working...')}
                </>
              ) : 'Indexing...'}
            </span>
          </div>
          {progress?.shardName && (
            <div className="flex items-center gap-1.5 ml-5">
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400" />
              <span className="text-[10px] text-indigo-500 dark:text-indigo-400 font-mono truncate">shard: {progress.shardName}</span>
            </div>
          )}
          {progress?.stage === 'embedding' && progress.total > 0 && (
            <div className="space-y-1">
              <div className="w-full h-1.5 bg-blue-200 dark:bg-blue-900/50 rounded-full overflow-hidden">
                <div className="h-full bg-blue-600 dark:bg-blue-400 rounded-full transition-all duration-300"
                  style={{ width: `${Math.min(100, Math.round(((progress.embedded || 0) + (progress.reused || 0)) / progress.total * 100))}%` }} />
              </div>
              <p className="text-[10px] text-blue-500 dark:text-blue-400 text-right">
                {((progress.embedded || 0) + (progress.reused || 0)).toLocaleString()} / {progress.total.toLocaleString()} chunks
                {progress.reused > 0 && ` (${progress.reused.toLocaleString()} cached)`}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Custom source list */}
      {customSources.length > 0 && (
        <div className="space-y-0.5 max-h-48 overflow-y-auto">
          {customSources.map(s => {
            const isActive = s.active !== false;
            return (
              <div key={s.id} className={`flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800/50 group transition-colors ${!isActive ? 'opacity-50' : ''}`}>
                <span className="text-xs w-5 text-center shrink-0">{FILE_ICONS[s.fileType] || FILE_ICONS[s.type] || '\u{1F4C4}'}</span>
                <span className="text-xs text-hp-text dark:text-hp-text-dark truncate flex-1 min-w-0 font-medium" title={s.name}>{s.name}</span>
                {s.indexed ? (
                  <span className={`text-[9px] px-1.5 py-0.5 rounded-full shrink-0 ${isActive ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400' : 'bg-gray-100 dark:bg-gray-800 text-gray-400'}`}>
                    {(s.chunkCount || 0).toLocaleString()} chunks
                  </span>
                ) : (
                  <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-800 text-gray-400 shrink-0">not indexed</span>
                )}
                <ToggleSwitch active={isActive} onToggle={() => toggleSource(s.id, !isActive)} />
              </div>
            );
          })}
        </div>
      )}

      {/* Add controls */}
      <div className="flex gap-2 relative z-20">
        <input id={filesInputId} type="file" multiple disabled={importing} style={SR_ONLY}
          accept=".pdf,.txt,.md,.markdown,.csv,.json,.js,.jsx,.ts,.tsx,.mjs,.cjs,.html,.htm,.xml,.css,.yaml,.yml,.ini,.log,.sql,.py,.rs,.go,.c,.h,.cpp,.hpp,.cs,.lua,.uproject,.uplugin,.usf,.hlsl"
          onChange={onFilesPicked} />
        <label htmlFor={filesInputId}
          className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-dashed border-hp-border dark:border-hp-border-dark text-hp-muted dark:text-hp-muted-dark hover:border-blue-400 hover:text-blue-500 dark:hover:text-blue-400 transition-colors select-none ${importing ? 'opacity-50 pointer-events-none cursor-not-allowed' : 'cursor-pointer'}`}>
          {importing ? <span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
            : <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>}
          {importing ? 'Importing\u2026' : 'Files'}
        </label>
        <input id={folderInputId} type="file" multiple disabled={importing} style={SR_ONLY} {...{ webkitdirectory: '' }} onChange={onFolderPicked} />
        <label htmlFor={folderInputId}
          className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-dashed border-hp-border dark:border-hp-border-dark text-hp-muted dark:text-hp-muted-dark hover:border-blue-400 hover:text-blue-500 dark:hover:text-blue-400 transition-colors select-none ${importing ? 'opacity-50 pointer-events-none cursor-not-allowed' : 'cursor-pointer'}`}>
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" /></svg>
          Folder
        </label>
        <button type="button" onClick={() => setShowUrl(!showUrl)}
          className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-dashed border-hp-border dark:border-hp-border-dark text-hp-muted dark:text-hp-muted-dark hover:border-blue-400 hover:text-blue-500 dark:hover:text-blue-400 transition-colors">
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m9.86-2.04a4.5 4.5 0 00-1.242-7.244l4.5-4.5a4.5 4.5 0 016.364 6.364l-1.757 1.757" /></svg>
          URL / Wiki
        </button>
      </div>

      {showUrl && (
        <div className="space-y-2 p-3 rounded-lg bg-gray-50 dark:bg-gray-900/50 border border-hp-border dark:border-hp-border-dark">
          <div className="flex gap-2">
            <input value={urlInput} onChange={(e) => setUrlInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !crawling && addUrl()}
              placeholder="https://hogwarts-legacy.fandom.com/wiki/..."
              className="flex-1 px-3 py-1.5 text-xs bg-white dark:bg-gray-950 border border-hp-border dark:border-hp-border-dark rounded-lg text-hp-text dark:text-hp-text-dark placeholder-gray-400 focus:outline-none focus:border-blue-500"
              disabled={crawling} />
            <button type="button" onClick={addUrl} disabled={crawling || !urlInput.trim()}
              className="px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-lg transition-colors">
              {crawling ? 'Crawling...' : 'Add'}
            </button>
          </div>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 cursor-pointer">
              <button type="button" onClick={() => setCrawlSite(!crawlSite)} className={`w-8 h-4 rounded-full transition-colors relative ${crawlSite ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'}`}>
                <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${crawlSite ? 'left-[17px]' : 'left-0.5'}`} />
              </button>
              <span className="text-[11px] text-hp-muted dark:text-hp-muted-dark">Crawl entire site</span>
            </label>
            {crawlSite && (
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-hp-muted dark:text-hp-muted-dark">Max pages:</span>
                <input type="number" min={1} max={5000} value={maxPages}
                  onChange={(e) => setMaxPages(Math.max(1, Math.min(5000, parseInt(e.target.value, 10) || 2000)))}
                  className="w-16 px-2 py-0.5 text-[10px] bg-white dark:bg-gray-950 border border-hp-border dark:border-hp-border-dark rounded text-hp-text dark:text-hp-text-dark text-center focus:outline-none focus:border-blue-500" />
              </div>
            )}
          </div>
          <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark">
            {crawlSite ? 'Fandom, Wikia, and MediaWiki sites are auto-detected and scraped via the MediaWiki API (bypasses anti-bot). Other sites use link-following up to 3 levels deep.' : 'Only this single page will be scraped.'}
          </p>
        </div>
      )}

      {customSources.length === 0 && !showUrl && (
        <p className="text-[11px] text-hp-muted dark:text-hp-muted-dark text-center py-2">
          Add files, URLs, or wiki sites to expand the AI&apos;s knowledge.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared toggle switch
// ---------------------------------------------------------------------------
function ToggleSwitch({ active, onToggle }) {
  return (
    <button type="button" onClick={onToggle}
      className={`relative w-7 h-4 rounded-full transition-colors shrink-0 ${active ? 'bg-green-500' : 'bg-gray-300 dark:bg-gray-600'}`}
      title={active ? 'Active \u2014 click to deactivate' : 'Inactive \u2014 click to activate'}>
      <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-transform ${active ? 'left-[13px]' : 'left-0.5'}`} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main Hub
// ---------------------------------------------------------------------------
const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'connectors', label: 'Connectors' },
  { id: 'custom', label: 'Custom Sources' },
];

export default function KnowledgeSourcesPanel() {
  const [activeTab, setActiveTab] = useState('overview');
  const [sources, setSources] = useState([]);
  const [confData, setConfData] = useState(null);
  const [shardInfo, setShardInfo] = useState([]);
  const [bridgeError, setBridgeError] = useState(null);
  const [thoroughSearch, setThoroughSearch] = useState(false);
  const [contextModal, setContextModal] = useState(null);
  const [contextCopied, setContextCopied] = useState(false);
  const [reloadingShard, setReloadingShard] = useState(false);
  const mountedRef = useRef(true);

  const api = typeof window !== 'undefined' ? (window.appAPI || window.electronAPI) : null;

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const loadSources = useCallback(async () => {
    console.log('[KS:Hub] Loading sources...');
    setBridgeError(null);
    try {
      const list = await api?.ragCustomSources?.();
      const raw = Array.isArray(list) ? list : [];
      if (mountedRef.current) setSources(raw.map(normalizeSource));
      console.log('[KS:Hub] Sources loaded:', raw.length);
    } catch (e) {
      if (mountedRef.current) { setSources([]); setBridgeError(e?.message || 'Failed to list RAG sources'); }
    }
  }, [api]);

  const loadConfData = useCallback(async () => {
    if (typeof api?.confluenceGetData !== 'function') return;
    try {
      const data = await api.confluenceGetData();
      if (mountedRef.current && data) setConfData(data);
    } catch (e) { console.warn('[KS:Hub] Confluence data load failed:', e); }
  }, [api]);

  const loadShardInfo = useCallback(async () => {
    if (typeof api?.ragGetShardInfo !== 'function') return;
    try {
      const info = api.ragGetShardInfo();
      if (mountedRef.current && Array.isArray(info)) setShardInfo(info);
      console.log('[KS:Hub] Shard info loaded:', info?.length || 0, 'shards');
    } catch (e) { console.warn('[KS:Hub] Shard info load failed:', e); }
  }, [api]);

  const loadAiExtended = useCallback(async () => {
    try {
      const cfg = await api?.aiGetConfig?.();
      if (mountedRef.current) setThoroughSearch(cfg?.extendedMode === true);
    } catch (_) { if (mountedRef.current) setThoroughSearch(false); }
  }, [api]);

  useEffect(() => { loadSources(); loadConfData(); loadShardInfo(); loadAiExtended(); }, [loadSources, loadConfData, loadShardInfo, loadAiExtended]);

  async function setExtendedMode(next) {
    setThoroughSearch(next);
    try {
      const cfg = await api?.aiGetConfig?.();
      await api?.aiSetConfig?.({ ...cfg, extendedMode: next });
    } catch (e) { setBridgeError(e?.message || 'Could not save AI extended mode'); }
  }

  async function reloadShards() {
    if (!api?.ragLoadShared) return;
    setReloadingShard(true);
    console.log('[KS:Hub] Reloading shared shards...');
    try {
      await api.ragLoadShared();
      await loadShardInfo();
      await loadSources();
    } catch (e) {
      console.warn('[KS:Hub] Shard reload failed:', e);
    } finally {
      if (mountedRef.current) setReloadingShard(false);
    }
  }

  async function onToggleSource(id, active) {
    await api?.ragToggleSource?.({ id, active });
    loadSources();
    loadShardInfo();
  }

  async function generateContext() {
    const res = await api?.ragGenerateContext?.();
    if (res?.ok) { setContextModal(res.context); setContextCopied(false); }
    else if (res?.error) alert(res.error);
  }

  function copyContext() {
    if (contextModal) {
      navigator.clipboard.writeText(contextModal);
      setContextCopied(true);
      setTimeout(() => setContextCopied(false), 2000);
    }
  }

  function saveContextFile() {
    if (!contextModal) return;
    const blob = new Blob([contextModal], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'rag-integration-context.md'; a.click();
    URL.revokeObjectURL(url);
  }

  const activeSources = sources.filter(s => s.active !== false);
  const totalChunks = activeSources.reduce((sum, c) => sum + (c.chunkCount || 0), 0);

  return (
    <div className="mt-3 rounded-xl border border-hp-border dark:border-hp-border-dark bg-hp-card dark:bg-hp-card-dark p-4 space-y-3">
      {bridgeError && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-800/50 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          {bridgeError}
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h4 className="text-sm font-semibold text-hp-text dark:text-hp-text-dark">Knowledge Sources</h4>
          <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark mt-0.5">
            {activeSources.length}/{sources.length} active &middot; {totalChunks.toLocaleString()} chunks
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          <label className="flex items-center gap-2 cursor-pointer" title="Slower, deeper RAG in AI Chat (extended mode)">
            <button type="button" onClick={() => setExtendedMode(!thoroughSearch)}
              className={`w-8 h-4 rounded-full transition-colors relative ${thoroughSearch ? 'bg-indigo-600' : 'bg-gray-300 dark:bg-gray-600'}`}>
              <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${thoroughSearch ? 'left-[17px]' : 'left-0.5'}`} />
            </button>
            <span className="text-[10px] text-hp-muted dark:text-hp-muted-dark whitespace-nowrap">Thorough search</span>
          </label>
          <button onClick={generateContext}
            className="px-2.5 py-1 text-[10px] font-medium border border-amber-400 dark:border-amber-600 text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20 rounded-md transition-colors flex items-center gap-1">
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m9.86-2.04a4.5 4.5 0 00-1.242-7.244l4.5-4.5a4.5 4.5 0 016.364 6.364l-1.757 1.757" /></svg>
            Auto Context
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-0.5 border-b border-hp-border dark:border-hp-border-dark">
        {TABS.map(tab => (
          <button key={tab.id} type="button" onClick={() => setActiveTab(tab.id)}
            className={`px-3 py-1.5 text-[11px] font-medium transition-colors relative ${
              activeTab === tab.id
                ? 'text-blue-600 dark:text-blue-400'
                : 'text-hp-muted dark:text-hp-muted-dark hover:text-hp-text dark:hover:text-hp-text-dark'
            }`}>
            {tab.label}
            {activeTab === tab.id && (
              <span className="absolute bottom-0 left-1 right-1 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-t" />
            )}
          </button>
        ))}
      </div>

      {/* Tab content */}
      {activeTab === 'overview' && (
        <OverviewTab sources={sources} confData={confData} shardInfo={shardInfo} onTabSwitch={setActiveTab} />
      )}
      {activeTab === 'connectors' && (
        <ConnectorsTab sources={sources} api={api} confData={confData} setConfData={setConfData}
          shardInfo={shardInfo} reloadShards={reloadShards} reloadingShard={reloadingShard}
          onToggleSource={onToggleSource} loadSources={loadSources} />
      )}
      {activeTab === 'custom' && (
        <CustomSourcesTab sources={sources} api={api} loadSources={loadSources}
          bridgeError={bridgeError} setBridgeError={setBridgeError} />
      )}

      {/* Context modal */}
      {contextModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm" onClick={() => setContextModal(null)} role="presentation">
          <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-hp-border dark:border-hp-border-dark w-[700px] max-h-[80vh] flex flex-col mx-4" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="flex items-center justify-between px-5 py-4 border-b border-hp-border dark:border-hp-border-dark">
              <div>
                <h3 className="text-sm font-bold text-hp-text dark:text-hp-text-dark">RAG Integration Context</h3>
                <p className="text-[10px] text-hp-muted dark:text-hp-muted-dark mt-0.5">Give this to any external app so it knows how to query your knowledge base</p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={copyContext}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors flex items-center gap-1.5 ${contextCopied ? 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400' : 'bg-blue-600 hover:bg-blue-700 text-white'}`}>
                  {contextCopied ? <><svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" /></svg>Copied!</>
                    : <><svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9.75a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184" /></svg>Copy</>}
                </button>
                <button type="button" onClick={saveContextFile}
                  className="px-3 py-1.5 text-xs font-medium border border-hp-border dark:border-hp-border-dark text-hp-muted dark:text-hp-muted-dark hover:bg-gray-50 dark:hover:bg-gray-800 rounded-lg transition-colors flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>
                  Save .md
                </button>
                <button type="button" onClick={() => setContextModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-hp-muted dark:text-hp-muted-dark hover:bg-gray-100 dark:hover:bg-gray-800" aria-label="Close">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              <pre className="text-[11px] leading-relaxed text-hp-text dark:text-hp-text-dark whitespace-pre-wrap font-mono">{contextModal}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
