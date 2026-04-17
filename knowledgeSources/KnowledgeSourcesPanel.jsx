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

const TAXONOMY_ROOT_LABELS = {
  confluence: 'Confluence', ue: 'Unreal Engine', website: 'Website',
  kb: 'Knowledge Base', slack: 'Slack', jira: 'Jira', custom: 'Other',
};
const TAXONOMY_ROOT_ICONS = {
  confluence: '\u{1F4DA}', ue: '\u2699\uFE0F', website: '\u{1F310}',
  kb: '\u{1F4D6}', slack: '\u{1F4AC}', jira: '\u2713', custom: '\u{1F4C4}',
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
  const hasConf = typeof api?.confluenceGetData === 'function';
  const hasShards = typeof api?.ragGetShardInfo === 'function';

  async function handleConfSync() {
    if (!api?.confluenceSync) return;
    setSyncing(true);
    setSyncMsg(null);
    console.log('[KS:Hub] Triggering Confluence sync...');
    try {
      const res = await api.confluenceSync();
      if (res?.ok) {
        setSyncMsg('Sync complete');
        const fresh = await api.confluenceGetData?.();
        if (fresh) setConfData(fresh);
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
        setSyncMsg(`Added ${res.added || 0} new pages`);
        const fresh = await api.confluenceGetData?.();
        if (fresh) setConfData(fresh);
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
  const uid = useId();
  const filesInputId = `ks-files-${uid.replace(/:/g, '')}`;
  const folderInputId = `ks-folder-${uid.replace(/:/g, '')}`;

  useEffect(() => {
    const cleanup = api?.onRagProgress?.((data) => {
      if (data.stage === 'done' || data.stage === 'error') setProgress(null);
      else setProgress(data);
    });
    return () => cleanup?.();
  }, [api]);

  const customSources = sources.filter(s => s.registry === 'personal' || s.taxonomy?.root === 'kb' || s.taxonomy?.root === 'custom');
  const customChunks = customSources.reduce((sum, s) => sum + (s.chunkCount || 0), 0);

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
    const skipped = [];
    let sourcesAdded = 0;
    try {
      for (const file of files) {
        const ext = fileExt(file.name);
        const isPdf = ext === '.pdf';
        const looksText = TEXT_EXTENSIONS.has(ext) || (file.type && file.type.startsWith('text/'));
        if (!isPdf && !looksText && ext !== '') {
          skipped.push(`${file.name} (unsupported format)`);
          continue;
        }
        let text;
        if (isPdf) {
          text = await extractPdfText(file);
          if (!text) { skipped.push(`${file.name} (PDF extraction failed)`); continue; }
        } else {
          try { text = await file.text(); } catch (e) { skipped.push(`${file.name} (read failed)`); continue; }
        }
        if (!text || text.trim().length < 3) { skipped.push(`${file.name} (empty or binary)`); continue; }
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
        const res = await add({ registry: 'personal', sourceId, chunks });
        if (res?.ok) sourcesAdded += 1;
        else skipped.push(`${file.name} (add failed)`);
      }
      if (skipped.length) {
        const msg = skipped.length <= 4 ? skipped.join(' \u00B7 ') : `${skipped.slice(0, 3).join(' \u00B7 ')} \u00B7 +${skipped.length - 3} more`;
        setBridgeError(`Some files were skipped: ${msg}`);
      }
      if (sourcesAdded > 0 && skipped.length === 0) setBridgeError(null);
    } finally {
      setImporting(false);
      await loadSources();
    }
  }

  function onFilesPicked(e) { const list = e.target.files; e.target.value = ''; if (list?.length) ingestFileList(list); }
  function onFolderPicked(e) { const list = e.target.files; e.target.value = ''; if (list?.length) ingestFileList(list); }

  async function addUrl() {
    if (!urlInput.trim()) return;
    setCrawling(true);
    const res = await api?.ragAddUrl?.({ url: urlInput.trim(), crawl: crawlSite, maxPages, maxDepth: 2 });
    setCrawling(false);
    if (res?.ok) { setUrlInput(''); setShowUrl(false); loadSources(); }
    else if (res?.error) alert(res.error);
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
                  {progress.phase === 'crawling' && `Crawling: ${progress.url || ''}...`}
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
            {crawlSite ? 'Fandom/MediaWiki sites are auto-detected and scraped via API when the desktop indexer supports it.' : 'Only this single page will be scraped.'}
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
