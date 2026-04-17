import React, {
  useState, useEffect, useRef, useCallback, useMemo, memo,
} from 'react';
import { useTheme, W } from '../theme/ThemeProvider';
import {
  scanAnimations, scanVideoFolder, matchVideosToArks, applyUeParentageData, applyArkConnectionsData, stationTypeCategory,
  resolveParentTransitions, extractActorIndex, groupAnimsByActor,
  _isEnterAnim, _isExitAnim, _isTransitionInAnim, _isTransitionOutAnim, _isSceneRigOrVatpak,
  parseBehaviorTags, applyBehaviorTaggedAnims, buildBehaviorMap,
} from './animationScanner.js';
import { UERemoteBridge } from './ueRemoteBridge.js';
import { UEExportManager } from './ueExportManager.js';
import { ThreeViewer, readGlbAsArrayBuffer, readFileAsArrayBuffer } from './ThreeViewer.jsx';

// ---------------------------------------------------------------------------
// Config — with sensible defaults baked in
// ---------------------------------------------------------------------------
var CONFIG_KEY = 'animation-viewer/v1/config';

var CONFIG_DEFAULTS = {
  rcHost: 'localhost',
  rcHttpPort: 30010,
  rcWsPort: 30020,
  // JSON map of propType keyword → UE content path for auto-prop loading.
  // e.g. {"Stairs":"/Game/Art/Props/Stairs/SM_Stairs","Bench":"/Game/Gameplay/Stations/SM_Bench_FS"}
  propTypeMap: '{}',
  autoConnect: false,
  autoFetchParentage: false,
  exportResolution: '1920x1080',
  filenamePattern: '{AnimName}',
  // ARK category filter — only ARKs referencing this category asset will be shown
  // Set this to your project's ARK_Category data asset UE path
  arkCategoryPath: '/Game/Gameplay/Stations/ARK_Files/ARK_Category/ARK_Category_Stations_Generic',
  // UE path for the ARK_Files folder (used in the Python query)
  arkFilesUEPath: '/Game/Gameplay/Stations/ARK_Files',
  // Female default: Poppy Sweeting full character (AC asset — resolves body + clothing SMIC layers)
  skeletonPathFemale: '/Game/RiggedObjects/Characters/Human/AC/Student/AC_PoppySweeting',
  // Male default: generic male student rig (bare skeleton — no AC asset known yet)
  skeletonPathMale: '/Game/RiggedObjects/Characters/Human/BodyTemplates/SK_m_med_nrw_rig',
  // Comma-separated UE content paths scanned when browsing props.
  // Include broad paths so individual chairs/benches/furniture show up alongside station layouts.
  propSearchPaths: '/Game/Art/Props,/Game/Gameplay/Stations',
  // Local folder where GLB exports are cached for the 3D viewer
  glbCachePath: 'C:\\Temp\\LedgerGlbCache',
};

function loadConfig() {
  try {
    var stored = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null') || {};
    // Merge defaults so new fields appear on first load without wiping saved values
    return Object.assign({}, CONFIG_DEFAULTS, stored);
  } catch { return { ...CONFIG_DEFAULTS }; }
}
function saveConfig(cfg) { try { localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg)); } catch {} }

// ---------------------------------------------------------------------------
// Scan cache — persist scan results across sessions so re-scan isn't required
// every time the extension is opened.
// ---------------------------------------------------------------------------
var SCAN_CACHE_KEY = 'animation-viewer/v1/scan-cache';

function loadScanCache() {
  try {
    var raw = localStorage.getItem(SCAN_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}

function saveScanCache(scanResult, videoMap, ueResolvedArks, contentRoot) {
  try {
    var payload = JSON.stringify({
      scanResult,
      videoMap,
      ueResolvedArks,
      contentRoot,
      savedAt: new Date().toISOString(),
    });
    // Guard against very large payloads (>4 MB) exceeding localStorage limits.
    // Average scan with 400 ARKs × 10 anims is ~300-600 KB; 4 MB is a safe ceiling.
    if (payload.length > 4 * 1024 * 1024) {
      console.warn('[AnimViewer] Scan cache too large (' + Math.round(payload.length / 1024) + ' KB), skipping persist.');
      return false;
    }
    localStorage.setItem(SCAN_CACHE_KEY, payload);
    return true;
  } catch { return false; }
}

function clearScanCache() {
  try { localStorage.removeItem(SCAN_CACHE_KEY); } catch {}
}

// ---------------------------------------------------------------------------
// Model cache — persist exported GLB paths so re-export from UE isn't needed
// every session. Maps UE asset path → local GLB file path + metadata.
// Stored on disk (not localStorage) to avoid the 5MB quota.
// ---------------------------------------------------------------------------
var MODEL_CACHE_KEY = 'animation-viewer/v1/model-cache';

function loadModelCache() {
  try {
    var raw = localStorage.getItem(MODEL_CACHE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function saveModelCache(cache) {
  try {
    var payload = JSON.stringify(cache);
    if (payload.length > 512 * 1024) {
      var keys = Object.keys(cache);
      var sorted = keys.sort(function(a, b) { return (cache[a].usedAt || 0) - (cache[b].usedAt || 0); });
      while (sorted.length > 50) { delete cache[sorted.shift()]; }
      payload = JSON.stringify(cache);
    }
    localStorage.setItem(MODEL_CACHE_KEY, payload);
  } catch {}
}

function modelCacheGet(uePath) {
  var cache = loadModelCache();
  var entry = cache[uePath];
  if (!entry || !entry.glbPath) return null;
  return entry;
}

function modelCachePut(uePath, glbPath, meta) {
  var cache = loadModelCache();
  cache[uePath] = Object.assign({}, cache[uePath], meta || {}, {
    glbPath: glbPath,
    uePath: uePath,
    usedAt: Date.now(),
  });
  saveModelCache(cache);
  return cache[uePath];
}

function timeAgo(iso) {
  if (!iso) return '';
  var diff = Date.now() - new Date(iso).getTime();
  var m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm ago';
  var h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}

/**
 * Pick the right preview skeleton path based on an animation or ARK record.
 * Checks the animation raw name and ARK parsed gender tag.
 * Falls back to male if ambiguous (most station anims are gender-neutral or male-base).
 */
function resolveSkeletonPath(cfg, ark, anm) {
  var raw = (anm?.raw || '').toLowerCase();
  var arkName = (ark?.name || '').toLowerCase();
  var parsedGender = ark?.parsed?.gender || ark?.gender || '';

  var isFemale = parsedGender === 'F'
    || /human_f_|_f_med|_female_|\bf\b/.test(raw)
    || /human_f_|_f_med|_female_/.test(arkName);

  return isFemale
    ? (cfg.skeletonPathFemale || CONFIG_DEFAULTS.skeletonPathFemale)
    : (cfg.skeletonPathMale   || CONFIG_DEFAULTS.skeletonPathMale);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function convertFileSrc(path) {
  var convert = window.__TAURI__?.core?.convertFileSrc || window.__TAURI__?.convertFileSrc;
  if (typeof convert === 'function') return convert(path);
  return 'http://asset.localhost/' + encodeURIComponent(path);
}

function getZoom() {
  return parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
}

// Colors by station category
var CATEGORY_COLORS = {
  sit:        '#60a5fa',
  stand:      '#4ade80',
  prone:      '#fb923c',
  transition: '#a78bfa',
  other:      '#2dd4bf',
  unknown:    '#64748b',
};

// Per-type overrides (for well-known types where distinction matters)
var SIT_COLORS = {
  SitNormal: '#60a5fa', SitHigh: '#818cf8', SitLow: '#38bdf8',
  SitMed: '#67e8f9', SitSlide: '#fb923c', SitStepOver: '#fbbf24',
  SitLedge: '#c084fc', SitStraddleL: '#a78bfa', SitStraddleR: '#9333ea',
  Stand: '#4ade80', StandFwd: '#34d399', StandBck: '#6ee7b7',
  StandBckStand: '#a7f3d0',
  Prone: '#fb923c', ProneLow: '#fdba74',
};

function stationColor(ark) {
  var t = ark.stationType || ark.sitType || '';
  return SIT_COLORS[t] || CATEGORY_COLORS[ark.category || stationTypeCategory(t)] || '#64748b';
}

// Animation type label colors
var ANM_TYPE_COLORS = {
  Enter: '#4ade80', Exit: '#f87171', OneShot: '#fb923c',
  Attentive: '#a78bfa', Idle: '#60a5fa',
};

function anmTypeColor(label) {
  if (!label) return '#94a3b8';
  var base = label.replace(/ v\d+$/, '').replace(/^Idle$/, 'Idle');
  return ANM_TYPE_COLORS[base] || '#60a5fa';
}

function phaseTypeColor(phaseType) {
  if (phaseType === 'enter') return '#34d399';
  if (phaseType === 'exit') return '#f87171';
  if (phaseType === 'idle') return '#60a5fa';
  if (phaseType === 'transition') return '#a78bfa';
  if (phaseType === 'transition_in') return '#2dd4bf';
  if (phaseType === 'transition_out') return '#fb923c';
  return null;
}

// ---------------------------------------------------------------------------
// Small reusable components
// ---------------------------------------------------------------------------
var Pill = memo(function Pill({ label, color, title }) {
  return (
    <span title={title} style={{
      display: 'inline-block', padding: '1px 7px', borderRadius: 9999,
      fontSize: 10, fontWeight: 700, letterSpacing: '0.04em',
      background: color + '22', color, border: '1px solid ' + color + '44', whiteSpace: 'nowrap',
    }}>{label}</span>
  );
});

var ScoreBadge = memo(function ScoreBadge({ score }) {
  if (!score) return null;
  var color = score.total >= 15 ? '#4ade80' : score.total >= 8 ? '#facc15' : '#94a3b8';
  var title = 'Score: Trans ' + score.breakdown.transition + ' + Idles ' + score.breakdown.idles +
    ' + ER ' + score.breakdown.eventResponse + ' = ' + score.breakdown.base +
    ' × People ' + score.peopleMult + ' × Gender ' + score.genderMult + ' = ' + score.total;
  return <Pill label={score.total.toFixed(1)} color={color} title={title} />;
});

var ConnectionBadge = memo(function ConnectionBadge({ status }) {
  var COLORS = { connected: '#4ade80', connecting: '#facc15', error: '#f87171', disconnected: '#64748b' };
  var LABELS = { connected: 'UE Connected', connecting: 'Connecting…', error: 'UE Unreachable', disconnected: 'UE Offline' };
  var color = COLORS[status] || COLORS.disconnected;
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 10px',
      borderRadius: 9999, fontSize: 11, fontWeight: 600,
      background: color + '18', color, border: '1px solid ' + color + '40',
    }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, display: 'inline-block' }} />
      {LABELS[status] || 'Unknown'}
    </span>
  );
});

// ---------------------------------------------------------------------------
// Video player
// ---------------------------------------------------------------------------
// propOverlay: { x, y, w, h, rotation } all in 0-1 normalised coords
// onEnded: called when video finishes (used by sequence chain)
// onPropOverlayChange: called with new overlay coords when user drags
// ---------------------------------------------------------------------------
var VideoPreviewPanel = memo(function VideoPreviewPanel({
  src, title, onClose, onEnded,
  propOverlay, propName, onPropOverlayChange,
}) {
  var videoRef = useRef(null);
  var canvasRef = useRef(null);
  var [playing, setPlaying] = useState(false);
  var [currentTime, setCurrentTime] = useState(0);
  var [duration, setDuration] = useState(0);
  var [editProp, setEditProp] = useState(false);
  var dragStateRef = useRef(null); // { mode: 'move'|'resize', startX, startY, origOverlay }

  useEffect(function() { setPlaying(false); setCurrentTime(0); setDuration(0); }, [src]);

  // Redraw canvas whenever overlay, src, or editProp changes
  useEffect(function() {
    var canvas = canvasRef.current;
    var video = videoRef.current;
    if (!canvas || !propOverlay) return;
    var W = canvas.offsetWidth; var H = canvas.offsetHeight;
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    var rx = propOverlay.x * W; var ry = propOverlay.y * H;
    var rw = propOverlay.w * W; var rh = propOverlay.h * H;
    ctx.save();
    if (propOverlay.rotation) {
      ctx.translate(rx + rw / 2, ry + rh / 2);
      ctx.rotate((propOverlay.rotation * Math.PI) / 180);
      ctx.translate(-(rx + rw / 2), -(ry + rh / 2));
    }
    ctx.fillStyle = 'rgba(99,179,237,0.18)';
    ctx.strokeStyle = editProp ? '#60a5fa' : 'rgba(99,179,237,0.6)';
    ctx.lineWidth = editProp ? 2 : 1.5;
    ctx.setLineDash(editProp ? [] : [4, 3]);
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
    // Label
    ctx.setLineDash([]);
    ctx.font = 'bold 11px system-ui,sans-serif';
    ctx.fillStyle = '#fff';
    ctx.fillText(propName || 'Prop', rx + 6, ry + 14);
    // Resize handle (bottom-right)
    if (editProp) {
      ctx.fillStyle = '#60a5fa';
      ctx.fillRect(rx + rw - 8, ry + rh - 8, 8, 8);
    }
    ctx.restore();
  });

  function toggle() {
    var v = videoRef.current; if (!v) return;
    if (v.paused) { v.play(); setPlaying(true); } else { v.pause(); setPlaying(false); }
  }
  function fmt(t) { var s = Math.floor(t % 60); var m = Math.floor(t / 60); return m + ':' + (s < 10 ? '0' : '') + s; }

  function onCanvasPointerDown(e) {
    if (!editProp || !propOverlay || !onPropOverlayChange) return;
    var canvas = canvasRef.current; if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var cx = (e.clientX - rect.left) / rect.width;
    var cy = (e.clientY - rect.top) / rect.height;
    var o = propOverlay;
    // Hit resize handle (bottom-right corner, 12px in normalised space)
    var resizeThresh = 12 / rect.width;
    var isResize = cx >= o.x + o.w - resizeThresh && cy >= o.y + o.h - resizeThresh &&
                   cx <= o.x + o.w + resizeThresh && cy <= o.y + o.h + resizeThresh;
    if (!isResize && (cx < o.x || cx > o.x + o.w || cy < o.y || cy > o.y + o.h)) return;
    dragStateRef.current = { mode: isResize ? 'resize' : 'move', startX: cx, startY: cy, origOverlay: { ...o } };
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function onCanvasPointerMove(e) {
    var ds = dragStateRef.current; if (!ds || !propOverlay || !onPropOverlayChange) return;
    var canvas = canvasRef.current; if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var cx = (e.clientX - rect.left) / rect.width;
    var cy = (e.clientY - rect.top) / rect.height;
    var dx = cx - ds.startX; var dy = cy - ds.startY;
    var o = ds.origOverlay;
    if (ds.mode === 'move') {
      onPropOverlayChange({ ...o, x: Math.max(0, Math.min(1 - o.w, o.x + dx)), y: Math.max(0, Math.min(1 - o.h, o.y + dy)) });
    } else {
      onPropOverlayChange({ ...o, w: Math.max(0.05, o.w + dx), h: Math.max(0.05, o.h + dy) });
    }
  }

  function onCanvasPointerUp() { dragStateRef.current = null; }

  if (!src) return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: '#0f172a', borderRadius: 8, color: '#475569', fontSize: 13, textAlign: 'center', padding: 24 }}>
      Select a non-parented animation to preview its video export.
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, background: '#0f172a', borderRadius: 8, overflow: 'hidden' }}>
      {title && (
        <div style={{ padding: '6px 12px', background: '#1e293b', color: '#e2e8f0', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ flex: 1 }}>{title}</span>
          {propOverlay && onPropOverlayChange && (
            <button onClick={function() { setEditProp(function(p) { return !p; }); }}
              style={{ padding: '2px 8px', borderRadius: 4, border: '1px solid ' + (editProp ? '#60a5fa' : '#334155'),
                background: editProp ? '#1d4ed8' : 'none', color: editProp ? '#fff' : '#94a3b8', fontSize: 11, cursor: 'pointer' }}>
              {editProp ? '✓ Positioning' : '⊹ Prop Position'}
            </button>
          )}
          {onClose && <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 16 }}>×</button>}
        </div>
      )}
      <div style={{ flex: 1, position: 'relative', overflow: 'hidden', background: '#000' }}>
        <video ref={videoRef} src={src} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
          onTimeUpdate={function() { if (videoRef.current) setCurrentTime(videoRef.current.currentTime); }}
          onLoadedMetadata={function() { if (videoRef.current) setDuration(videoRef.current.duration || 0); }}
          onEnded={function() { setPlaying(false); if (onEnded) onEnded(); }} />
        {propOverlay && (
          <canvas ref={canvasRef}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: editProp ? 'crosshair' : 'default' }}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp} />
        )}
      </div>
      <div style={{ padding: '8px 12px', background: '#1e293b', display: 'flex', alignItems: 'center', gap: 10 }}>
        <button onClick={toggle} style={{ width: 28, height: 28, borderRadius: 4, border: 'none', cursor: 'pointer',
          background: '#3b82f6', color: '#fff', fontSize: 14, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {playing ? '⏸' : '▶'}
        </button>
        <span style={{ fontSize: 11, color: '#94a3b8', minWidth: 60 }}>{fmt(currentTime)} / {fmt(duration)}</span>
        <input type="range" min={0} max={100}
          value={duration ? (currentTime / duration) * 100 : 0}
          onChange={function(e) {
            var v = videoRef.current; if (!v || !duration) return;
            v.currentTime = (parseFloat(e.target.value) / 100) * duration;
          }}
          style={{ flex: 1, accentColor: '#3b82f6', cursor: 'pointer' }} />
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Individual animation entry row (a non-parented anm within an ARK)
// ---------------------------------------------------------------------------
var AnimEntryRow = memo(function AnimEntryRow({
  anm, ark, selected, hasVideo, ueConnected, ueResolved,
  onSelect, onPreview, onPlayInUE, onExport, onAddToSeq, onSendTo3D,
}) {
  var color = anmTypeColor(anm.label);
  var isParentedInfo = ueResolved ? anm.isParented : anm.parentedHeuristic;

  return (
    <div
      onClick={function() { onSelect(anm, ark); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px 6px 28px',
        borderBottom: '1px solid #0f172a',
        background: selected ? '#1e3a5f' : 'transparent',
        cursor: 'pointer',
        borderLeft: selected ? '3px solid #3b82f6' : '3px solid transparent',
      }}
    >
      {/* Slot label (Entry / Exit / Idle) — only for UE connection-sourced anims */}
      {anm.isUeConnection && anm.slot
        ? <Pill label={anm.slot} color={
            /entry|trin/i.test(anm.slot) ? '#34d399' :
            /exit|trout/i.test(anm.slot) ? '#f87171' : '#60a5fa'
          } />
        : <Pill label={anm.label || 'Anim'} color={color} />
      }
      {anm.direction && <Pill label={anm.direction} color="#64748b" />}

      {/* Name */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 11, color: '#cbd5e1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {anm.raw || anm.filePath?.split('\\').pop() || ''}
        </div>
        {anm.uePath && <div style={{ fontSize: 9, color: '#475569', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{anm.uePath}</div>}
      </div>

      {/* UE-resolved badge */}
      {anm.isUeConnection
        ? <Pill label="UE" color="#a78bfa" title="Connection data sourced from UE" />
        : ueResolved && <Pill label={anm.isParented ? 'Child' : 'Root'} color={anm.isParented ? '#64748b' : '#4ade80'} title={anm.isParented ? 'Parented to: ' + (anm.parentName || 'unknown') : 'Non-parented (standalone)'} />
      }

      {/* Video available */}
      {hasVideo && <span title="Video export matched" style={{ color: '#4ade80', fontSize: 11 }}>▶</span>}

      {/* Actions */}
      <div style={{ display: 'flex', gap: 3 }} onClick={function(e) { e.stopPropagation(); }}>
        {hasVideo && (
          <button onClick={function() { onPreview(anm, ark); }}
            style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #334155', background: '#1e293b', color: '#94a3b8', cursor: 'pointer' }}>Preview</button>
        )}
        <button onClick={function() { onAddToSeq(anm, ark); }}
          style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #4f46e5', background: '#1e1b4b', color: '#a5b4fc', cursor: 'pointer' }}>+Seq</button>
        {ueConnected && anm.uePath && (
          <button onClick={function() { if (onSendTo3D) onSendTo3D(anm, ark); }}
            style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #059669', background: '#064e3b', color: '#34d399', cursor: 'pointer' }} title="Export GLB and send to 3D Viewer">→3D</button>
        )}
        {ueConnected && (
          <button onClick={function() { onPlayInUE(anm, ark); }}
            style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #1d4ed8', background: '#1e3a5f', color: '#60a5fa', cursor: 'pointer' }}>UE▶</button>
        )}
        <button onClick={function() { onExport(anm, ark); }}
          disabled={!ueConnected}
          style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #4f46e5',
            background: ueConnected ? '#1e1b4b' : '#1e293b', color: ueConnected ? '#a5b4fc' : '#475569',
            cursor: ueConnected ? 'pointer' : 'not-allowed' }}>MP4</button>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// ARK group header row (collapsible) — 2-row layout
// ---------------------------------------------------------------------------
var ArkGroupRow = memo(function ArkGroupRow({
  ark, expanded, onToggle, nonParentedCount, parentedCount, hasAnyVideo, ueConnected, ueResolved,
  onExportAll, onAddAllToSeq, onAddArkToSeq, hasBehaviorData, onRefreshParentage,
}) {
  var sitColor = stationColor(ark);

  return (
    <div
      style={{
        padding: '7px 10px 6px',
        background: expanded ? '#1e293b' : '#18212f',
        borderBottom: '1px solid #0f172a',
        cursor: 'pointer',
        borderLeft: expanded ? '4px solid ' + sitColor : '4px solid transparent',
        position: 'sticky', top: 0, zIndex: 2,
      }}
      onClick={function() { onToggle(ark.id); }}
    >
      {/* ── Row 1: type pills · count · UE badge · action buttons ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 }}>
        <span style={{ color: '#475569', fontSize: 11, width: 12, flexShrink: 0 }}>{expanded ? '▾' : '▸'}</span>
        <Pill label={ark.stationType || ark.sitType || '?'} color={sitColor} />
        {ark.category && ark.category !== 'sit' && <Pill label={ark.category} color={CATEGORY_COLORS[ark.category] || '#64748b'} />}
        {ark.slotConfig && <Pill label={ark.slotConfig} color="#64748b" />}

        <div style={{ flex: 1 }} />

        {/* Connection / root count */}
        {ark.ueResolved
          ? <span title={nonParentedCount + ' connections from UE (Entry + Idles + Exit)'}
              style={{ fontSize: 10, color: '#a78bfa', fontWeight: 700, background: '#1e1044', padding: '1px 6px', borderRadius: 4, flexShrink: 0 }}>
              {nonParentedCount} conn
            </span>
          : <span title={nonParentedCount + ' non-parented (root) animations'}
              style={{ fontSize: 10, color: '#4ade80', fontWeight: 700, background: '#0f2a1a', padding: '1px 6px', borderRadius: 4, flexShrink: 0 }}>
              {nonParentedCount} root
            </span>
        }
        {ark.ueResolved && (
          <span title="Connections loaded from UE" style={{ fontSize: 9, color: '#a78bfa', border: '1px solid #7c3aed55', padding: '1px 5px', borderRadius: 3, flexShrink: 0 }}>UE✓</span>
        )}

        {/* Actions */}
        <div style={{ display: 'flex', gap: 3, flexShrink: 0 }} onClick={function(e) { e.stopPropagation(); }}>
          {onAddArkToSeq && (
            <button onClick={function(e) { e.stopPropagation(); onAddArkToSeq(ark); }}
              style={{ fontSize: 9, padding: '2px 6px', borderRadius: 3, border: '1px solid #334155', background: '#1e293b', color: '#60a5fa', cursor: 'pointer' }}
              title="Add Enter → TrIn → Idle → TrOut → Exit to sequence">
              +Seq ▶
            </button>
          )}
          <button onClick={onAddAllToSeq}
            title={nonParentedCount > 0 ? 'Add all to sequence' : 'No animations to add — check UE Debug'}
            style={{ padding: '2px 6px', fontSize: 9, borderRadius: 3, border: '1px solid #4f46e5',
              background: nonParentedCount > 0 ? '#1e1b4b' : '#1e293b',
              color: nonParentedCount > 0 ? '#a5b4fc' : '#334155', cursor: 'pointer' }}>+Seq</button>
          {ueConnected && !ueResolved && (
            <button onClick={onRefreshParentage} title="Fetch parentage from UE"
              style={{ padding: '2px 5px', fontSize: 9, borderRadius: 3, border: '1px solid #0e7490', background: '#0c2233', color: '#38bdf8', cursor: 'pointer' }}>⟳</button>
          )}
          <button onClick={onExportAll} disabled={!ueConnected}
            title={ueConnected ? (nonParentedCount > 0 ? 'Export all to MP4' : 'No animations loaded') : 'Requires UE connection'}
            style={{ padding: '2px 6px', fontSize: 9, borderRadius: 3, border: '1px solid #4f46e5',
              background: ueConnected ? '#1e1b4b' : '#1e293b', color: ueConnected ? '#a5b4fc' : '#475569',
              cursor: ueConnected ? 'pointer' : 'not-allowed' }}>MP4</button>
        </div>
      </div>

      {/* ── Row 2: behavior name · prop · character · score · video ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 17 }}>
        <div style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: 700, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {ark.behaviorName || ark.name}
        </div>
        {ark.propType && <span style={{ fontSize: 10, color: '#64748b', flexShrink: 0 }}>{ark.propType}</span>}
        {ark.characterTag && <span style={{ fontSize: 10, color: '#64748b', flexShrink: 0 }}>{ark.characterTag}</span>}
        {ark.isStaging && <span style={{ fontSize: 9, color: '#475569', flexShrink: 0 }}>Staging</span>}
        {hasAnyVideo && <span title="Has matched video export" style={{ color: '#4ade80', fontSize: 10, flexShrink: 0 }}>▶</span>}
        <ScoreBadge score={ark.score} />
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Export queue row
// ---------------------------------------------------------------------------
var ExportJobRow = memo(function ExportJobRow({ job, onCancel }) {
  var STATUS_COLORS = { queued: '#94a3b8', running: '#60a5fa', complete: '#4ade80', failed: '#f87171', cancelled: '#64748b' };
  var color = STATUS_COLORS[job.status] || '#94a3b8';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: '1px solid #1e293b' }}>
      <span style={{ width: 70, fontSize: 10, fontWeight: 700, color, textTransform: 'uppercase' }}>{job.status}</span>
      <span style={{ flex: 1, fontSize: 12, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{job.arkName}</span>
      {job.status === 'running' && (
        <div style={{ width: 80, height: 4, borderRadius: 2, background: '#1e293b', overflow: 'hidden' }}>
          <div style={{ width: job.progress + '%', height: '100%', background: '#3b82f6', transition: 'width 0.3s' }} />
        </div>
      )}
      {job.error && <span title={job.error} style={{ fontSize: 10, color: '#f87171' }}>⚠</span>}
      {(job.status === 'queued' || job.status === 'running') && (
        <button onClick={function() { onCancel(job.id); }}
          style={{ padding: '1px 6px', fontSize: 10, border: '1px solid #334155', background: 'none', color: '#94a3b8', borderRadius: 3, cursor: 'pointer' }}>✕</button>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Sequence clip
// ---------------------------------------------------------------------------
var PHASE_LABELS = { enter: 'ENTER', exit: 'EXIT', idle: 'IDLE', transition: 'TRANS', transition_in: 'TR-IN', transition_out: 'TR-OUT' };
var PHASE_BG     = { enter: '#065f4618', exit: '#7f1d1d18', idle: '#1e293b18', transition: '#78350f18', transition_in: '#0d948418', transition_out: '#9a350018' };

var SequenceClip = memo(function SequenceClip({
  clip, index, total, onRemove, onDragStart, onDragHover, isDragging, isDropTarget, onAssignProp, onRemoveProp,
  showConnector, showCharacterLabel,
}) {
  var phaseColor = phaseTypeColor(clip.phaseType);
  var color = phaseColor || anmTypeColor(clip.animLabel);
  var hasVideo = !!clip.videoPath;
  var hasUe = !!clip.uePath;
  var hasProp = !!clip.propName;
  var tags = clip.arkTags || {};
  var showConn = showConnector !== undefined ? showConnector : (index < total - 1);
  var phaseLabel = PHASE_LABELS[clip.phaseType] || clip.phaseType || clip.animLabel || 'ANIM';
  var phaseBg = PHASE_BG[clip.phaseType] || '#1e293b18';

  var tagPills = [];
  if (tags.sitType) tagPills.push({ label: tags.sitType, bg: '#0c4a6e', color: '#7dd3fc', border: '#0ea5e955' });
  if (tags.slotConfig) tagPills.push({ label: tags.slotConfig, bg: '#312e81', color: '#a5b4fc', border: '#6366f155' });
  if (tags.propType) tagPills.push({ label: tags.propType, bg: '#4c1d9522', color: '#c4b5fd', border: '#6d28d944' });
  if (tags.characterTag) tagPills.push({ label: tags.characterTag, bg: '#064e3b', color: '#6ee7b7', border: '#10b98155' });
  if (tags.gender) tagPills.push({ label: tags.gender === 'M' ? 'Male' : tags.gender === 'F' ? 'Female' : tags.gender, bg: '#1e293b', color: '#94a3b8', border: '#334155' });
  var isShared = clip.isSharedTransition;

  var animAssetName = clip.animRaw || '';
  var shortAnimName = animAssetName.split('/').pop().split('.')[0];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, flexShrink: 0, position: 'relative' }}>
      <div
        onPointerDown={function(e) { if (e.button === 0) onDragStart(e, index); }}
        onPointerMove={function() { onDragHover(index); }}
        style={{
          width: 220, borderRadius: 6,
          background: phaseBg,
          border: isDropTarget ? '2px dashed ' + color : '1px solid ' + color + '44',
          borderLeft: '4px solid ' + (phaseColor || color),
          display: 'flex', flexDirection: 'column', gap: 3,
          padding: '7px 9px 8px', cursor: isDragging ? 'grabbing' : 'grab',
          opacity: isDragging ? 0.4 : 1, userSelect: 'none', touchAction: 'none', position: 'relative',
          transform: isDropTarget && !isDragging ? 'scale(1.03) translateY(-2px)' : 'none',
          transition: 'transform 0.12s ease, border 0.12s ease, opacity 0.12s ease, box-shadow 0.12s ease',
          boxShadow: isDropTarget ? '0 4px 12px rgba(0,0,0,0.3)' : 'none',
        }}
      >
        {/* Header: phase badge + index + status dots */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{
            fontSize: 9, fontWeight: 800, color: phaseColor || color, textTransform: 'uppercase',
            letterSpacing: '0.08em', background: (phaseColor || color) + '22',
            padding: '2px 6px', borderRadius: 3, border: '1px solid ' + (phaseColor || color) + '44',
          }}>{phaseLabel}</span>
          {isShared && <span style={{ fontSize: 8, fontWeight: 700, color: '#facc15', background: '#facc1518', padding: '1px 4px', borderRadius: 3, border: '1px solid #facc1533' }}>SHARED</span>}
          <span style={{ fontSize: 9, fontWeight: 600, color: '#475569' }}>#{index + 1}</span>
          <div style={{ flex: 1 }} />
          <span title={hasUe ? 'UE path — can play live' : 'No UE path'}
            style={{ width: 7, height: 7, borderRadius: '50%', background: hasUe ? '#a78bfa' : '#334155', flexShrink: 0 }} />
          <span title={hasVideo ? 'Video export matched' : 'No video export'}
            style={{ width: 7, height: 7, borderRadius: '50%', background: hasVideo ? '#4ade80' : '#334155', flexShrink: 0 }} />
        </div>

        {/* Behavior name (primary label) */}
        <div style={{ fontSize: 13, fontWeight: 700, color: '#f1f5f9', lineHeight: 1.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {clip.behaviorName || clip.arkName}
        </div>

        {/* Character label */}
        {showCharacterLabel && clip.characterLabel && (
          <div style={{ fontSize: 10, color: '#60a5fa', fontWeight: 600 }}>{clip.characterLabel}</div>
        )}

        {/* Animation asset name */}
        {shortAnimName && (
          <div title={animAssetName} style={{
            fontSize: 10, color: '#8b9cb8', fontFamily: 'monospace',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            background: '#0f172a', borderRadius: 3, padding: '2px 5px', marginTop: 1,
            border: '1px solid #1e293b',
          }}>{shortAnimName}</div>
        )}

        {/* Tag pills */}
        {tagPills.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 1 }}>
            {tagPills.map(function(p, i) {
              return <span key={i} style={{ fontSize: 10, fontWeight: 600, padding: '2px 6px', borderRadius: 4, background: p.bg, color: p.color, border: '1px solid ' + p.border, lineHeight: 1.2 }}>{p.label}</span>;
            })}
          </div>
        )}

        {/* Prop assignment badge */}
        {hasProp && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 3, marginTop: 1 }}>
            <span style={{ fontSize: 10, background: '#0ea5e918', border: '1px solid #0ea5e940', color: '#38bdf8', borderRadius: 3, padding: '2px 6px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 150 }}>⬡ {clip.propName}</span>
            <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onRemoveProp(clip.clipId); }}
              style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 11, padding: 0, lineHeight: 1 }}>×</button>
          </div>
        )}

        {/* Remove */}
        <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onRemove(index); }}
          style={{ position: 'absolute', top: 4, right: 6, background: 'none', border: 'none', color: '#475569', cursor: 'pointer', fontSize: 14, lineHeight: 1 }}>×</button>
      </div>
      {/* Prop assign button */}
      <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onAssignProp(clip.clipId); }}
        style={{ fontSize: 9, padding: '2px 6px', borderRadius: 3, border: '1px solid #334155',
          background: hasProp ? '#0c4a6e' : 'none', color: hasProp ? '#38bdf8' : '#475569', cursor: 'pointer' }}>
        {hasProp ? '⬡ Change Prop' : '+ Prop'}
      </button>
      {/* Arrow connector */}
      {showConn && (
        <div style={{ position: 'absolute', right: -18, top: 50, color: '#475569', fontSize: 16, pointerEvents: 'none' }}>→</div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Model Library — shows all cached GLB models so the user can see what's ready
// without needing UE connected.
// ---------------------------------------------------------------------------
var ModelLibraryPanel = memo(function ModelLibraryPanel() {
  var [cache, setCache] = useState(loadModelCache);
  var entries = Object.values(cache).sort(function(a, b) { return (b.usedAt || 0) - (a.usedAt || 0); });

  function clearAll() {
    localStorage.removeItem(MODEL_CACHE_KEY);
    setCache({});
  }

  if (entries.length === 0) {
    return (
      <div style={{ marginTop: 24, padding: 16, borderRadius: 6, background: '#1a2035', border: '1px solid #334155' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Model Library</div>
        <div style={{ fontSize: 12, color: '#64748b' }}>No cached models yet. Load a character in the 3D Viewer to populate this library.</div>
      </div>
    );
  }

  return (
    <div style={{ marginTop: 24, padding: 16, borderRadius: 6, background: '#1a2035', border: '1px solid #334155' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
          Model Library <span style={{ fontSize: 11, fontWeight: 400, color: '#64748b' }}>({entries.length} cached)</span>
        </div>
        <button onClick={clearAll} style={{ padding: '3px 10px', fontSize: 10, borderRadius: 4, border: '1px solid #ef4444', background: 'none', color: '#ef4444', cursor: 'pointer' }}>
          Clear All
        </button>
      </div>
      <div style={{ fontSize: 11, color: '#475569', marginBottom: 10 }}>
        These models are cached locally and don't require UE to reuse in the viewer or HTML export.
      </div>
      <div style={{ maxHeight: 200, overflowY: 'auto' }}>
        {entries.map(function(e) {
          var name = (e.uePath || e.glbPath || '').split('/').pop().split('\\').pop().replace(/\.glb$/i, '');
          var age = e.usedAt ? timeAgo(new Date(e.usedAt).toISOString()) : '';
          return (
            <div key={e.uePath || e.glbPath} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', borderBottom: '1px solid #1e293b' }}>
              <span style={{ fontSize: 10, color: e.skinned ? '#f9a8d4' : '#93c5fd', background: e.skinned ? '#f9a8d422' : '#93c5fd22', borderRadius: 3, padding: '1px 5px', fontWeight: 700 }}>
                {e.skinned ? 'SKIN' : 'STATIC'}
              </span>
              <span style={{ fontSize: 11, color: '#e2e8f0', fontFamily: 'monospace', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={e.uePath}>
                {name}
              </span>
              {age && <span style={{ fontSize: 10, color: '#475569', whiteSpace: 'nowrap' }}>{age}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
});

var SettingsPanel = memo(function SettingsPanel({ config, onChange, defaults }) {
  var [local, setLocal] = useState(function() { return { ...config }; });

  function update(key, val) { var n = { ...local, [key]: val }; setLocal(n); onChange(n); }

  function row(label, key, type, placeholder, hint) {
    return (
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>{label}</label>
        <input type={type || 'text'} value={local[key] || ''}
          onChange={function(e) { update(key, type === 'number' ? parseInt(e.target.value, 10) : e.target.value); }}
          placeholder={placeholder || ''}
          style={{ width: '100%', padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13, boxSizing: 'border-box' }} />
        {hint && <div style={{ fontSize: 11, color: '#475569', marginTop: 3 }}>{hint}</div>}
      </div>
    );
  }

  return (
    <div style={{ padding: 24, maxWidth: 600 }}>
      <div style={{ fontSize: 16, fontWeight: 700, color: '#e2e8f0', marginBottom: 20 }}><W k="Animation Viewer Settings" /></div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Project Paths</div>
      {row('UE Content Root', 'contentRoot', 'text', 'D:\\sun-dev\\Sundance\\Content', 'Folder containing your UE project Content directory (used for offline filesystem scan)')}
      {row('Video Exports Folder', 'videoExportsPath', 'text', 'D:\\AnimExports', 'Folder where .mp4 exports are saved or will be saved')}
      {row('GLB Cache Folder', 'glbCachePath', 'text', 'C:\\Temp\\LedgerGlbCache', 'Local folder where GLB files exported from UE are cached for the 3D Viewer')}
      {row('Prop Search Paths', 'propSearchPaths', 'text', '/Game/Art/Props,/Game/Gameplay/Stations', 'Comma-separated UE content paths to scan for static/skeletal mesh props (chairs, benches, furniture, station layouts)')}
      {row('Prop Type Map (JSON)', 'propTypeMap', 'text', '{}', 'Optional JSON map of ARK propType → exact UE path for auto-prop loading, e.g. {"Stairs":"/Game/Art/Props/SM_Stairs","Bench":"/Game/Gameplay/Stations/SM_Bench_FS"}')}

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>ARK Category Filter</div>
      <div style={{ padding: 12, borderRadius: 6, background: '#1a2035', border: '1px solid #334155', marginBottom: 16 }}>
        <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10, lineHeight: 1.5 }}>
          When UE is connected, only ARKs whose <strong style={{ color: '#60a5fa' }}>Category</strong> property references
          this data asset are shown. Set this to your project's ARK_Category asset path.
        </div>
        {row('ARK Category (UE path)', 'arkCategoryPath', 'text',
          '/Game/Gameplay/Stations/ARK_Files/ARK_Category/ARK_Category_Stations_Generic',
          'Full UE content path to the ARK_Category data asset (e.g. ARK_Category_Stations_Generic)')}
        {row('ARK Files Folder (UE path)', 'arkFilesUEPath', 'text',
          '/Game/Gameplay/Stations/ARK_Files',
          'UE content path where ARK data assets live — scanned for the category query')}
        <button onClick={function() {
          update('arkCategoryPath', CONFIG_DEFAULTS.arkCategoryPath);
          update('arkFilesUEPath',  CONFIG_DEFAULTS.arkFilesUEPath);
        }} style={{ padding: '4px 10px', fontSize: 11, borderRadius: 4, border: '1px solid #334155', background: 'none', color: '#64748b', cursor: 'pointer' }}>
          Reset to defaults
        </button>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>UE Remote Control</div>
      {row('Host', 'rcHost', 'text', 'localhost', 'Hostname/IP of the machine running UE editor')}
      {row('HTTP Port', 'rcHttpPort', 'number', '30010', 'Remote Control HTTP port (default: 30010)')}
      {row('WebSocket Port', 'rcWsPort', 'number', '30020', 'Remote Control WebSocket port (default: 30020)')}
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13, color: '#e2e8f0' }}>
          <input type="checkbox" checked={!!local.autoConnect} onChange={function(e) { update('autoConnect', e.target.checked); }}
            style={{ accentColor: '#3b82f6', width: 14, height: 14 }} />
          Auto-connect to UE on extension load
        </label>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Parentage Resolution</div>
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13, color: '#e2e8f0' }}>
          <input type="checkbox" checked={!!local.autoFetchParentage} onChange={function(e) { update('autoFetchParentage', e.target.checked); }}
            style={{ accentColor: '#3b82f6', width: 14, height: 14 }} />
          Auto-fetch real parentage data from UE after scan (requires UE connected)
        </label>
        <div style={{ fontSize: 11, color: '#475569', marginTop: 3, paddingLeft: 24 }}>
          When off, the heuristic (Actor 2+ = parented) is used for offline scanning.
        </div>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>MP4 Export Defaults</div>
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>Resolution</label>
        <select value={local.exportResolution || '1920x1080'} onChange={function(e) { update('exportResolution', e.target.value); }}
          style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13 }}>
          <option value="1280x720">720p</option>
          <option value="1920x1080">1080p</option>
          <option value="3840x2160">4K</option>
        </select>
      </div>

      <div style={{ padding: 12, borderRadius: 6, background: '#1a2035', border: '1px solid #334155', marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: '#94a3b8', marginBottom: 10 }}>PREVIEW SKELETONS</div>
        <div style={{ marginBottom: 4, fontSize: 11, color: '#475569' }}>
          Automatically selected based on the animation's gender tag (_Human_F_, _Human_M_, etc.)
        </div>

        {/* Female */}
        <div style={{ marginBottom: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#f9a8d4', marginBottom: 4 }}>
            <span style={{ background: '#f9a8d422', border: '1px solid #f9a8d444', borderRadius: 4, padding: '1px 7px', fontSize: 10, fontWeight: 700 }}>♀ FEMALE</span>
            Poppy Sweeting — AC_ or SK_ path
          </label>
          <input type="text" value={local.skeletonPathFemale || ''}
            onChange={function(e) { update('skeletonPathFemale', e.target.value); }}
            placeholder="/Game/.../AC_PoppySweeting  or  /Game/.../SK_f_med_nrw_rig"
            style={{ width: '100%', padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 12, boxSizing: 'border-box', fontFamily: 'monospace' }} />
          <div style={{ fontSize: 10, color: '#64748b', marginTop: 3 }}>
            AC_ paths auto-resolve body + clothing SMIC layers. SK_ paths load the bare rig directly.
          </div>
        </div>

        {/* Male */}
        <div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, color: '#93c5fd', marginBottom: 4 }}>
            <span style={{ background: '#93c5fd22', border: '1px solid #93c5fd44', borderRadius: 4, padding: '1px 7px', fontSize: 10, fontWeight: 700 }}>♂ MALE</span>
            Generic Male Student (M_MED_NRW)
          </label>
          <input type="text" value={local.skeletonPathMale || ''}
            onChange={function(e) { update('skeletonPathMale', e.target.value); }}
            style={{ width: '100%', padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 12, boxSizing: 'border-box', fontFamily: 'monospace' }} />
        </div>

        <button onClick={function() {
          update('skeletonPathFemale', (defaults || CONFIG_DEFAULTS).skeletonPathFemale);
          update('skeletonPathMale',   (defaults || CONFIG_DEFAULTS).skeletonPathMale);
        }} style={{ marginTop: 10, padding: '4px 10px', fontSize: 11, borderRadius: 4, border: '1px solid #334155', background: 'none', color: '#64748b', cursor: 'pointer' }}>
          Reset to defaults
        </button>
      </div>

      {row('Filename Pattern', 'filenamePattern', 'text', '{AnimName}', 'Tokens: {AnimName} {SitType} {SlotConfig} {Gender}')}

      <div style={{ padding: 12, borderRadius: 6, background: '#1e293b', border: '1px solid #334155', fontSize: 12, color: '#94a3b8', marginTop: 16 }}>
        <strong style={{ color: '#60a5fa' }}>To enable UE Remote Control:</strong><br />
        1. UE → Edit → Plugins → search "Remote Control API" → Enable<br />
        2. UE console (backtick): <code style={{ background: '#0f172a', padding: '1px 4px', borderRadius: 3 }}>WebControl.StartServer</code>
      </div>

      <ModelLibraryPanel />
    </div>
  );
});

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------
export default function AnimationViewerView() {
  var _theme = useTheme();
  var t = _theme.t;

  var [config, setConfig] = useState(loadConfig);
  function updateConfig(next) { setConfig(next); saveConfig(next); }

  var [tab, setTab] = useState('catalog');

  // Scan state
  var [scanResult, setScanResult] = useState(null);
  var [scanning, setScanning] = useState(false);
  var [scanProgress, setScanProgress] = useState('');
  var [scanError, setScanError] = useState(null);
  var [videoMap, setVideoMap] = useState({});    // anmRaw -> { path, score }
  var [cacheSavedAt, setCacheSavedAt] = useState(null);   // ISO string, null if no cache
  var [cacheSize, setCacheSize] = useState(0);            // KB

  // UE parentage enrichment: arkName -> true (means we've resolved it from UE)
  var [ueResolvedArks, setUeResolvedArks] = useState({});

  // UE bridge
  var bridgeRef = useRef(null);
  var exportMgrRef = useRef(null);
  var [ueStatus, setUeStatus] = useState('disconnected');
  var [ueAssets, setUeAssets] = useState([]);    // raw AnimSequence list from UE

  // Debug state — captures raw UE responses so the user can see what's happening
  var [debugLog, setDebugLog] = useState([]);   // array of { ts, label, raw, parsed, error }
  var [showDebug, setShowDebug] = useState(false);
  function addDebugEntry(label, raw, parsed, error) {
    setDebugLog(function(prev) {
      return [{ ts: new Date().toISOString(), label, raw, parsed, error }, ...prev].slice(0, 20);
    });
  }

  // Catalog UI
  var [searchText, setSearchText] = useState('');
  var [filterCategory, setFilterCategory] = useState('');
  var [filterSitType, setFilterSitType] = useState('');
  var [filterSlot, setFilterSlot] = useState('');
  var [filterProp, setFilterProp] = useState('');
  var [filterStaging, setFilterStaging] = useState(false);
  var [filterNonParentedOnly, setFilterNonParentedOnly] = useState(true); // default: show only root anims
  var [expandedArkIds, setExpandedArkIds] = useState(new Set());

  // Selected animation entry: { anm, ark }
  var [selectedAnm, setSelectedAnm] = useState(null);
  var [previewVideoSrc, setPreviewVideoSrc] = useState(null);
  var [previewTitle, setPreviewTitle] = useState('');

  // Sequence builder
  var [sequence, setSequence] = useState([]);
  var [sequenceSocketLayout, setSequenceSocketLayout] = useState(null);
  var [socketLayouts, setSocketLayouts] = useState([]);
  var [behaviorUeData, setBehaviorUeData] = useState([]);
  var [seqPlaying, setSeqPlaying] = useState(false);
  var [showSeqSocketPicker, setShowSeqSocketPicker] = useState(false);
  var [showSocketDebug, setShowSocketDebug] = useState(false);
  var [socketDebugData, setSocketDebugData] = useState(null); // { sockets, metadata, debug, appliedCount, error }
  var [socketPreviewActive, setSocketPreviewActive] = useState(false);
  var [seqClips, setSeqClips] = useState([]); // active play-list (filtered clips with videoPath)
  var [seqCurrentClip, setSeqCurrentClip] = useState(null); // clip object currently playing
  var seqIndexRef = useRef(0);
  var dragRef = useRef({ active: false, fromIndex: -1, toIndex: -1 });
  var [dragFrom, setDragFrom] = useState(-1);
  var [dragOver, setDragOver] = useState(-1);

  // Prop browser
  var [props, setProps] = useState([]);          // fetched from UE
  var [propSearch, setPropSearch] = useState('');
  var [showPropPicker, setShowPropPicker] = useState(false);
  var [pendingClipId, setPendingClipId] = useState(null);

  // 3D Viewer
  var [viewerReady, setViewerReady] = useState(false);
  var [viewerTime, setViewerTime] = useState(0);
  var [viewerDuration, setViewerDuration] = useState(0);
  var [viewerPlaying, setViewerPlaying] = useState(false);
  var [viewerTransformMode, setViewerTransformMode] = useState('translate');
  var [viewerCharacter, setViewerCharacter] = useState(null);     // { name, path }
  var [viewerAnims, setViewerAnims] = useState([]);               // [{ id, name, path, slot, duration, characterSlot? }]
  var [viewerSlotCharPaths, setViewerSlotCharPaths] = useState({}); // { slotId: glbPath }
  var [viewerProps3d, setViewerProps3d] = useState([]);           // [{ id, name, path }]
  var [viewerSelectedProp, setViewerSelectedProp] = useState(null);
  var [viewerRecording, setViewerRecording] = useState(false);
  var [viewerGlbExporting, setViewerGlbExporting] = useState(false);
  var [viewerGlbProgress, setViewerGlbProgress] = useState('');
  var [viewerCharPathInput, setViewerCharPathInput] = useState('');
  var [viewerCharResolving, setViewerCharResolving] = useState(false);
  var [viewerCharOptions, setViewerCharOptions] = useState(null); // null | { meshes, warning }
  var [viewerLoadedLayers, setViewerLoadedLayers] = useState([]); // [{ key, name, visible }]
  var [viewerSkeletonVisible, setViewerSkeletonVisible] = useState(false);
  var [viewerSkeletonReady, setViewerSkeletonReady] = useState(false);
  var [viewerCharSelected, setViewerCharSelected] = useState(false);
  var [viewerSelectedSlot, setViewerSelectedSlot] = useState(null);
  var [skinningReport, setSkinningReport] = useState(null);
  var [skinningReportOpen, setSkinningReportOpen] = useState(false);
  var [frozenTpose, setFrozenTpose] = useState(false);
  var [animTrackReport, setAnimTrackReport] = useState(null);
  var [skinningDisabled, setSkinningDisabled] = useState(false);
  var [vanillaMode, setVanillaMode] = useState(false);
  var [vanillaDiag, setVanillaDiag] = useState(null);
  var [skinningDebugReports, setSkinningDebugReports] = useState([]);
  var viewerMsgRef = useRef(null); // { send(msg) } set by ThreeViewer

  function viewerSend(msg) {
    if (viewerMsgRef.current) {
      viewerMsgRef.current.send(msg);
    } else {
      console.warn('[viewerSend] DROPPED message — viewer iframe not mounted:', msg.type);
    }
  }

  /** Convert a Windows file-system path to a UE /Game/... content path.
   *  e.g. D:\sun-dev\Sundance\Content\RiggedObjects\Foo\Bar.uasset → /Game/RiggedObjects/Foo/Bar */
  function fsPathToUePath(raw) {
    var p = (raw || '').trim().replace(/\\/g, '/');
    // Strip .uasset or .umap extension
    p = p.replace(/\.(uasset|umap)$/i, '');
    // Find the Content/ segment
    var idx = p.toLowerCase().indexOf('/content/');
    if (idx !== -1) {
      p = '/Game' + p.slice(idx + '/content'.length);
    }
    return p;
  }

  /**
   * Returns the expected local GLB path for a given UE asset path + cache dir
   * (mirrors the Python naming: last path segment + .glb).
   */
  // Cache version: bump when export options change so old cached files are never reused.
  var GLB_CACHE_VER = 'v24'; // v24: stripped skinning mods from autoFrameRoot/applyStoredTransform, removed Pass 5, fixed T-pose, explicit skin weight export

  function glbCachePath(uePath, cacheDir, skinned) {
    var assetName = uePath.split('/').pop().split('.')[0];
    var suffix = skinned ? '_sk' : '';
    var sep = cacheDir.includes('/') ? '/' : '\\';
    return cacheDir.replace(/[/\\]$/, '') + sep + assetName + '_' + GLB_CACHE_VER + suffix + '.glb';
  }

  function fbxCachePath(uePath, cacheDir) {
    var assetName = uePath.split('/').pop().split('.')[0];
    var sep = cacheDir.includes('/') ? '/' : '\\';
    return cacheDir.replace(/[/\\]$/, '') + sep + assetName + '_' + GLB_CACHE_VER + '.fbx';
  }

  /**
   * Check whether a cached GLB already exists for this UE path.
   * Returns the local file path if found, null otherwise.
   */
  async function checkGlbCache(uePath, cacheDir, skinned) {
    try {
      var p = glbCachePath(uePath, cacheDir, skinned);
      var exists = await window.appAPI.tauriInvoke('marketplace_path_exists', { path: p });
      return exists ? p : null;
    } catch { return null; }
  }

  /**
   * Check whether a cached FBX already exists for this UE path.
   * Returns the local file path if found, null otherwise.
   */
  async function checkFbxCache(uePath, cacheDir) {
    try {
      var p = fbxCachePath(uePath, cacheDir);
      var exists = await window.appAPI.tauriInvoke('marketplace_path_exists', { path: p });
      return exists ? p : null;
    } catch { return null; }
  }

  /** Load a single SkeletalMesh as the primary character (clears previous layers).
   *  Exports via FBX (cluster-based skinning — no MetaHuman bone-sentinel issues). */
  async function loadCharacterMeshPath(uePath, layerKey, charName) {
    var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
    setViewerGlbExporting(true);
    var cleanPath = uePath.split('.')[0];
    var name = charName || cleanPath.split('/').pop();
    var isLayer = !!layerKey && layerKey !== 'body';
    setViewerGlbProgress((isLayer ? 'Loading layer (' + layerKey + ')…' : 'Loading character…'));
    try {
      // Export as GLTF/GLB with skinning enabled.
      // GLB and GLB animations share the same coordinate system (Y-up, metre scale),
      // so animation tracks drive bone LOCAL positions without any scale/axis mismatch.
      // FBX was tried but is fundamentally incompatible: FBX bone local positions are in
      // Z-up cm space while GLB animation tracks are Y-up metre values — the mismatch
      // causes bones to teleport every frame (the "blob" effect).
      var outPath = await exportOneLayer(cleanPath, cacheDir, /*skinned=*/true,
        isLayer ? '(' + layerKey + ')' : '');
      if (!outPath) throw new Error('GLB export failed');
      setViewerGlbProgress('Loading into viewer…');
      var buf = await readFileAsArrayBuffer(outPath);
      if (isLayer) {
        viewerSend({ type: 'LOAD_CHARACTER_LAYER', layerKey: layerKey, name: name, arrayBuffer: buf, format: 'glb' });
        showToast('Layer loaded: ' + name + ' (' + layerKey + ')', 'ok');
      } else {
        viewerSend({ type: 'LOAD_CHARACTER', name: name, arrayBuffer: buf, format: 'glb' });
        setViewerCharacter({ name: name, path: outPath });
        setViewerCharOptions(null);
        showToast('Character loaded: ' + name, 'ok');
      }
    } catch (e) {
      showToast('Character load failed: ' + e.message, 'warn');
    } finally {
      setViewerGlbExporting(false);
      setViewerGlbProgress('');
    }
  }

  /**
   * Helper: export a single UE asset path as GLB and return the local file path.
   * Returns null if the export fails.
   */
  async function exportOneLayer(cleanPath, cacheDir, skinned, progressPrefix) {
    // Check disk cache first (fast — no UE needed)
    var cachedPath = await checkGlbCache(cleanPath, cacheDir, skinned);
    if (cachedPath) {
      modelCachePut(cleanPath, cachedPath, { skinned: !!skinned, source: 'disk-cache' });
      return cachedPath;
    }
    // Check model registry for a previously exported path that still exists
    var cached = modelCacheGet(cleanPath);
    if (cached && cached.glbPath) {
      var stillExists = false;
      try { stillExists = await window.appAPI.tauriInvoke('marketplace_path_exists', { path: cached.glbPath }); } catch(e) {}
      if (stillExists) {
        modelCachePut(cleanPath, cached.glbPath, { skinned: !!skinned, source: 'model-registry' });
        return cached.glbPath;
      }
    }
    // Export from UE
    if (progressPrefix) setViewerGlbProgress(progressPrefix + ' Exporting…');
    var result = await bridgeRef.current.exportGlb([cleanPath], cacheDir, { skinned: !!skinned });
    var exp = result && result.exports && result.exports[0];
    if (!exp || !exp.ok) return null;
    var outPath = exp.out;
    var cacheName = glbCachePath(cleanPath, cacheDir, skinned);
    if (outPath !== cacheName) {
      try { await window.appAPI.tauriInvoke('run_powershell', { script: 'Move-Item -LiteralPath "' + outPath.replace(/"/g, '`"') + '" -Destination "' + cacheName.replace(/"/g, '`"') + '" -Force' }); outPath = cacheName; } catch(e) {}
    }
    modelCachePut(cleanPath, outPath, { skinned: !!skinned, source: 'ue-export', exportedAt: Date.now() });
    return outPath;
  }

  /**
   * Helper: export a single UE SkeletalMesh as FBX and return the local file path.
   * FBX uses cluster-based skinning — no MetaHuman bone-sentinel issues.
   * Returns null if the export fails.
   */
  async function exportOneFbxLayer(cleanPath, cacheDir, progressPrefix) {
    var cachedPath = await checkFbxCache(cleanPath, cacheDir);
    if (cachedPath) return cachedPath;
    if (progressPrefix) setViewerGlbProgress(progressPrefix + ' Exporting FBX…');
    var result = await bridgeRef.current.exportFbx([cleanPath], cacheDir);
    var exp = result && result.exports && result.exports[0];
    if (!exp || !exp.ok) return null;
    var outPath = exp.out;
    var cacheName = fbxCachePath(cleanPath, cacheDir);
    if (outPath !== cacheName) {
      try { await window.appAPI.tauriInvoke('run_powershell', { script: 'Move-Item -LiteralPath "' + outPath.replace(/"/g, '`"') + '" -Destination "' + cacheName.replace(/"/g, '`"') + '" -Force' }); outPath = cacheName; } catch(e) {}
    }
    return outPath;
  }

  /**
   * Export all mesh layers from a resolved character and load them sequentially.
   *
   * All meshes are exported SKINNED so they carry SKEL_Metahuman_Body (or
   * whatever skeleton the character references) and can be driven by
   * AnimationMixer.  The first mesh is loaded as LOAD_CHARACTER (provides
   * the master skeleton); subsequent meshes are LOAD_CHARACTER_LAYER
   * (retargeted to the master skeleton's shared bone objects).
   *
   * MetaHuman -1/65535 bone-index sentinels are handled by Passes 4 + 6
   * in ThreeViewer's applyCharacterPasses pipeline.
   */
  async function loadAllCharacterLayers(meshes, charLabel) {
    var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
    var firstName = charLabel || (meshes[0] && meshes[0].name) || 'Character';
    setViewerGlbExporting(true);
    setViewerCharOptions(null);

    var totalSteps = meshes.length;
    var primaryLoaded = false;

    for (var i = 0; i < meshes.length; i++) {
      var m = meshes[i];
      var cleanPath = (m.path || '').split('.')[0];
      var layerKey = m.layer || 'layer_' + i;
      setViewerGlbProgress('(' + (i + 1) + '/' + totalSteps + ') ' + m.name + '…');
      try {
        var outPath = await exportOneFbxLayer(cleanPath, cacheDir, '(' + (i + 1) + '/' + totalSteps + ')');
        if (!outPath) {
          showToast('Skip (FBX export failed): ' + m.name, 'warn');
          continue;
        }
        var buf = await readFileAsArrayBuffer(outPath);
        if (!primaryLoaded) {
          viewerSend({ type: 'LOAD_CHARACTER', name: firstName, arrayBuffer: buf, format: 'fbx' });
          setViewerCharacter({ name: firstName + ' (' + meshes.length + ' layers)', path: outPath });
          primaryLoaded = true;
        } else {
          viewerSend({ type: 'LOAD_CHARACTER_LAYER', layerKey: layerKey, name: m.name, arrayBuffer: buf, format: 'fbx' });
        }
      } catch (e) {
        showToast('Layer export error (' + m.name + '): ' + e.message, 'warn');
      }
    }
    setViewerGlbExporting(false);
    setViewerGlbProgress('');
    if (primaryLoaded) showToast('Loaded ' + meshes.length + ' FBX layer(s) for ' + firstName, 'ok');
  }

  /** Resolve a pasted path (file path or UE path) to mesh options, then load. */
  async function handleResolveCharacterPath() {
    var raw = viewerCharPathInput.trim();
    if (!raw) return;
    var uePath = raw.includes('\\') || raw.toLowerCase().includes('/content/') ? fsPathToUePath(raw) : raw;
    var baseName = uePath.split('/').pop().split('.')[0];
    var looksLikeMesh = /^SK_/i.test(baseName) || /^sm_/i.test(baseName);
    if (looksLikeMesh) {
      await loadCharacterMeshPath(uePath, 'body');
      return;
    }
    setViewerCharResolving(true);
    setViewerCharOptions(null);
    try {
      var res = await bridgeRef.current.resolveCharacterAsset(uePath);
      var meshes = (res && res.meshes) || [];
      if (meshes.length === 0) {
        var warn = (res && res.warning) || 'No SkeletalMesh found for: ' + uePath;
        showToast(warn, 'warn');
        setViewerCharOptions(res || { meshes: [], warning: warn });
      } else if (meshes.length === 1) {
        await loadCharacterMeshPath(meshes[0].path, meshes[0].layer || 'body', meshes[0].name);
      } else {
        // Multiple meshes — show them grouped by layer with "Load All" option
        setViewerCharOptions(res);
      }
    } catch (e) {
      showToast('Resolve failed: ' + e.message, 'warn');
    } finally {
      setViewerCharResolving(false);
    }
  }

  // Export
  var [exportQueue, setExportQueue] = useState([]);
  var [exportRunning, setExportRunning] = useState(false);

  // Toast notification
  var [toast, setToast] = useState(null);
  var toastTimerRef = useRef(null);
  function showToast(msg, type) {
    clearTimeout(toastTimerRef.current);
    setToast({ msg, type: type || 'info' });
    toastTimerRef.current = setTimeout(function() { setToast(null); }, 3500);
  }

  // -------------------------------------------------------------------------
  // Init bridge + export manager
  // -------------------------------------------------------------------------
  useEffect(function() {
    var cfg = loadConfig();
    var bridge = new UERemoteBridge({ host: cfg.rcHost || 'localhost', httpPort: cfg.rcHttpPort || 30010, wsPort: cfg.rcWsPort || 30020 });
    bridge.onStatusChange(setUeStatus);
    bridgeRef.current = bridge;

    var mgr = new UEExportManager(bridge);
    mgr.onQueueChange(function(q) { setExportQueue([...q]); });
    mgr.onJobUpdate(function() { setExportRunning(mgr.isRunning); });
    exportMgrRef.current = mgr;

    if (cfg.autoConnect) bridge.connect().catch(function() {});
    return function() { bridge.disconnect(); };
  }, []);

  useEffect(function() {
    var bridge = bridgeRef.current;
    if (bridge) {
      bridge._host = config.rcHost || 'localhost';
      bridge._httpPort = config.rcHttpPort || 30010;
      bridge._wsPort = config.rcWsPort || 30020;
    }
  }, [config.rcHost, config.rcHttpPort, config.rcWsPort]);

  // Restore persisted scan on mount — so the catalog is immediately populated
  // without requiring a re-scan after every app restart.
  useEffect(function() {
    var cache = loadScanCache();
    if (!cache || !cache.scanResult) return;
    setScanResult(cache.scanResult);
    setVideoMap(cache.videoMap || {});
    setUeResolvedArks(cache.ueResolvedArks || {});
    setCacheSavedAt(cache.savedAt || null);
    var raw = localStorage.getItem(SCAN_CACHE_KEY) || '';
    setCacheSize(Math.round(raw.length / 1024));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // -------------------------------------------------------------------------
  // Listen for viewer iframe messages (ANIMATION_LOADED duration updates)
  // -------------------------------------------------------------------------
  useEffect(function() {
    function onMsg(evt) {
      var msg = evt.data;
      if (!msg || !msg.type) return;
      if (msg.type === 'ANIMATION_LOADED' && msg.id && msg.duration > 0) {
        setViewerAnims(function(prev) {
          return prev.map(function(a) {
            return a.id === msg.id ? { ...a, duration: msg.duration } : a;
          });
        });
      }
      if (msg.type === 'CHARACTER_LOADED' && msg.name) {
        setViewerLoadedLayers([{ key: 'body', name: msg.name, visible: true }]);
      }
      if (msg.type === 'LAYER_LOADED' && msg.layerKey) {
        setViewerLoadedLayers(function(prev) {
          var exists = prev.some(function(l) { return l.key === msg.layerKey; });
          if (exists) return prev.map(function(l) {
            return l.key === msg.layerKey ? { key: msg.layerKey, name: msg.name, visible: true } : l;
          });
          return prev.concat({ key: msg.layerKey, name: msg.name, visible: true });
        });
      }
      if (msg.type === 'LAYER_TOGGLED' && msg.layerKey != null) {
        setViewerLoadedLayers(function(prev) {
          return prev.map(function(l) {
            return l.key === msg.layerKey ? { ...l, visible: msg.visible } : l;
          });
        });
      }
      if (msg.type === 'SKELETON_READY') {
        setViewerSkeletonReady(true);
        setViewerSkeletonVisible(false);
      }
      if (msg.type === 'SKELETON_TOGGLED') {
        setViewerSkeletonVisible(msg.visible);
      }
      if (msg.type === 'CHARACTER_SELECTED') {
        setViewerCharSelected(true);
        setViewerSelectedSlot(null);
      }
      if (msg.type === 'SLOT_SELECTED') {
        setViewerCharSelected(true);
        setViewerSelectedSlot(msg.slotId);
      }
      if (msg.type === 'SLOT_DESELECTED' || msg.type === 'ALL_DESELECTED') {
        setViewerCharSelected(false);
        setViewerSelectedSlot(null);
      }
      if (msg.type === 'SKINNING_REPORT') {
        setSkinningReport(msg.report);
        setSkinningReportOpen(true);
      }
      if (msg.type === 'MESH_TOGGLED') {
        setSkinningReport(function(prev) {
          if (!prev || !prev.meshes) return prev;
          return { ...prev, meshes: prev.meshes.map(function(m) {
            return m.index === msg.mesh.index ? { ...m, visible: msg.mesh.visible } : m;
          })};
        });
      }
      if (msg.type === 'TPOSE_FROZEN') {
        setFrozenTpose(msg.enabled);
      }
      if (msg.type === 'ANIM_TRACK_REPORT') {
        setAnimTrackReport(msg.report);
      }
      if (msg.type === 'SKINNING_TOGGLED') {
        setSkinningDisabled(msg.disabled);
      }
      if (msg.type === 'VANILLA_MODE_SET') {
        setVanillaMode(msg.enabled);
      }
      if (msg.type === 'VANILLA_DIAG') {
        setVanillaDiag(msg);
      }
      if (msg.type === 'SOCKET_LAYOUT_APPLIED') {
        console.log('[AnimViewer] Socket layout applied to ' + msg.count + ' character(s)');
        setSocketDebugData(function(prev) { return prev ? Object.assign({}, prev, { appliedCount: msg.count }) : { appliedCount: msg.count }; });
        addDebugEntry('SOCKET_LAYOUT_APPLIED', null, { count: msg.count }, null);
      }
      if (msg.type === 'SOCKET_PREVIEW_MARKERS') {
        console.log('[AnimViewer] Socket preview markers placed:', msg.count);
        setSocketPreviewActive(msg.count > 0);
      }
      if (msg.type === 'SKINNING_DEBUG') {
        setSkinningDebugReports(function(prev) { return prev.concat([msg.report]); });
      }
    }
    window.addEventListener('message', onMsg);
    return function() { window.removeEventListener('message', onMsg); };
  }, []);

  // -------------------------------------------------------------------------
  // Scan
  // -------------------------------------------------------------------------
  async function handleScan() {
    var root = config.contentRoot;
    if (!root) { setScanError('Set the UE Content Root in Settings first.'); return; }
    setScanError(null); setScanning(true); setScanProgress('Starting scan…'); setScanResult(null); setUeResolvedArks({});

    try {
      var result = await scanAnimations(root, function(msg, pct) {
        setScanProgress(msg + (pct ? ' (' + pct + '%)' : ''));
      });
      setScanResult(result);

      // Match video exports
      if (config.videoExportsPath) {
        var videoFiles = await scanVideoFolder(config.videoExportsPath);
        // Build match map keyed by anm.raw (not ark name) for sub-animation level matching
        var matched = {};
        for (var ark of result.arks) {
          for (var anm of ark.subAnims) {
            var bestScore = 0; var bestPath = null;
            for (var vf of videoFiles) {
              // Match against the full anm name
              var vBase = vf.name.replace(/\.(mp4|webm|mov|avi)$/i, '').toLowerCase();
              var aBase = (anm.raw || '').toLowerCase();
              var score = vBase === aBase ? 1.0 : vBase.includes(aBase) || aBase.includes(vBase) ? 0.7 : 0;
              if (score > bestScore) { bestScore = score; bestPath = vf.path; }
            }
            if (bestScore >= 0.5) matched[anm.raw] = { path: bestPath, score: bestScore };
          }
        }
        // Also run ark-level matching for anms without a direct match
        var arkLevelMatched = matchVideosToArks(videoFiles, result.arks);
        for (var ark of result.arks) {
          if (arkLevelMatched[ark.id]) {
            for (var anm of ark.nonParentedAnims) {
              if (!matched[anm.raw]) {
                matched[anm.raw] = arkLevelMatched[ark.id];
              }
            }
          }
        }
        setVideoMap(matched);
      }

      // Persist the offline scan immediately (before UE enrichment) so we have
      // *something* cached even if the UE step fails or times out.
      saveScanCache(result, config.videoExportsPath ? videoMap : {}, {}, config.contentRoot);
      var _rawCached = localStorage.getItem(SCAN_CACHE_KEY) || '';
      setCacheSavedAt(new Date().toISOString());
      setCacheSize(Math.round(_rawCached.length / 1024));

      // If UE is connected, fetch real ARK connections (Entry/Exit/Idle slots)
      // filtered by the configured ARK category. This is the authoritative source
      // for non-parented animations — it bypasses the unreliable filename matching.
      if (bridgeRef.current && bridgeRef.current.isConnected) {
        try {
          setScanProgress('Fetching ARK connections from UE…');
          var categoryPath = config.arkCategoryPath || CONFIG_DEFAULTS.arkCategoryPath;
          var arkFilesPath = config.arkFilesUEPath  || CONFIG_DEFAULTS.arkFilesUEPath;

          // Use the class method which internally calls PY + executePythonJson
          // (avoids cross-module PY import that Sucrase sandbox can't resolve)
          var parseError = null;
          var ueArkData = null;
          try {
            bridgeRef.current.setContentRoot(config.contentRoot || '');
            ueArkData = await bridgeRef.current.getArksByCategory(categoryPath, arkFilesPath);
          } catch (pe) {
            parseError = String(pe.message || pe);
          }

          addDebugEntry('getArksByCategory', null, ueArkData, parseError);
          setShowDebug(true);

          if (Array.isArray(ueArkData) && ueArkData.length > 0) {
            setScanProgress('Applying ' + ueArkData.length + ' ARKs from UE…');
            applyArkConnectionsData(result.arks, ueArkData);
            var resolvedMap = {};
            for (var ark of result.arks) { if (ark.ueResolved) resolvedMap[ark.id] = true; }
            setUeResolvedArks(resolvedMap);

            // Fetch behavior tagged animations
            try {
              setScanProgress('Fetching behavior tagged animations…');
              var behData = await bridgeRef.current.getBehaviorTaggedAnims(arkFilesPath);
              addDebugEntry('getBehaviorTaggedAnims', null, behData, null);
              if (Array.isArray(behData) && behData.length > 0) {
                applyBehaviorTaggedAnims(result.arks, result.behaviors || [], behData);
                setBehaviorUeData(behData);
              }
            } catch (behErr) {
              console.warn('[AnimViewer] Behavior fetch failed (non-fatal):', behErr);
              addDebugEntry('getBehaviorTaggedAnims ERROR', null, null, String(behErr.message || behErr));
            }

            // Fetch socket layouts
            try {
              setScanProgress('Fetching socket layouts…');
              var slData = await bridgeRef.current.listSocketLayouts();
              if (Array.isArray(slData)) setSocketLayouts(slData);
              addDebugEntry('listSocketLayouts', null, slData, null);
            } catch (slErr) {
              console.warn('[AnimViewer] Socket layouts fetch failed (non-fatal):', slErr);
            }

            var enrichedArks = [...result.arks];
            setScanResult({ ...result, arks: enrichedArks, behaviorMap: result.behaviorMap || buildBehaviorMap(result.behaviors) });
            var enrichedResult = { ...result, arks: enrichedArks };
            saveScanCache(enrichedResult, videoMap, resolvedMap, config.contentRoot);
            var _rawUE = localStorage.getItem(SCAN_CACHE_KEY) || '';
            setCacheSavedAt(new Date().toISOString());
            setCacheSize(Math.round(_rawUE.length / 1024));
          } else {
            var hint = parseError
              ? 'Parse error: ' + parseError
              : (!ueArkData
                  ? 'UE returned null — check Debug panel ↓ for raw response'
                  : 'UE returned 0 ARKs — verify category path in Settings');
            setScanError(hint);
            if (config.autoFetchParentage) await fetchAllParentage(result);
          }
        } catch (ueErr) {
          console.warn('[AnimViewer] UE connections fetch failed:', ueErr);
          addDebugEntry('getArksByCategory ERROR', null, null, String(ueErr.message || ueErr));
          setShowDebug(true);
          setScanError('UE error: ' + String(ueErr.message || ueErr));
        }
      }
    } catch (err) {
      setScanError(String(err.message || err));
    } finally {
      setScanning(false); setScanProgress('');
    }
  }

  // Persist the current scan state to localStorage.
  // Called automatically after every successful scan (including UE enrichment).
  function persistScanCache(overrideScanResult, overrideVideoMap, overrideUeResolvedArks) {
    var sr = overrideScanResult || scanResult;
    var vm = overrideVideoMap   || videoMap;
    var ur = overrideUeResolvedArks || ueResolvedArks;
    if (!sr) return;
    var ok = saveScanCache(sr, vm, ur, config.contentRoot);
    if (ok) {
      var raw = localStorage.getItem(SCAN_CACHE_KEY) || '';
      var kb = Math.round(raw.length / 1024);
      setCacheSavedAt(new Date().toISOString());
      setCacheSize(kb);
    }
  }

  // -------------------------------------------------------------------------
  // Parentage resolution from UE
  // -------------------------------------------------------------------------
  async function fetchAllParentage(result) {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) return;
    var r = result || scanResult;
    if (!r) return;

    setScanProgress('Fetching parentage data from UE…');
    try {
      var bulk = await bridge.getAllArkAnimations(config.contentRoot || '');
      if (!bulk || typeof bulk !== 'object') return;

      // Apply parentage to each ARK's sub-animations
      var resolvedMap = {};
      for (var ark of r.arks) {
        var ueArkAnims = bulk[ark.name];
        if (ueArkAnims && Array.isArray(ueArkAnims)) {
          // Build name->data map
          var ueMap = {};
          for (var entry of ueArkAnims) ueMap[entry.name] = entry;
          applyUeParentageData(ark.subAnims, ueMap);
          // Re-partition non-parented/parented
          ark.nonParentedAnims = ark.subAnims.filter(function(a) { return !a.isParented; });
          ark.parentedAnims    = ark.subAnims.filter(function(a) { return  a.isParented; });
          resolvedMap[ark.id] = true;
        }
      }
      setUeResolvedArks(resolvedMap);
      // Force re-render by updating scan result ref
      setScanResult(function(prev) { return prev ? { ...prev, arks: [...prev.arks] } : prev; });
    } catch (err) {
      console.warn('[AnimViewer] Failed to fetch parentage:', err);
    } finally {
      setScanProgress('');
    }
  }

  async function fetchSingleArkParentage(ark) {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) return;
    if (!ark.filePath && !ark.uePath) return;
    try {
      var path = ark.uePath || ark.filePath?.replace(/\.[^.]+$/, '');
      var ueAnims = await bridge.getArkAnimations(path);
      if (!Array.isArray(ueAnims)) return;
      var ueMap = {};
      for (var entry of ueAnims) ueMap[entry.name] = entry;
      applyUeParentageData(ark.subAnims, ueMap);
      ark.nonParentedAnims = ark.subAnims.filter(function(a) { return !a.isParented; });
      ark.parentedAnims    = ark.subAnims.filter(function(a) { return  a.isParented; });
      setUeResolvedArks(function(prev) { return { ...prev, [ark.id]: true }; });
      setScanResult(function(prev) { return prev ? { ...prev, arks: [...prev.arks] } : prev; });
    } catch (err) {
      console.warn('[AnimViewer] Single ARK parentage fetch failed:', err);
    }
  }

  // -------------------------------------------------------------------------
  // UE debug — run a series of escalating tests, ALL writing to file + reading back
  // -------------------------------------------------------------------------
  async function handleUeDebug() {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) return;
    setShowDebug(true);

    var outPath = UERemoteBridge.tempFilePath(config.contentRoot || 'C:\\Temp');
    bridge.setContentRoot(config.contentRoot || '');

    // Helper: wrap script to write _result to file, execute, then read it back.
    // This is the ONLY reliable way to get data out of UE Python via Remote Control.
    async function runDebugScript(label, script) {
      var safeOut = outPath.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      var wrapped = script +
        '\ntry:\n    import json as _json\n    with open(\'' + safeOut + '\', \'w\', encoding=\'utf-8\') as _f:\n' +
        '        _f.write(_result if isinstance(_result, str) else _json.dumps(_result))\nexcept Exception as _we: pass';
      var resp = null;
      var text = '';
      var parsed = null;
      var err = null;
      try {
        resp = await bridge.executePython(wrapped);
        try {
          if (window.appAPI.tauriInvoke) {
            text = await window.appAPI.tauriInvoke('marketplace_read_text_file', { path: outPath });
          } else if (window.appAPI.readLocalFileBase64) {
            var _b = await window.appAPI.readLocalFileBase64(outPath);
            if (_b) text = atob(_b);
          }
          if (text && text.trim()) parsed = JSON.parse(text.trim());
        } catch (re) { err = 'Read/parse error: ' + re; }
      } catch (e) { err = String(e.message || e); }
      addDebugEntry(label, resp, parsed || text || null, err);
    }

    // Test 1: Ping — write "PONG" to file and read back (verifies entire pipeline)
    await runDebugScript(
      'ping — file roundtrip (expect "PONG")',
      'import json\n_result = json.dumps("PONG")'
    );

    // Test 2: Count ARK_Station_ assets at the configured path
    var arkPath = config.arkFilesUEPath || CONFIG_DEFAULTS.arkFilesUEPath;
    await runDebugScript(
      'count ARK_Station_ assets at ' + arkPath,
      [
        'import unreal, json',
        'ar = unreal.AssetRegistryHelpers.get_asset_registry()',
        "assets = ar.get_assets_by_path('" + arkPath + "', True)",
        "found = [str(a.asset_name) for a in assets if str(a.asset_name).startswith('ARK_Station_')]",
        '_result = json.dumps({"total": len(found), "sample": found[:8]})',
      ].join('\n')
    );

    // Test 3: Load the ARK category asset and check it resolves
    var catPath = config.arkCategoryPath || CONFIG_DEFAULTS.arkCategoryPath;
    await runDebugScript(
      'load category asset: ' + catPath.split('/').pop(),
      [
        'import unreal, json',
        "cat = unreal.load_asset('" + catPath + "')",
        '_result = json.dumps({"found": cat is not None, "class": str(type(cat).__name__) if cat else None})',
      ].join('\n')
    );

    // Test 4: COMPREHENSIVE ARK property inspection — probes 30+ property names
    // to find the correct connection property name for this project's Data Asset class.
    await runDebugScript(
      'ARK property inspection (find connections field)',
      UERemoteBridge.PY.inspectArkProperties(arkPath)
    );

    // Test 5: DEEP INSPECT the first ArkEditorConnection struct using dir().
    // This tells us the exact slot-type and animation property names to use in
    // getArksByCategory. Run this when connections are found but all show 0 anims.
    await runDebugScript(
      'ArkEditorConnection props via dir() — slot & anim field names',
      UERemoteBridge.PY.inspectConnectionProperties(arkPath)
    );
  }

  // -------------------------------------------------------------------------
  // UE connect
  // -------------------------------------------------------------------------
  async function handleConnectUE() {
    var bridge = bridgeRef.current; if (!bridge) return;
    if (bridge.isConnected) { bridge.disconnect(); return; }
    setUeStatus('connecting');
    var ok = await bridge.connect();
    if (!ok) return;
    if (config.contentRoot) {
      handleScan();
    }
  }

  // -------------------------------------------------------------------------
  // Preview
  // -------------------------------------------------------------------------
  function handlePreview(anm, ark) {
    var vid = videoMap[anm.raw];
    if (vid) {
      setPreviewVideoSrc(convertFileSrc(vid.path));
      setPreviewTitle((ark.behaviorName || ark.name) + ' — ' + (anm.label || anm.raw));
    }
  }

  async function handlePlayInUE(anm, ark) {
    var bridge = bridgeRef.current; if (!bridge || !bridge.isConnected) return;
    var animPath = anm.filePath || null;
    if (!animPath) {
      var found = ueAssets.find(function(a) { return a.name === anm.raw || a.path?.includes(anm.raw); });
      if (found) animPath = found.path;
    }
    if (!animPath) { alert('UE asset path not found for ' + anm.raw + '. Connect UE and re-scan to populate paths.'); return; }
    var skelPath = resolveSkeletonPath(config, ark, anm);
    await bridge.playAnimationInUE(animPath, skelPath);
  }

  // -------------------------------------------------------------------------
  // Add to sequence
  // -------------------------------------------------------------------------
  function _detectPhase(anm) {
    if (anm._phase) return anm._phase;
    var raw = anm.raw || '';
    if (/_TrIn_|_Tr_Base2Sit_|_TransitionIn_/i.test(raw)) return 'transition_in';
    if (/_TrOut_|_Tr_Sit2Base_|_TransitionOut_/i.test(raw)) return 'transition_out';
    if (/_Enter_|_F_anm_.*_Forward/i.test(raw)) return 'enter';
    if (/_Exit_|_B_anm_.*_Forward/i.test(raw)) return 'exit';
    if (_isEnterAnim(anm)) return 'enter';
    if (_isExitAnim(anm)) return 'exit';
    if (_isTransitionInAnim(anm)) return 'transition_in';
    if (_isTransitionOutAnim(anm)) return 'transition_out';
    if (/_1SH_|_OneShot_/i.test(raw)) return 'idle';
    if (/_ATT_|_Attentive_/i.test(raw)) return 'idle';
    if (anm.behaviorTags && anm.behaviorTags.phase) return anm.behaviorTags.phase;
    if (anm.isTransition) return 'transition';
    return 'idle';
  }

  function buildSequenceClipObject(anm, ark, overrides) {
    var actorIdx = extractActorIndex(anm.raw || '', anm.slot);
    var phase = anm._phase || _detectPhase(anm);
    var defaults = {
      clipId: Date.now() + Math.random(),
      animRaw: anm.raw,
      animLabel: anm.label,
      arkName: ark.name,
      behaviorName: ark.behaviorName,
      sitType: ark.sitType || ark.stationType,
      slotConfig: ark.slotConfig,
      filePath: anm.filePath,
      uePath: anm.uePath || null,
      videoPath: videoMap[anm.raw]?.path || null,
      characterSlot: actorIdx,
      phaseType: phase,
      characterLabel: ark.characterTag ? ark.characterTag : ('Actor ' + (actorIdx + 1)),
      arkTags: {
        sitType: ark.sitType || ark.stationType,
        slotConfig: ark.slotConfig,
        propType: ark.propType || '',
        characterTag: ark.characterTag || '',
        gender: ark.gender || '',
        behaviorName: ark.behaviorName || '',
        category: ark.category || '',
        score: ark.score || null,
      },
    };
    return Object.assign(defaults, overrides || {});
  }

  function handleAddToSequence(anm, ark, overrides) {
    var clip = buildSequenceClipObject(anm, ark, overrides);
    setSequence(function(prev) { return [...prev, clip]; });
    return clip;
  }

  function handleAddAllToSequence(ark) {
    var anims = ark.nonParentedAnims || [];
    if (anims.length === 0) {
      showToast('No animations loaded for ' + (ark.behaviorName || ark.name) + '. Run UE Debug → "ARK property inspection" to find the connection field.', 'warn');
      return;
    }
    var toAdd = anims.map(function(anm) { return buildSequenceClipObject(anm, ark); });
    setSequence(function(prev) { return [...prev, ...toAdd]; });
    showToast('Added ' + toAdd.length + ' animation' + (toAdd.length !== 1 ? 's' : '') + ' to sequence.', 'ok');
    setTab('sequence');
  }

  function handleAddArkToSequence(ark) {
    // Prefer behavior-driven sequence when behavior data is available
    if (ark.linkedDa || (behaviorUeData && behaviorUeData.length > 0)) {
      return handleAddBehaviorToSequence(ark);
    }
    var resolved = resolveParentTransitions(ark, scanResult ? (scanResult.behaviorMap || buildBehaviorMap(scanResult.behaviors)) : null);
    var enters2 = resolved.enters || [];
    var trIn2 = resolved.transitionsIn || [];
    var idles2 = resolved.idles || [];
    var trOut2 = resolved.transitionsOut || [];
    var exits2 = resolved.exits || [];

    if (enters2.length === 0 && trIn2.length === 0 && idles2.length === 0 && trOut2.length === 0 && exits2.length === 0) {
      showToast('No animations found for ' + (ark.behaviorName || ark.name), 'warn');
      return;
    }

    var PHASE_ORDER_FB = { enter: 0, transition_in: 1, idle: 2, transition_out: 3, exit: 4 };
    var allAnims2 = [];
    enters2.forEach(function(a) { allAnims2.push(Object.assign({}, a, { _phase: 'enter' })); });
    trIn2.forEach(function(a) { allAnims2.push(Object.assign({}, a, { _phase: 'transition_in' })); });
    idles2.forEach(function(a) { allAnims2.push(Object.assign({}, a, { _phase: _detectPhase(a) })); });
    trOut2.forEach(function(a) { allAnims2.push(Object.assign({}, a, { _phase: 'transition_out' })); });
    exits2.forEach(function(a) { allAnims2.push(Object.assign({}, a, { _phase: 'exit' })); });
    var byActor = groupAnimsByActor(allAnims2);

    var totalAdded = 0;
    var newClips = [];
    Object.keys(byActor).sort().forEach(function(actorKey) {
      var actorAnims = byActor[actorKey];
      actorAnims.sort(function(a, b) { return (PHASE_ORDER_FB[a._phase] != null ? PHASE_ORDER_FB[a._phase] : 2.5) - (PHASE_ORDER_FB[b._phase] != null ? PHASE_ORDER_FB[b._phase] : 2.5); });

      actorAnims.forEach(function(anm) {
        var clip = buildSequenceClipObject(anm, ark);
        clip.clipId = Date.now() + Math.random() + totalAdded;
        if (!anm.label || anm.label === anm._phase) clip.animLabel = anm.label || anm._phase;
        newClips.push(clip);
        totalAdded++;
      });
    });

    setSequence(function(prev) { return [...prev, ...newClips]; });
    var ps2 = [];
    if (enters2.length) ps2.push(enters2.length + ' enter');
    if (trIn2.length) ps2.push(trIn2.length + ' tr-in');
    if (idles2.length) ps2.push(idles2.length + ' idle');
    if (trOut2.length) ps2.push(trOut2.length + ' tr-out');
    if (exits2.length) ps2.push(exits2.length + ' exit');
    showToast('Added ' + totalAdded + ' clip' + (totalAdded !== 1 ? 's' : '') + ' (' + ps2.join(', ') + ') across ' + Object.keys(byActor).length + ' actor' + (Object.keys(byActor).length !== 1 ? 's' : '') + '.', 'ok');
    setTab('sequence');
  }

  // -------------------------------------------------------------------------
  // Behavior-based sequence building (Enter → TrIn → Idle → TrOut → Exit)
  // -------------------------------------------------------------------------

  function _normalizeStationType(st) {
    if (!st) return '';
    var s = st.toLowerCase().replace(/[_\s-]/g, '');
    if (s === 'freestanding' || s === 'freestand') return 'stand';
    if (s === 'sitnormal') return 'sit';
    return s;
  }

  function _generateFallbackSockets(meta, slotCount) {
    var n = (meta && meta.slotCount) || slotCount || 1;
    if (n < 1) n = 1;
    var sitType = (meta && meta.sitType) || '';
    var propType = (meta && meta.propType) || '';
    var sockets = [];

    var isSitting = /sit/i.test(sitType);
    var isBench = /bench|couch|log|windowbench/i.test(propType);
    var isChair = /chair|armchair|stool|throne/i.test(propType);

    var spacing = 80;
    if (isBench) spacing = 60;
    if (isChair) spacing = 100;
    if (n >= 3) spacing = 70;

    for (var si = 0; si < n; si++) {
      var offset = (si - (n - 1) / 2) * spacing;
      var facingYaw = 0;
      if (n === 2) facingYaw = si === 0 ? 15 : -15;
      if (n >= 3) facingYaw = (si / (n - 1) - 0.5) * 30;

      sockets.push({
        slotId: si,
        socketName: 'Generated_Slot_' + si,
        position: { x: offset, y: 0, z: 0 },
        rotation: { pitch: 0, yaw: facingYaw, roll: 0 },
        generated: true,
      });
    }
    return sockets;
  }

  // -------------------------------------------------------------------------
  // Socket debugging helpers
  // -------------------------------------------------------------------------

  function _fmtNum(v) {
    if (v == null || isNaN(v)) return '—';
    return Number(v).toFixed(2);
  }

  function _inferSlotCountFromName(name) {
    if (!name) return null;
    var m = name.match(/(\d+)\s*[sp]/i);
    return m ? parseInt(m[1], 10) : null;
  }

  function _inferPropTypeFromName(name) {
    if (!name) return null;
    var cleaned = name.replace(/^SM_(PS|Station)_/i, '').replace(/_SocketsOnly$/i, '');
    var parts = cleaned.split('_');
    for (var i = 0; i < parts.length; i++) {
      if (/^\d+[sp]$/i.test(parts[i])) continue;
      if (/^(sit|stand|lean|kneel|sleep|prone)$/i.test(parts[i])) continue;
      if (parts[i].length > 2) return parts[i];
    }
    return null;
  }

  function handleSocketTestRead() {
    if (!sequenceSocketLayout || !sequenceSocketLayout.path) {
      setSocketDebugData({ error: 'No socket layout selected', sockets: [], metadata: {} });
      setShowSocketDebug(true);
      return;
    }
    var bridge = bridgeRef.current;
    if (!bridge) {
      setSocketDebugData({ error: 'UE bridge not connected', sockets: [], metadata: {} });
      setShowSocketDebug(true);
      return;
    }
    var layoutName = sequenceSocketLayout.name || sequenceSocketLayout.path.split('/').pop() || '';
    console.log('[SocketDebug] Reading socket layout:', sequenceSocketLayout.path, 'name:', layoutName);
    setSocketDebugData({ loading: true, sockets: [], metadata: {} });
    setShowSocketDebug(true);

    var inferredSlots = _inferSlotCountFromName(layoutName) || (sequenceSocketLayout.slotConfig ? parseInt(sequenceSocketLayout.slotConfig) : null);
    var inferredProp = _inferPropTypeFromName(layoutName) || sequenceSocketLayout.propType || null;
    var inferredSit = sequenceSocketLayout.sitType || null;
    console.log('[SocketDebug] Inferred from name — slots:', inferredSlots, 'prop:', inferredProp, 'sit:', inferredSit);

    bridge.readSocketLayout(sequenceSocketLayout.path).then(function(result) {
      console.log('[SocketDebug] Raw readSocketLayout result:', JSON.stringify(result, null, 2));
      var sockets = (result && result.sockets) || [];
      var metadata = (result && result.metadata) || {};
      var debug = (result && result.debug) || [];

      if (!metadata.slotCount && inferredSlots) metadata.slotCount = inferredSlots;
      if (!metadata.propType && inferredProp) metadata.propType = inferredProp;
      if (!metadata.sitType && inferredSit) metadata.sitType = inferredSit;

      var slotCountForFallback = metadata.slotCount || inferredSlots || (sequence.length > 0 ? Math.max.apply(null, sequence.map(function(c) { return (c.characterSlot || 0) + 1; })) : 1);

      if (sockets.length === 0) {
        var fallbackSockets = _generateFallbackSockets(metadata, slotCountForFallback);
        console.log('[SocketDebug] No UE sockets found, generated', fallbackSockets.length, 'fallback sockets (slotCount=' + slotCountForFallback + ')');
        setSocketDebugData({
          sockets: fallbackSockets,
          metadata: metadata,
          debug: debug,
          source: 'fallback-generated',
          assetType: result && result.assetType,
          error: 'UE returned 0 sockets — using generated fallback with ' + slotCountForFallback + ' slot(s)',
          appliedCount: null,
          layoutName: layoutName,
          inferred: { slots: inferredSlots, prop: inferredProp, sit: inferredSit },
        });
      } else {
        console.log('[SocketDebug] Found', sockets.length, 'UE sockets');
        setSocketDebugData({
          sockets: sockets,
          metadata: metadata,
          debug: debug,
          source: 'ue-native',
          assetType: result && result.assetType,
          error: null,
          appliedCount: null,
          layoutName: layoutName,
          inferred: { slots: inferredSlots, prop: inferredProp, sit: inferredSit },
        });
      }
      addDebugEntry('readSocketLayout', sequenceSocketLayout.path, result, sockets.length === 0 ? 'UE returned 0 sockets' : null);
    }).catch(function(err) {
      console.error('[SocketDebug] readSocketLayout failed:', err);
      var slotCountOnError = inferredSlots || (sequence.length > 0 ? Math.max.apply(null, sequence.map(function(c) { return (c.characterSlot || 0) + 1; })) : 1);
      var errorFallback = _generateFallbackSockets({ slotCount: slotCountOnError, propType: inferredProp, sitType: inferredSit }, slotCountOnError);
      setSocketDebugData({
        error: String(err.message || err),
        sockets: errorFallback,
        metadata: { slotCount: slotCountOnError, propType: inferredProp, sitType: inferredSit },
        source: 'fallback-on-error',
        layoutName: layoutName,
        inferred: { slots: inferredSlots, prop: inferredProp, sit: inferredSit },
      });
      addDebugEntry('readSocketLayout ERROR', sequenceSocketLayout.path, null, String(err.message || err));
    });
  }

  function handleSocketPreviewInViewer() {
    if (!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0) {
      showToast('No socket data to preview. Run "Test Read" first.', 'warn');
      return;
    }
    console.log('[SocketDebug] Sending PREVIEW_SOCKET_MARKERS with', socketDebugData.sockets.length, 'sockets');
    viewerSend({ type: 'PREVIEW_SOCKET_MARKERS', sockets: socketDebugData.sockets });
    setSocketPreviewActive(true);
  }

  function handleSocketApplyToModel() {
    if (!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0) {
      showToast('No socket data to apply. Run "Test Read" first.', 'warn');
      return;
    }
    console.log('[SocketDebug] Sending SET_SOCKET_LAYOUT with', socketDebugData.sockets.length, 'sockets');
    viewerSend({ type: 'SET_SOCKET_LAYOUT', sockets: socketDebugData.sockets });
  }

  function handleClearSocketPreview() {
    viewerSend({ type: 'CLEAR_SOCKET_MARKERS' });
    setSocketPreviewActive(false);
  }

  function _normalizeSlotConfig(sc) {
    if (!sc) return '';
    var m = sc.match(/(\d+)\s*p/i);
    return m ? m[1] + 'p' : sc.toLowerCase();
  }

  function _resolveSocketLayoutForArk(ark) {
    if (!socketLayouts.length) return null;
    var parsed = ark.parsed || {};
    var arkSt = _normalizeStationType(parsed.stationType || ark.sitType || ark.stationType || '');
    var arkSc = _normalizeSlotConfig(parsed.slotConfig || ark.slotConfig || '');
    var arkPt = (parsed.propType || ark.propType || '').toLowerCase();
    var arkBn = (parsed.behaviorName || ark.behaviorName || '').toLowerCase();
    var arkName = (ark.name || '').toLowerCase();

    if (!arkSt && !arkSc && !arkPt) return null;

    var scored = [];
    socketLayouts.forEach(function(sl) {
      var slSt = _normalizeStationType(sl.sitType || '');
      var slSc = _normalizeSlotConfig(sl.slotConfig || '');
      var slPt = (sl.propType || '').toLowerCase();
      var slName = (sl.name || '').toLowerCase();
      var score = 0;
      var reject = false;

      if (arkSc && slSc) {
        if (arkSc === slSc) score += 40;
        else reject = true;
      }

      if (arkSt && slSt) {
        if (arkSt === slSt) score += 35;
        else if (arkSt.indexOf(slSt) >= 0 || slSt.indexOf(arkSt) >= 0) score += 15;
        else reject = true;
      } else if (arkSt && !slSt) {
        score += 2;
      }

      if (arkPt && slPt) {
        if (arkPt === slPt) score += 25;
        else if (slName.indexOf(arkPt) >= 0) score += 10;
      }

      if (arkBn && slName.indexOf(arkBn) >= 0) score += 10;
      if (arkName && slName.indexOf(arkName.replace(/^ark_station_/i, '').split('_')[0]) >= 0) score += 5;

      if (!reject && score > 0) scored.push({ sl: sl, score: score });
    });

    scored.sort(function(a, b) { return b.score - a.score; });
    return scored.length > 0 ? scored[0].sl : null;
  }

  function handleAddBehaviorToSequence(ark) {
    var bm = scanResult ? (scanResult.behaviorMap || buildBehaviorMap(scanResult.behaviors)) : null;
    var resolved = resolveParentTransitions(ark, bm);
    var enters = resolved.enters || [];
    var transitionsIn = resolved.transitionsIn || [];
    var idles = resolved.idles || [];
    var transitionsOut = resolved.transitionsOut || [];
    var exits = resolved.exits || [];

    // Gather all tagged entries from behavior data, filtering only SceneRig/VATPak
    var allTagged = [];
    var linkedBeh = null;
    if (ark.linkedDa && bm && bm[ark.linkedDa]) {
      linkedBeh = bm[ark.linkedDa];
    }
    // Fallback: try matching by ARK name in behavior arkRefs
    if (!linkedBeh && bm) {
      var behNames = Object.keys(bm);
      for (var bi = 0; bi < behNames.length; bi++) {
        var candidate = bm[behNames[bi]];
        if (candidate && candidate.arks) {
          for (var ai = 0; ai < candidate.arks.length; ai++) {
            if (candidate.arks[ai] && candidate.arks[ai].name === ark.name) {
              linkedBeh = candidate;
              break;
            }
          }
        }
        if (linkedBeh) break;
      }
    }

    if (linkedBeh && linkedBeh.taggedEntries) {
      allTagged = linkedBeh.taggedEntries.filter(function(e) {
        return !e.parsed.isSceneRig && !e.parsed.isVatpak;
      });
    }

    var useTaggedFlow = allTagged.length > 0;
    var taggedEnters = [];
    var taggedExits = [];
    var taggedByLane = {};

    // Phase sequence order for sorting
    var PHASE_ORDER = { enter: 0, transition_in: 1, idle: 2, transition_out: 3, exit: 4 };

    if (useTaggedFlow) {
      // Shared standing enter/exit (typically no gender/actorCount tag)
      taggedEnters = allTagged.filter(function(e) { return e.parsed.phase === 'enter'; });
      taggedExits = allTagged.filter(function(e) { return e.parsed.phase === 'exit'; });

      // All per-actor entries: transition_in, idle, transition_out, PLUS any other phase
      var perActor = allTagged.filter(function(e) {
        return e.parsed.phase !== 'enter' && e.parsed.phase !== 'exit';
      });

      for (var entry of perActor) {
        var ac = entry.parsed.actorCount || 1;
        var g = entry.parsed.gender || 'default';
        var laneKey = ac + '_' + g;
        if (!taggedByLane[laneKey]) taggedByLane[laneKey] = { actorCount: ac, gender: g, trIn: [], idle: [], trOut: [], other: [] };
        var ph = entry.parsed.phase;
        if (!ph) {
          ph = _detectPhase({ raw: entry.asset || '', _phase: null, behaviorTags: entry.parsed });
        }
        if (ph === 'transition_in') taggedByLane[laneKey].trIn.push(entry);
        else if (ph === 'idle') taggedByLane[laneKey].idle.push(entry);
        else if (ph === 'transition_out') taggedByLane[laneKey].trOut.push(entry);
        else if (ph === 'enter') taggedEnters.push(entry);
        else if (ph === 'exit') taggedExits.push(entry);
        else taggedByLane[laneKey].other.push(entry);
      }
    }

    if (!useTaggedFlow && enters.length === 0 && transitionsIn.length === 0 && idles.length === 0 && transitionsOut.length === 0 && exits.length === 0) {
      showToast('No animations found for ' + (ark.behaviorName || ark.name) + '. Try connecting to UE to fetch behavior data.', 'warn');
      return;
    }

    var newClips = [];
    var clipCounter = 0;

    var PHASE_LABEL_MAP = { enter: 'Enter', exit: 'Exit', transition_in: 'Transition In', transition_out: 'Transition Out', idle: 'Idle' };

    function makeClip(anmOrEntry, phase, slotIdx, genderLabel) {
      var isTaggedEntry = anmOrEntry.parsed !== undefined && anmOrEntry.asset !== undefined;
      var anm = isTaggedEntry ? {
        raw: anmOrEntry.asset,
        label: PHASE_LABEL_MAP[phase] || phase,
        uePath: anmOrEntry.path || null,
        filePath: null,
        slot: phase,
        isTransition: phase !== 'idle',
        _phase: phase,
        behaviorTags: anmOrEntry.parsed,
        behaviorTagsRaw: anmOrEntry.tags,
      } : Object.assign({}, anmOrEntry, { _phase: phase });

      var clip = buildSequenceClipObject(anm, ark);
      clip.clipId = Date.now() + Math.random() + clipCounter;
      clip.characterSlot = slotIdx;
      clip.characterLabel = genderLabel || clip.characterLabel;
      if (phase === 'enter' || phase === 'exit') clip.isSharedTransition = true;
      if (anm.behaviorTags) {
        clip.arkTags = Object.assign({}, clip.arkTags, {
          actorCount: anm.behaviorTags.actorCount,
          gender: anm.behaviorTags.gender === 'F' ? 'Female' : anm.behaviorTags.gender === 'M' ? 'Male' : clip.arkTags.gender,
        });
      }
      clipCounter++;
      return clip;
    }

    if (useTaggedFlow) {
      var laneKeys = Object.keys(taggedByLane).sort();
      if (laneKeys.length === 0) {
        taggedEnters.forEach(function(e) { newClips.push(makeClip(e, 'enter', 0, 'Shared')); });
        taggedExits.forEach(function(e) { newClips.push(makeClip(e, 'exit', 0, 'Shared')); });
      } else {
        var anyLaneHasTrOut = laneKeys.some(function(k) { return taggedByLane[k].trOut.length > 0; });
        var anyLaneHasExit = taggedExits.length > 0;

        laneKeys.forEach(function(lk, laneIdx) {
          var lane = taggedByLane[lk];
          var actorNum = laneIdx + 1;
          var gLabel = lane.gender === 'F' ? 'Female Actor ' + actorNum
            : lane.gender === 'M' ? 'Male Actor ' + actorNum
            : 'Actor ' + actorNum;

          var pickEnter = taggedEnters.length > 0 ? (taggedEnters.find(function(e) { return /_F_anm|_Forward/i.test(e.asset); }) || taggedEnters[0]) : null;
          if (pickEnter) newClips.push(makeClip(pickEnter, 'enter', laneIdx, gLabel));

          lane.trIn.forEach(function(e) { newClips.push(makeClip(e, 'transition_in', laneIdx, gLabel)); });

          lane.idle.forEach(function(e) { newClips.push(makeClip(e, 'idle', laneIdx, gLabel)); });

          lane.other.forEach(function(e) {
            var otherPhase = e.parsed.phase || 'other';
            newClips.push(makeClip(e, otherPhase, laneIdx, gLabel));
          });

          if (lane.trOut.length > 0) {
            lane.trOut.forEach(function(e) { newClips.push(makeClip(e, 'transition_out', laneIdx, gLabel)); });
          } else if (!anyLaneHasTrOut && transitionsOut.length > 0) {
            transitionsOut.forEach(function(a) { newClips.push(makeClip(a, 'transition_out', laneIdx, gLabel)); });
          }

          if (anyLaneHasExit) {
            var pickExit = taggedExits.find(function(e) { return /_F_anm|_Forward/i.test(e.asset); }) || taggedExits[0];
            if (pickExit) newClips.push(makeClip(pickExit, 'exit', laneIdx, gLabel));
          } else if (exits.length > 0) {
            exits.forEach(function(a) { newClips.push(makeClip(a, 'exit', laneIdx, gLabel)); });
          }
        });
      }
    } else {
      // Fallback: use resolveParentTransitions 5-bucket output
      var allAnims = [];
      enters.forEach(function(a) { allAnims.push(Object.assign({}, a, { _phase: 'enter' })); });
      transitionsIn.forEach(function(a) { allAnims.push(Object.assign({}, a, { _phase: 'transition_in' })); });
      idles.forEach(function(a) {
        var detectedPhase = _detectPhase(a);
        allAnims.push(Object.assign({}, a, { _phase: detectedPhase }));
      });
      transitionsOut.forEach(function(a) { allAnims.push(Object.assign({}, a, { _phase: 'transition_out' })); });
      exits.forEach(function(a) { allAnims.push(Object.assign({}, a, { _phase: 'exit' })); });

      var byActor = groupAnimsByActor(allAnims);
      Object.keys(byActor).sort().forEach(function(actorKey) {
        var actorAnims = byActor[actorKey];
        actorAnims.sort(function(a, b) { return (PHASE_ORDER[a._phase] != null ? PHASE_ORDER[a._phase] : 2.5) - (PHASE_ORDER[b._phase] != null ? PHASE_ORDER[b._phase] : 2.5); });
        actorAnims.forEach(function(anm) {
          newClips.push(makeClip(anm, anm._phase, parseInt(actorKey, 10) || 0));
        });
      });
    }

    // Resolve socket layout — validate behavior's layout matches the ARK's station type
    var sl = null;
    if (linkedBeh && linkedBeh.socketLayout) {
      var behSlName = linkedBeh.socketLayout.split('/').pop().toLowerCase();
      var arkSt = ((ark.parsed || {}).stationType || '').toLowerCase();
      // Only trust the behavior's socket layout if it matches the ARK's station type
      if (!arkSt || behSlName.includes(arkSt)) {
        sl = { path: linkedBeh.socketLayout, name: linkedBeh.socketLayout.split('/').pop() };
      }
    }
    if (!sl) sl = _resolveSocketLayoutForArk(ark);
    if (sl) setSequenceSocketLayout(sl);

    setSequence(function(prev) { return [...prev, ...newClips]; });
    var laneCount = useTaggedFlow ? Object.keys(taggedByLane).length : 1;
    var phaseSummary = [];
    if (useTaggedFlow) {
      if (taggedEnters.length) phaseSummary.push(taggedEnters.length + ' enter');
      var trInCount = 0, idleCount = 0, trOutCount = 0, otherCount = 0;
      Object.values(taggedByLane).forEach(function(l) { trInCount += l.trIn.length; idleCount += l.idle.length; trOutCount += l.trOut.length; otherCount += (l.other || []).length; });
      if (trInCount) phaseSummary.push(trInCount + ' tr-in');
      if (idleCount) phaseSummary.push(idleCount + ' idle');
      if (otherCount) phaseSummary.push(otherCount + ' other');
      if (trOutCount) phaseSummary.push(trOutCount + ' tr-out');
      if (taggedExits.length) phaseSummary.push(taggedExits.length + ' exit');
    } else {
      if (enters.length) phaseSummary.push(enters.length + ' enter');
      if (transitionsIn.length) phaseSummary.push(transitionsIn.length + ' tr-in');
      if (idles.length) phaseSummary.push(idles.length + ' idle');
      if (transitionsOut.length) phaseSummary.push(transitionsOut.length + ' tr-out');
      if (exits.length) phaseSummary.push(exits.length + ' exit');
    }
    showToast('Added ' + newClips.length + ' clip' + (newClips.length !== 1 ? 's' : '') + ' (' + phaseSummary.join(', ') + ') across ' + Math.max(1, laneCount) + ' lane' + (laneCount > 1 ? 's' : '') + '.', 'ok');
    setTab('sequence');
  }

  // -------------------------------------------------------------------------
  // 3D Viewer: send animation to the viewer via GLB export
  // -------------------------------------------------------------------------
  // Given a propType string (e.g. "Stairs", "Bench", "CHR_Violet"), find the
  // best matching prop in the loaded props list using keyword overlap scoring.
  // Returns the best match or null.
  function findPropForType(propType) {
    if (!propType || !props.length) return null;
    // First check the user-configured exact map
    try {
      var map = JSON.parse(config.propTypeMap || '{}');
      var exactPath = map[propType];
      if (exactPath) {
        // Find a loaded prop whose path starts with or equals the mapped path
        var exact = props.find(function(p) {
          return p.path && (p.path === exactPath || p.path.startsWith(exactPath));
        });
        if (exact) return exact;
      }
    } catch {}
    // Fuzzy: break propType into keywords and score each prop name
    var keywords = propType.toLowerCase()
      .replace(/[_\s]+/g, ' ').trim().split(' ')
      .filter(function(w) { return w.length > 2; });
    var best = null, bestScore = 0;
    props.forEach(function(p) {
      // Strip SM_ / SK_ prefix for matching
      var pname = p.name.toLowerCase().replace(/^(sm_|sk_|s_)/, '').replace(/[_\s]+/g, ' ');
      var score = keywords.reduce(function(acc, kw) {
        return acc + (pname.includes(kw) ? 2 : 0);
      }, 0);
      // Bonus: prop name includes the full propType string
      if (pname.includes(propType.toLowerCase().replace(/[_\s]+/g, ' '))) score += 3;
      if (score > bestScore) { bestScore = score; best = p; }
    });
    return bestScore > 0 ? best : null;
  }

  // Auto-load a prop matching the ARK's propType into the 3D viewer.
  // Runs after the animation is loaded so the user sees things appear progressively.
  async function autoLoadPropForArk(ark) {
    var propType = ark && ark.propType;
    if (!propType || ueStatus !== 'connected') return;
    // Fetch props list if not yet loaded
    var propList = props;
    if (!propList.length) {
      try {
        var paths = (config.propSearchPaths || CONFIG_DEFAULTS.propSearchPaths)
          .split(',').map(function(p) { return p.trim(); }).filter(Boolean);
        propList = filterRealProps(await bridgeRef.current.listStationProps(paths));
        setProps(propList);
      } catch { return; }
    }
    if (!propList.length) return;
    // Re-run finder with the fresh list (closure may be stale), filter sockets first
    propList = filterRealProps(propList);
    if (!propList.length) return;
    var keywords = propType.toLowerCase().replace(/[_\s]+/g, ' ').trim().split(' ').filter(function(w) { return w.length > 2; });
    var best = null, bestScore = 0;
    propList.forEach(function(p) {
      var pname = p.name.toLowerCase().replace(/^(sm_|sk_|s_)/, '').replace(/[_\s]+/g, ' ');
      var score = keywords.reduce(function(acc, kw) { return acc + (pname.includes(kw) ? 2 : 0); }, 0);
      if (pname.includes(propType.toLowerCase().replace(/[_\s]+/g, ' '))) score += 3;
      if (score > bestScore) { bestScore = score; best = p; }
    });
    if (!best) return;
    // Export and load the matched prop
    try {
      setViewerGlbProgress('Auto-loading prop: ' + best.name + '…');
      var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
      var propOut = await exportOneLayer(best.path.split('.')[0], cacheDir, false, 'Prop');
      if (!propOut) return;
      var buf = await readGlbAsArrayBuffer(propOut);
      var propId = 'prop_auto_' + Date.now();
      viewerSend({ type: 'LOAD_PROP', id: propId, name: best.name, arrayBuffer: buf });
      setViewerProps3d(function(prev) {
        var filtered = prev.filter(function(p) { return !p.id.startsWith('prop_auto_'); });
        return [...filtered, { id: propId, name: best.name + ' (auto)', path: propOut }];
      });
      showToast('Auto-loaded prop: ' + best.name, 'ok');
    } catch (e) {
      console.warn('[AutoProp] failed:', e.message);
    } finally {
      setViewerGlbProgress('');
    }
  }

  // -------------------------------------------------------------------------
  async function handleSendTo3DViewer(anm, ark) {
    var uePath = anm.uePath || null;
    if (!uePath) {
      showToast('No UE path for ' + anm.raw + '. Connect UE and resolve parentage first.', 'warn');
      return;
    }
    var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
    setTab('viewer');
    setViewerGlbExporting(true);
    setViewerGlbProgress('Exporting ' + anm.raw + '…');
    try {
      var animOut = await exportOneLayer(uePath, cacheDir, false, anm.raw);
      if (!animOut) throw new Error('Export failed');
      setViewerGlbProgress('Loading animation…');
      var buf = await readGlbAsArrayBuffer(animOut);
      var animId = 'anim_' + Date.now();
      var slot = anm.slot || anm.label || '';
      viewerSend({ type: 'LOAD_ANIMATION', id: animId, name: anm.raw, arrayBuffer: buf, slot: slot });
      setViewerAnims(function(prev) { return [...prev, { id: animId, name: anm.raw, path: animOut, slot: slot, duration: 0 }]; });
      showToast('Animation sent to 3D Viewer: ' + anm.raw, 'ok');
      // Auto-load the matching prop in the background (non-blocking)
      autoLoadPropForArk(ark);
    } catch (e) {
      showToast('GLB export failed: ' + e.message, 'warn');
    } finally {
      setViewerGlbExporting(false);
      setViewerGlbProgress('');
    }
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------
  function buildExportSettings(ark, anm) {
    var res = (config.exportResolution || '1920x1080').split('x');
    return {
      outputFolder: config.videoExportsPath || '',
      width: parseInt(res[0], 10) || 1920,
      height: parseInt(res[1], 10) || 1080,
      // Auto-pick male or female skeleton based on the animation being exported
      skeletonPath: resolveSkeletonPath(config, ark, anm),
      filenamePattern: config.filenamePattern || '{AnimName}',
      bgColor: '#000000',
      camera: 'auto',
    };
  }

  function handleExportAnm(anm, ark) {
    var mgr = exportMgrRef.current; if (!mgr) return;
    var found = ueAssets.find(function(a) { return a.name === anm.raw || a.path?.includes(anm.raw); });
    var enriched = { ...ark, id: ark.name + '__' + anm.raw, name: anm.raw };
    // Prefer ueAssets match, fall back to the path already embedded in the connection
    enriched.uePath = found?.path || anm.uePath || null;
    mgr.enqueue([enriched], buildExportSettings(ark, anm));
    mgr.startQueue();
    setTab('export');
  }

  function handleExportAllRootAnims(ark) {
    var mgr = exportMgrRef.current; if (!mgr) return;
    if ((ark.nonParentedAnims || []).length === 0) {
      showToast('No animations loaded for ' + (ark.behaviorName || ark.name) + '. Click 🔍 UE Debug → "ARK property inspection" to identify the connection field name.', 'warn');
      return;
    }
    // Each anm gets its own export settings so skeleton is resolved per-animation
    var jobs = ark.nonParentedAnims.map(function(anm) {
      var found = ueAssets.find(function(a) { return a.name === anm.raw || a.path?.includes(anm.raw); });
      var e = { ...ark, id: ark.name + '__' + anm.raw, name: anm.raw };
      // Prefer ueAssets match, fall back to the path already embedded in the connection
      e.uePath = found?.path || anm.uePath || null;
      e._exportSettings = buildExportSettings(ark, anm);
      return e;
    });
    // Use per-job settings if available, otherwise group-level
    var groupSettings = buildExportSettings(ark, null);
    mgr.enqueue(jobs, groupSettings);
    mgr.startQueue();
    setTab('export');
  }

  // -------------------------------------------------------------------------
  // Expand/collapse ARK groups
  // -------------------------------------------------------------------------
  function toggleArkExpand(arkId) {
    setExpandedArkIds(function(prev) {
      var next = new Set(prev);
      if (next.has(arkId)) next.delete(arkId); else next.add(arkId);
      return next;
    });
  }

  function expandAll() {
    setExpandedArkIds(new Set((scanResult?.arks || []).map(function(a) { return a.id; })));
  }
  function collapseAll() { setExpandedArkIds(new Set()); }

  // -------------------------------------------------------------------------
  // Filtered ARK list
  // -------------------------------------------------------------------------
  var filteredArks = useMemo(function() {
    if (!scanResult) return [];
    var q = searchText.trim().toLowerCase();
    // Only enforce "root only" filter when at least one ARK HAS root anims —
    // otherwise the filter would hide every ARK and the catalog looks empty.
    var anyHasRoot = filterNonParentedOnly && scanResult.arks.some(function(a) { return (a.nonParentedAnims || []).length > 0; });
    return scanResult.arks.filter(function(a) {
      if (filterCategory && a.category !== filterCategory) return false;
      if (filterSitType && (a.stationType || a.sitType) !== filterSitType) return false;
      if (filterSlot && a.slotConfig !== filterSlot) return false;
      if (filterProp && a.propType !== filterProp) return false;
      if (!filterStaging && a.isStaging) return false;
      if (q) {
        var haystack = (a.name + ' ' + (a.behaviorName || '') + ' ' +
          (a.propType || '') + ' ' + (a.stationType || '') + ' ' +
          (a.characterTag || '')).toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (anyHasRoot && (a.nonParentedAnims || []).length === 0) return false;
      return true;
    });
  }, [scanResult, searchText, filterCategory, filterSitType, filterSlot, filterProp, filterStaging, filterNonParentedOnly]);

  var categories = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.category; }))].filter(Boolean).sort();
  }, [scanResult]);

  var sitTypes = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.stationType || a.sitType; }))].filter(Boolean).sort();
  }, [scanResult]);
  var slotConfigs = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.slotConfig; }))].filter(Boolean).sort();
  }, [scanResult]);
  var propTypes = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.propType; }))].filter(Boolean).sort();
  }, [scanResult]);

  // Total counts
  var totalNonParented = useMemo(function() {
    if (!scanResult) return 0;
    return scanResult.arks.reduce(function(s, a) { return s + (a.nonParentedAnims || []).length; }, 0);
  }, [scanResult]);

  var exportStats = exportMgrRef.current ? exportMgrRef.current.getStats() : { total: 0, done: 0, pct: 0, running: 0, queued: 0, failed: 0 };

  var sequenceLanes = useMemo(function() {
    var lanes = {};
    sequence.forEach(function(clip) {
      var slot = clip.characterSlot != null && clip.characterSlot !== '' ? Number(clip.characterSlot) : 0;
      if (isNaN(slot)) slot = 0;
      if (!lanes[slot]) lanes[slot] = { label: clip.characterLabel || ('Actor ' + (slot + 1)), clips: [] };
      lanes[slot].clips.push(clip);
    });
    return lanes;
  }, [sequence]);
  var laneKeys = Object.keys(sequenceLanes).sort(function(a, b) { return parseInt(a, 10) - parseInt(b, 10); });
  var isMultiLane = laneKeys.length > 1;

  // -------------------------------------------------------------------------
  // Sequence drag (pointer events — chess pattern, no setPointerCapture)
  // -------------------------------------------------------------------------
  var seqContainerRef = useRef(null);

  function handleSeqDragStart(e, index) {
    if (dragRef.current.active) return;
    e.preventDefault();
    dragRef.current = { active: true, fromIndex: index, toIndex: index };
    setDragFrom(index);
    setDragOver(-1);

    function onMove(ev) {
      if (!dragRef.current.active) return;
      var container = seqContainerRef.current;
      if (!container) return;
      var cards = container.querySelectorAll('[data-seq-card]');
      if (!cards.length) return;
      var px = ev.clientX;
      var bestIdx = dragRef.current.fromIndex;
      for (var ci = 0; ci < cards.length; ci++) {
        var rect = cards[ci].getBoundingClientRect();
        var mid = rect.left + rect.width / 2;
        if (px < mid) { bestIdx = ci; break; }
        bestIdx = ci + 1;
      }
      if (bestIdx > sequence.length) bestIdx = sequence.length;
      var from = dragRef.current.fromIndex;
      if (bestIdx === from || bestIdx === from + 1) bestIdx = from;
      dragRef.current.toIndex = bestIdx;
      setDragOver(bestIdx);
    }
    function onUp() {
      var from = dragRef.current.fromIndex;
      var to = dragRef.current.toIndex;
      if (from >= 0 && to >= 0 && from !== to) {
        setSequence(function(prev) {
          var next = prev.slice();
          var item = next.splice(from, 1)[0];
          var insertAt = to > from ? to - 1 : to;
          next.splice(insertAt, 0, item);
          return next;
        });
      }
      dragRef.current = { active: false, fromIndex: -1, toIndex: -1 };
      setDragFrom(-1);
      setDragOver(-1);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    }
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function handleSeqDragHover() {
    // Hover detection now handled by global pointermove in handleSeqDragStart
  }

  function handlePlaySequence() {
    var clips = sequence.filter(function(c) { return c.videoPath; });
    if (!clips.length) {
      showToast('No video exports matched. Export MP4s first, then preview the sequence.', 'warn');
      return;
    }
    setSeqClips(clips);
    setSeqCurrentClip(clips[0]);
    seqIndexRef.current = 0;
    setSeqPlaying(true);
    setPreviewVideoSrc(convertFileSrc(clips[0].videoPath));
    setPreviewTitle('1/' + clips.length + ' — ' + (clips[0].animLabel || clips[0].animRaw));
  }

  function handleSeqEnded() {
    var next = seqIndexRef.current + 1;
    setSeqClips(function(prev) {
      if (next < prev.length) {
        seqIndexRef.current = next;
        setSeqCurrentClip(prev[next]);
        setPreviewVideoSrc(convertFileSrc(prev[next].videoPath));
        setPreviewTitle((next + 1) + '/' + prev.length + ' — ' + (prev[next].animLabel || prev[next].animRaw));
        return prev;
      }
      setSeqPlaying(false);
      setSeqCurrentClip(null);
      setPreviewVideoSrc(null);
      return [];
    });
  }

  // Play the sequence live in UE viewport, chaining clips with duration-based delays.
  // Uses clip.uePath (from ARK connection data) — no MP4 exports required.
  var ueSeqTimersRef = useRef([]);

  function handlePlayInUESequence() {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) { showToast('Connect UE first.', 'warn'); return; }
    var clips = sequence.filter(function(c) { return c.uePath; });
    if (!clips.length) { showToast('No clips have a UE asset path. Scan from UE first.', 'warn'); return; }

    // Cancel any running sequence
    ueSeqTimersRef.current.forEach(clearTimeout);
    ueSeqTimersRef.current = [];

    var delay = 0;
    clips.forEach(function(clip, i) {
      var skel = resolveSkeletonPath(config, clip, clip);
      var dur = clip.durationMs || 4000; // use fetched duration or default 4s
      var t = setTimeout(function() {
        bridge.playAnimationInUE(clip.uePath, skel);
        showToast((i + 1) + '/' + clips.length + ' ▶ ' + (clip.animLabel || clip.animRaw), 'info');
      }, delay);
      ueSeqTimersRef.current.push(t);
      delay += dur + 200; // 200ms gap between clips
    });
    showToast('UE sequence started — ' + clips.length + ' clips, ~' + Math.round(delay / 1000) + 's total', 'ok');
  }

  function handleStopUESequence() {
    ueSeqTimersRef.current.forEach(clearTimeout);
    ueSeqTimersRef.current = [];
    var bridge = bridgeRef.current;
    if (bridge && bridge.isConnected) bridge.stopAnimationInUE();
    showToast('UE sequence stopped.', 'info');
  }

  async function handleSendSequenceToViewer() {
    var bridge = bridgeRef.current;
    if (!bridge) { showToast('UE bridge not ready.', 'warn'); return; }
    var clipsWithPath = sequence.filter(function(c) { return c.uePath; });
    if (!clipsWithPath.length) { showToast('No clips with UE paths.', 'warn'); return; }

    // Switch to viewer tab FIRST so the iframe mounts and can receive messages
    setTab('viewer');
    setViewerGlbExporting(true);

    // Wait for the iframe to mount and become ready (up to 3s)
    for (var _wait = 0; _wait < 30 && !viewerMsgRef.current; _wait++) {
      await new Promise(function(r) { setTimeout(r, 100); });
    }
    if (!viewerMsgRef.current) {
      showToast('3D Viewer failed to initialize. Try again.', 'warn');
      setViewerGlbExporting(false);
      return;
    }

    var bySlot = {};
    clipsWithPath.forEach(function(c) {
      var s = c.characterSlot != null && c.characterSlot !== '' ? Number(c.characterSlot) : 0;
      if (isNaN(s)) s = 0;
      if (!bySlot[s]) bySlot[s] = [];
      bySlot[s].push(c);
    });
    var slotKeys = Object.keys(bySlot).sort(function(a, b) { return parseInt(a, 10) - parseInt(b, 10); });
    var multi = slotKeys.length > 1;
    var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
    var loaded = 0;
    var newAnims = [];
    try {
      if (multi) {
        for (var si = 0; si < slotKeys.length; si++) {
          var sk = slotKeys[si];
          var slotNum = parseInt(sk, 10);
          if (isNaN(slotNum)) slotNum = 0;
          var slotClips = bySlot[sk];
          var first = slotClips[0];
          var skelPath = resolveSkeletonPath(config, first, first);
          var cleanSkel = skelPath.split('.')[0];
          setViewerGlbProgress('Character slot ' + slotNum + '…');
          var charOut = await exportOneLayer(cleanSkel, cacheDir, true, 'Slot ' + slotNum);
          if (!charOut) {
            showToast('Character export failed for slot ' + slotNum + ' — check skeleton paths in Settings.', 'warn');
            continue;
          }
          var charBuf = await readGlbAsArrayBuffer(charOut);
          viewerSend({ type: 'LOAD_CHARACTER_SLOT', slotId: slotNum, name: 'Slot ' + slotNum, arrayBuffer: charBuf, format: 'glb' });
          setViewerSlotCharPaths(function(prev) { var n = Object.assign({}, prev); n[slotNum] = charOut; return n; });
          if (!viewerCharacter) setViewerCharacter({ name: slotKeys.length + ' characters (multi-slot)', path: charOut });
          for (var ci = 0; ci < slotClips.length; ci++) {
            var clip = slotClips[ci];
            setViewerGlbProgress('Slot ' + slotNum + ' anim ' + (ci + 1) + '/' + slotClips.length + '…');
            var animOut = await exportOneLayer(clip.uePath, cacheDir, false, 'Slot ' + slotNum + ' anim ' + (ci + 1));
            if (!animOut) continue;
            var buf = await readGlbAsArrayBuffer(animOut);
            var animId = 'anim_seq_' + clip.clipId + '_s' + slotNum;
            viewerSend({ type: 'LOAD_ANIMATION_SLOT', slotId: slotNum, id: animId, name: clip.animRaw || clip.animLabel, arrayBuffer: buf });
            newAnims.push({ id: animId, name: clip.animRaw || clip.animLabel, path: animOut, slot: clip.animLabel || '', duration: 0, characterSlot: slotNum });
            loaded++;
          }
        }
        viewerSend({ type: 'SET_HOLODECK', enabled: true });
        if (sequenceSocketLayout && sequenceSocketLayout.path && bridge) {
          try {
            console.log('[SocketPipeline] Multi-slot: reading layout from UE:', sequenceSocketLayout.path);
            var socketData = await bridge.readSocketLayout(sequenceSocketLayout.path);
            console.log('[SocketPipeline] readSocketLayout result:', JSON.stringify(socketData, null, 2));
            var socketsToApply = (socketData && socketData.sockets && socketData.sockets.length > 0)
              ? socketData.sockets
              : _generateFallbackSockets(socketData ? socketData.metadata : null, slotKeys.length);
            var sockSource = (socketData && socketData.sockets && socketData.sockets.length > 0) ? 'ue-native' : 'fallback-generated';
            console.log('[SocketPipeline] Sending', socketsToApply.length, 'sockets to viewer (source:', sockSource + ')');
            socketsToApply.forEach(function(s, i) {
              console.log('[SocketPipeline]   [' + i + '] pos=(' + (s.position ? s.position.x : 0) + ',' + (s.position ? s.position.y : 0) + ',' + (s.position ? s.position.z : 0) + ') rot=' + JSON.stringify(s.rotation));
            });
            setSocketDebugData({ sockets: socketsToApply, metadata: socketData ? socketData.metadata : {}, debug: socketData ? socketData.debug : [], source: sockSource, assetType: socketData ? socketData.assetType : null, error: null, appliedCount: null });
            if (socketsToApply.length > 0) {
              viewerSend({ type: 'SET_SOCKET_LAYOUT', sockets: socketsToApply });
            }
          } catch (slErr) {
            console.warn('[SocketPipeline] Socket layout read failed, using generated fallback:', slErr);
            var fallbackSockets = _generateFallbackSockets(null, slotKeys.length);
            setSocketDebugData({ sockets: fallbackSockets, metadata: {}, debug: [], source: 'fallback-on-error', error: String(slErr.message || slErr), appliedCount: null });
            if (fallbackSockets.length > 0) viewerSend({ type: 'SET_SOCKET_LAYOUT', sockets: fallbackSockets });
          }
        } else if (slotKeys.length > 1) {
          var autoSockets = _generateFallbackSockets(null, slotKeys.length);
          console.log('[SocketPipeline] No layout selected, auto-spacing ' + slotKeys.length + ' slots');
          setSocketDebugData({ sockets: autoSockets, metadata: {}, debug: [], source: 'auto-spacing', error: null, appliedCount: null });
          viewerSend({ type: 'SET_SOCKET_LAYOUT', sockets: autoSockets });
        } else {
          console.log('[SocketPipeline] Single slot, no socket layout selected — no positioning');
        }
        viewerSend({ type: 'PLAY_ALL_SLOTS' });
      } else {
        // Single-slot: export character model first, then animations
        var firstClip = clipsWithPath[0];
        var singleSkel = resolveSkeletonPath(config, firstClip, firstClip);
        var cleanSingleSkel = singleSkel.split('.')[0];
        setViewerGlbProgress('Exporting character…');
        var singleCharOut = await exportOneLayer(cleanSingleSkel, cacheDir, true, 'Character');
        if (singleCharOut) {
          var singleCharBuf = await readGlbAsArrayBuffer(singleCharOut);
          viewerSend({ type: 'LOAD_CHARACTER', arrayBuffer: singleCharBuf, format: 'glb' });
          setViewerCharacter({ name: 'Sequence Character', path: singleCharOut });
        }

        for (var i = 0; i < clipsWithPath.length; i++) {
          var clip1 = clipsWithPath[i];
          setViewerGlbProgress('Exporting ' + (i + 1) + '/' + clipsWithPath.length + '…');
          var animOut1 = await exportOneLayer(clip1.uePath, cacheDir, false, 'Anim ' + (i + 1));
          if (!animOut1) continue;
          var buf1 = await readGlbAsArrayBuffer(animOut1);
          var animId1 = 'anim_seq_' + clip1.clipId;
          viewerSend({ type: 'LOAD_ANIMATION', id: animId1, name: clip1.animRaw || clip1.animLabel, arrayBuffer: buf1, slot: clip1.animLabel || '' });
          newAnims.push({ id: animId1, name: clip1.animRaw || clip1.animLabel, path: animOut1, slot: clip1.animLabel || '', duration: 0 });
          loaded++;
        }
        viewerSend({ type: 'SET_HOLODECK', enabled: true });
        if (sequenceSocketLayout && sequenceSocketLayout.path && bridge) {
          try {
            console.log('[SocketPipeline] Single-slot: reading layout from UE:', sequenceSocketLayout.path);
            var singleSocketData = await bridge.readSocketLayout(sequenceSocketLayout.path);
            console.log('[SocketPipeline] Single-slot readSocketLayout result:', JSON.stringify(singleSocketData, null, 2));
            var singleSockets = (singleSocketData && singleSocketData.sockets && singleSocketData.sockets.length > 0)
              ? singleSocketData.sockets
              : _generateFallbackSockets(singleSocketData ? singleSocketData.metadata : null, 1);
            var singleSockSource = (singleSocketData && singleSocketData.sockets && singleSocketData.sockets.length > 0) ? 'ue-native' : 'fallback-generated';
            console.log('[SocketPipeline] Single-slot: sending', singleSockets.length, 'sockets (source:', singleSockSource + ')');
            singleSockets.forEach(function(s, i) {
              console.log('[SocketPipeline]   [' + i + '] pos=(' + (s.position ? s.position.x : 0) + ',' + (s.position ? s.position.y : 0) + ',' + (s.position ? s.position.z : 0) + ') rot=' + JSON.stringify(s.rotation));
            });
            setSocketDebugData({ sockets: singleSockets, metadata: singleSocketData ? singleSocketData.metadata : {}, debug: singleSocketData ? singleSocketData.debug : [], source: singleSockSource, error: null, appliedCount: null });
            if (singleSockets.length > 0) {
              viewerSend({ type: 'SET_SOCKET_LAYOUT', sockets: singleSockets });
            }
          } catch (slErr2) {
            console.warn('[SocketPipeline] Socket layout read failed (single-slot):', slErr2);
            setSocketDebugData({ sockets: [], metadata: {}, debug: [], source: null, error: String(slErr2.message || slErr2), appliedCount: null });
          }
        }
        viewerSend({ type: 'PLAY' });
      }
      if (newAnims.length) {
        setViewerAnims(function(prev) { return [...prev, ...newAnims]; });
      }
      if (loaded > 0) {
        showToast('Sent ' + loaded + ' animation' + (loaded !== 1 ? 's' : '') + ' to 3D Viewer' + (multi ? ' (multi-slot)' : ''), 'ok');
      } else {
        showToast('No animations could be exported. Check UE connection.', 'warn');
      }
    } catch (e) {
      console.error('[Viewer] Seq send failed', e);
      showToast('Send failed: ' + (e.message || e), 'warn');
    } finally {
      setViewerGlbExporting(false);
      setViewerGlbProgress('');
    }
  }

  function handleSortBySlot() {
    var order = { TrIn: 0, Entry: 1, Idle: 2, TrOut: 3, Exit: 4 };
    setSequence(function(prev) {
      return [...prev].sort(function(a, b) {
        var la = a.animLabel || ''; var lb = b.animLabel || '';
        var ka = Object.keys(order).find(function(k) { return la.includes(k); });
        var kb = Object.keys(order).find(function(k) { return lb.includes(k); });
        return (order[ka] ?? 99) - (order[kb] ?? 99);
      });
    });
  }

  // Filter out socket-only placeholder meshes — they have no renderable geometry.
  function filterRealProps(list) {
    return (list || []).filter(function(p) {
      // Blueprint Class assets are always real props — pass them through unchanged
      if (p.isBlueprint) return true;
      var n = (p.name || '').toLowerCase();
      return !n.endsWith('socketsonly') && !n.endsWith('_sockets') &&
             !n.endsWith('_socket')     && !n.includes('socketonly') &&
             !n.endsWith('_root')       && !n.endsWith('_pivot')     &&
             !n.endsWith('_attach');
    });
  }

  function handleFetchProps() {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) {
      showToast('Connect UE first to browse props.', 'warn');
      return;
    }
    var paths = (config.propSearchPaths || CONFIG_DEFAULTS.propSearchPaths)
      .split(',').map(function(p) { return p.trim(); }).filter(Boolean);
    bridge.listStationProps(paths).then(function(result) {
      var filtered = filterRealProps(result);
      setProps(filtered);
      if (!filtered.length) showToast('No props with geometry found. Check Prop Search Paths in Settings.', 'warn');
    }).catch(function(err) {
      showToast('Prop scan failed: ' + (err.message || err), 'error');
    });
  }

  function handleAssignProp(clipId, propPath, propNameVal, propMeta) {
    // Special case: assigning a prop to the 3D viewer directly (not a sequence clip)
    if (clipId === '__viewer_prop__') {
      setShowPropPicker(false);
      setPendingClipId(null);
      var cacheDir = config.glbCachePath || CONFIG_DEFAULTS.glbCachePath;
      setViewerGlbExporting(true);
      setViewerGlbProgress('Exporting prop GLB…');
      var isBlueprint = propMeta && propMeta.isBlueprint;
      var exportPromise = isBlueprint
        ? bridgeRef.current.exportBlueprintGlb(
            (propMeta.blueprintPath || propPath).split('.')[0], cacheDir)
        : bridgeRef.current.exportGlb([propPath.split('.')[0]], cacheDir);
      exportPromise.then(function(result) {
        var exp = result && result.exports && result.exports[0];
        if (!exp || !exp.ok) throw new Error(exp ? (exp.error || 'Export failed') : 'No result');
        setViewerGlbProgress('Loading prop…');
        return readGlbAsArrayBuffer(exp.out).then(function(buf) {
          var propId = 'prop_' + Date.now();
          viewerSend({ type: 'LOAD_PROP', id: propId, name: propNameVal, arrayBuffer: buf });
          setViewerProps3d(function(prev) { return [...prev, { id: propId, name: propNameVal, path: exp.out }]; });
          showToast('Prop added to 3D Viewer: ' + propNameVal, 'ok');
        });
      }).catch(function(e) {
        showToast('Prop GLB export failed: ' + e.message, 'warn');
      }).finally(function() {
        setViewerGlbExporting(false);
        setViewerGlbProgress('');
      });
      return;
    }

    setSequence(function(prev) {
      return prev.map(function(c) {
        if (c.clipId !== clipId) return c;
        var hasOverlay = !!c.propOverlay;
        return {
          ...c,
          propPath,
          propName: propNameVal,
          propOverlay: hasOverlay ? c.propOverlay : { x: 0.1, y: 0.1, w: 0.3, h: 0.4, rotation: 0 },
        };
      });
    });
    setShowPropPicker(false);
    setPendingClipId(null);
  }

  function handleRemoveProp(clipId) {
    setSequence(function(prev) {
      return prev.map(function(c) {
        if (c.clipId !== clipId) return c;
        var n = { ...c }; delete n.propPath; delete n.propName; delete n.propOverlay; return n;
      });
    });
  }

  function handlePropOverlayChange(clipId, overlay) {
    setSequence(function(prev) {
      return prev.map(function(c) { return c.clipId === clipId ? { ...c, propOverlay: overlay } : c; });
    });
  }

  function handleExportSequenceJson() {
    var data = sequence.map(function(c) {
      var found = ueAssets.find(function(a) { return a.name === c.animRaw; });
      return {
        animName: c.animRaw,
        animLabel: c.animLabel,
        arkName: c.arkName,
        behaviorName: c.behaviorName,
        sitType: c.sitType,
        slotConfig: c.slotConfig,
        uePath: found?.path || c.uePath || null,
        videoPath: c.videoPath || null,
        characterSlot: c.characterSlot,
        phaseType: c.phaseType,
        characterLabel: c.characterLabel,
        arkTags: c.arkTags || null,
      };
    });
    var blob = new Blob([JSON.stringify({ sequence: data, createdAt: new Date().toISOString() }, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob); var a = document.createElement('a');
    a.href = url; a.download = 'anim-sequence-' + Date.now() + '.json'; a.click(); URL.revokeObjectURL(url);
  }

  // -------------------------------------------------------------------------
  // Styles
  // -------------------------------------------------------------------------
  var S = {
    root: { position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', background: '#0f172a', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', overflow: 'hidden' },
    header: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0 },
    tabBar: { display: 'flex', borderBottom: '1px solid #334155', background: '#1e293b', flexShrink: 0 },
    tab: function(active) { return { padding: '8px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer', color: active ? '#60a5fa' : '#64748b', background: 'none', border: 'none', borderBottom: active ? '2px solid #3b82f6' : '2px solid transparent' }; },
    body: { display: 'flex', flex: 1, overflow: 'hidden' },
    sidebar: { width: 420, borderRight: '1px solid #1e293b', display: 'flex', flexDirection: 'column', overflow: 'hidden' },
    main: { flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 16, gap: 12 },
    statusBar: { padding: '4px 12px', background: '#1e293b', borderTop: '1px solid #334155', fontSize: 11, color: '#64748b', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 },
    btn: function(v) { var m = { primary: { padding: '5px 14px', borderRadius: 6, border: 'none', background: '#2563eb', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' }, ghost: { padding: '5px 12px', borderRadius: 6, border: '1px solid #334155', background: 'none', color: '#94a3b8', fontSize: 12, cursor: 'pointer' }, danger: { padding: '5px 12px', borderRadius: 6, border: '1px solid #ef4444', background: 'none', color: '#f87171', fontSize: 12, cursor: 'pointer' }, violet: { padding: '5px 14px', borderRadius: 6, border: 'none', background: '#7c3aed', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' } }; return m[v] || m.ghost; },
  };

  var TABS = [
    { id: 'catalog', label: 'Catalog' },
    { id: 'sequence', label: 'Sequence (' + sequence.length + ')' },
    { id: 'viewer', label: '3D Viewer' },
    { id: 'export', label: exportQueue.length > 0 ? 'Export (' + exportStats.queued + '+' + exportStats.running + ')' : 'Export' },
    { id: 'settings', label: 'Settings' },
  ];

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  return (
    <div style={S.root}>
      {/* Header */}
      <div style={S.header}>
        <span style={{ fontSize: 16, fontWeight: 700, color: '#e2e8f0', marginRight: 4 }}><W k="Animation Viewer" /></span>
        <ConnectionBadge status={ueStatus} />
        <button onClick={handleConnectUE} disabled={scanning} style={S.btn(ueStatus === 'connected' ? 'ghost' : 'primary')}>
          {ueStatus === 'connected' ? 'Disconnect UE' : ueStatus === 'connecting' || scanning ? 'Connecting…' : 'Connect + Scan'}
        </button>
        {ueStatus === 'connected' && (
          <button onClick={handleUeDebug} style={S.btn('ghost')} title="Run a quick Python test and show raw UE response">
            🔍 UE Debug
          </button>
        )}
        <div style={{ flex: 1 }} />
        {debugLog.length > 0 && (
          <button onClick={function() { setShowDebug(function(v) { return !v; }); }}
            style={{ ...S.btn('ghost'), fontSize: 11, opacity: 0.8 }}>
            {showDebug ? '▾ Debug' : '▸ Debug'} ({debugLog.length})
          </button>
        )}
        {cacheSavedAt && !scanning && (
          <span style={{ fontSize: 11, color: '#475569', whiteSpace: 'nowrap' }}
            title={'Cache: ' + cacheSize + ' KB · Saved ' + new Date(cacheSavedAt).toLocaleString()}>
            cached {timeAgo(cacheSavedAt)}
          </span>
        )}
        {cacheSavedAt && !scanning && (
          <button onClick={function() {
            clearScanCache();
            setCacheSavedAt(null);
            setCacheSize(0);
            setScanResult(null);
            setVideoMap({});
            setUeResolvedArks({});
          }} title="Clear cached scan data and reset the catalog"
            style={{ ...S.btn('ghost'), fontSize: 11, padding: '3px 8px', opacity: 0.7 }}>✕ Cache</button>
        )}
        <button onClick={handleScan} disabled={scanning} style={S.btn('violet')}>
          {scanning ? (scanProgress || 'Scanning…') : '⟳ Rescan'}
        </button>
      </div>

      {/* Tabs */}
      <div style={S.tabBar}>
        {TABS.map(function(tb) {
          return <button key={tb.id} style={S.tab(tab === tb.id)} onClick={function() { setTab(tb.id); }}>{tb.label}</button>;
        })}
      </div>

      {/* Error banner */}
      {scanError && (
        <div style={{ padding: '8px 16px', background: '#450a0a', color: '#f87171', fontSize: 13, borderBottom: '1px solid #7f1d1d', display: 'flex', alignItems: 'center', gap: 8 }}>
          ⚠ {scanError}
          <button onClick={function() { setScanError(null); }} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer', marginLeft: 'auto' }}>×</button>
        </div>
      )}

      {/* Toast notification */}
      {toast && (
        <div style={{
          position: 'fixed', bottom: 36, left: '50%', transform: 'translateX(-50%)',
          zIndex: 9999, padding: '9px 18px', borderRadius: 8, fontSize: 12, fontWeight: 600,
          maxWidth: 520, textAlign: 'center', boxShadow: '0 4px 20px #00000066',
          background: toast.type === 'ok' ? '#064e3b' : toast.type === 'warn' ? '#451a03' : '#1e293b',
          color: toast.type === 'ok' ? '#4ade80' : toast.type === 'warn' ? '#fb923c' : '#94a3b8',
          border: '1px solid ' + (toast.type === 'ok' ? '#4ade8044' : toast.type === 'warn' ? '#fb923c44' : '#334155'),
        }}>{toast.msg}</div>
      )}

      {/* Debug panel — shows raw UE responses for troubleshooting */}
      {showDebug && debugLog.length > 0 && (
        <div style={{ background: '#0a0e1a', borderBottom: '2px solid #7c3aed', maxHeight: 320, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderBottom: '1px solid #1e293b', position: 'sticky', top: 0, background: '#0a0e1a', zIndex: 1 }}>
            <span style={{ fontSize: 11, fontWeight: 700, color: '#a78bfa', textTransform: 'uppercase', letterSpacing: '0.1em' }}>UE Debug Log</span>
            <button onClick={function() { setDebugLog([]); setShowDebug(false); }}
              style={{ marginLeft: 'auto', padding: '1px 7px', fontSize: 10, borderRadius: 3, border: '1px solid #334155', background: 'none', color: '#64748b', cursor: 'pointer' }}>Clear</button>
            <button onClick={function() { setShowDebug(false); }}
              style={{ padding: '1px 7px', fontSize: 10, borderRadius: 3, border: '1px solid #334155', background: 'none', color: '#64748b', cursor: 'pointer' }}>Hide</button>
          </div>
          {debugLog.map(function(entry, i) {
            // Find all string fields in the raw response so nothing is hidden
            var rawFields = [];
            function collectFields(obj, prefix) {
              if (!obj || typeof obj !== 'object') return;
              for (var k of Object.keys(obj)) {
                var v = obj[k];
                var label = prefix ? prefix + '.' + k : k;
                if (typeof v === 'string') rawFields.push({ label, value: v });
                else if (typeof v === 'boolean' || typeof v === 'number') rawFields.push({ label, value: String(v) });
                else if (Array.isArray(v)) rawFields.push({ label, value: JSON.stringify(v).slice(0, 300) });
                else if (v && typeof v === 'object') collectFields(v, label);
              }
            }
            collectFields(entry.raw, 'resp');

            return (
              <div key={i} style={{ borderBottom: '1px solid #1e293b', padding: '8px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <span style={{ fontSize: 10, fontWeight: 700, color: entry.error ? '#f87171' : '#4ade80', background: entry.error ? '#450a0a' : '#0f2a1a', padding: '1px 6px', borderRadius: 3 }}>
                    {entry.error ? '✗' : '✓'}
                  </span>
                  <span style={{ fontSize: 11, fontWeight: 700, color: '#e2e8f0' }}>{entry.label}</span>
                  <span style={{ fontSize: 9, color: '#475569', marginLeft: 'auto' }}>{entry.ts.slice(11, 19)}</span>
                </div>

                {entry.error && (
                  <div style={{ fontSize: 11, color: '#f87171', fontFamily: 'monospace', background: '#450a0a22', padding: '4px 6px', borderRadius: 3, marginBottom: 4, wordBreak: 'break-all' }}>
                    ERROR: {entry.error}
                  </div>
                )}

                {/* Show every string field in the response */}
                {rawFields.length > 0 && rawFields.map(function(f, fi) {
                  return (
                    <div key={fi} style={{ marginBottom: 2 }}>
                      <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'monospace' }}>{f.label}: </span>
                      <span style={{ fontSize: 10, color: '#fde68a', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                        {f.value.length > 400 ? f.value.slice(0, 400) + '…' : f.value || '(empty)'}
                      </span>
                    </div>
                  );
                })}

                {rawFields.length === 0 && !entry.error && (
                  <div style={{ fontSize: 10, color: '#475569', fontFamily: 'monospace' }}>
                    Raw: {JSON.stringify(entry.raw).slice(0, 300) || '(null)'}
                  </div>
                )}

                {entry.parsed !== null && entry.parsed !== undefined && (
                  <div style={{ marginTop: 4, background: '#0a1120', borderRadius: 4, padding: '4px 6px' }}>
                    {Array.isArray(entry.parsed)
                      ? <span style={{ fontSize: 10, color: '#4ade80', fontFamily: 'monospace' }}>
                          Parsed: {entry.parsed.length} items (first: {(JSON.stringify(entry.parsed[0]) || '').slice(0, 120)})
                        </span>
                      : (entry.parsed && typeof entry.parsed === 'object')
                        ? Object.keys(entry.parsed).map(function(k) {
                            var v = entry.parsed[k];
                            var isObj = v && typeof v === 'object';
                            return (
                              <div key={k} style={{ marginBottom: 2 }}>
                                <span style={{ fontSize: 10, color: '#60a5fa', fontFamily: 'monospace' }}>{k}: </span>
                                <span style={{ fontSize: 10, color: isObj ? '#fde68a' : '#4ade80', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                                  {isObj ? JSON.stringify(v).slice(0, 300) : String(v).slice(0, 300)}
                                </span>
                              </div>
                            );
                          })
                        : <span style={{ fontSize: 10, color: '#4ade80', fontFamily: 'monospace' }}>{String(entry.parsed).slice(0, 300)}</span>
                    }
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Settings tab */}
      {tab === 'settings' && (
        <div style={{ flex: 1, overflowY: 'auto' }}>
          <SettingsPanel config={config} onChange={updateConfig} defaults={CONFIG_DEFAULTS} />
        </div>
      )}

      {/* Catalog tab */}
      {tab === 'catalog' && (
        <div style={S.body}>
          {/* Left sidebar: ARK groups + anm entries */}
          <div style={S.sidebar}>
            {/* Filters */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', background: '#1e293b', borderBottom: '1px solid #0f172a', flexShrink: 0 }}>
              <input placeholder={t('Search ARKs…')} value={searchText}
                onChange={function(e) { setSearchText(e.target.value); }}
                style={{ padding: '5px 8px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 12, width: '100%', boxSizing: 'border-box' }} />
              <div style={{ display: 'flex', gap: 6 }}>
                <select value={filterCategory} onChange={function(e) { setFilterCategory(e.target.value); setFilterSitType(''); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Types</option>
                  {categories.map(function(c) { return <option key={c} value={c}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>; })}
                </select>
                <select value={filterSitType} onChange={function(e) { setFilterSitType(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Subtypes</option>
                  {sitTypes.map(function(s) { return <option key={s} value={s}>{s}</option>; })}
                </select>
                <select value={filterSlot} onChange={function(e) { setFilterSlot(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Slots</option>
                  {slotConfigs.map(function(s) { return <option key={s} value={s}>{s}</option>; })}
                </select>
                <select value={filterProp} onChange={function(e) { setFilterProp(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Props</option>
                  {propTypes.map(function(p) { return <option key={p} value={p}>{p}</option>; })}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#94a3b8', cursor: 'pointer' }}>
                  <input type="checkbox" checked={filterNonParentedOnly} onChange={function(e) { setFilterNonParentedOnly(e.target.checked); }} /> Root only
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#94a3b8', cursor: 'pointer' }}>
                  <input type="checkbox" checked={filterStaging} onChange={function(e) { setFilterStaging(e.target.checked); }} /> +Staging
                </label>
                <button onClick={expandAll} style={{ fontSize: 10, background: 'none', border: 'none', color: '#475569', cursor: 'pointer' }}>Expand All</button>
                <button onClick={collapseAll} style={{ fontSize: 10, background: 'none', border: 'none', color: '#475569', cursor: 'pointer' }}>Collapse</button>
              </div>
            </div>

            {/* Empty states */}
            {!scanResult && !scanning && (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: 13, textAlign: 'center', padding: 24 }}>
                Configure the UE Content Root in Settings,<br />then click "Connect + Scan".
              </div>
            )}
            {scanning && (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#60a5fa', fontSize: 13 }}>
                {scanProgress}
              </div>
            )}

            {/* ARK list with expandable non-parented animations */}
            {scanResult && !scanning && (
              <div style={{ flex: 1, overflowY: 'auto' }}>
                {filteredArks.length === 0 && (
                  <div style={{ padding: 20, color: '#475569', fontSize: 13, textAlign: 'center' }}>No ARKs match the current filters.</div>
                )}
                {filteredArks.map(function(ark) {
                  var isExpanded = expandedArkIds.has(ark.id);
                  var nonParented = ark.nonParentedAnims || [];
                  var parented = ark.parentedAnims || [];
                  var hasAnyVideo = nonParented.some(function(a) { return !!videoMap[a.raw]; });
                  var isUeResolved = !!ueResolvedArks[ark.id];

                  return (
                    <div key={ark.id}>
                      <ArkGroupRow
                        ark={ark}
                        expanded={isExpanded}
                        onToggle={toggleArkExpand}
                        nonParentedCount={nonParented.length}
                        parentedCount={parented.length}
                        hasAnyVideo={hasAnyVideo}
                        ueConnected={ueStatus === 'connected'}
                        ueResolved={isUeResolved}
                        onExportAll={function() { handleExportAllRootAnims(ark); }}
                        onAddAllToSeq={function() { handleAddAllToSequence(ark); }}
                        onAddArkToSeq={handleAddArkToSequence}
                        hasBehaviorData={!!ark.linkedDa || behaviorUeData.length > 0}
                        onRefreshParentage={function() { fetchSingleArkParentage(ark); }}
                      />

                      {isExpanded && (
                        <div>
                          {/* Non-parented (root) animations */}
                          {nonParented.length === 0 && (
                            <div style={{ padding: '8px 10px 8px 28px', fontSize: 11, color: '#475569', borderBottom: '1px solid #0f172a' }}>
                              No non-parented animations found. {!isUeResolved && ueStatus === 'connected' ? 'Click ⟳ UE to fetch real parentage data.' : ''}
                            </div>
                          )}
                          {nonParented.map(function(anm, i) {
                            var isSelected = selectedAnm?.anm?.raw === anm.raw && selectedAnm?.ark?.id === ark.id;
                            var hasVid = !!videoMap[anm.raw];
                            return (
                              <AnimEntryRow
                                key={anm.raw || i}
                                anm={anm}
                                ark={ark}
                                selected={isSelected}
                                hasVideo={hasVid}
                                ueConnected={ueStatus === 'connected'}
                                ueResolved={isUeResolved}
                                onSelect={function(a, ar) { setSelectedAnm({ anm: a, ark: ar }); }}
                                onPreview={handlePreview}
                                onPlayInUE={handlePlayInUE}
                                onExport={handleExportAnm}
                                onAddToSeq={handleAddToSequence}
                                onSendTo3D={handleSendTo3DViewer}
                              />
                            );
                          })}

                          {/* Parented (child) animations — collapsed sub-section */}
                          {parented.length > 0 && (
                            <details style={{ borderBottom: '1px solid #0f172a' }}>
                              <summary style={{ padding: '5px 10px 5px 28px', fontSize: 10, color: '#475569', cursor: 'pointer', listStyle: 'none', display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span>▸</span>
                                <span>{parented.length} parented (child) animation{parented.length > 1 ? 's' : ''}</span>
                                {!isUeResolved && <span style={{ color: '#334155', fontSize: 9 }}>[heuristic]</span>}
                              </summary>
                              {parented.map(function(anm, i) {
                                return (
                                  <div key={anm.raw || i} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px 4px 36px', borderBottom: '1px solid #0a1120', fontSize: 10, color: '#475569' }}>
                                    <Pill label={anm.label || 'Anim'} color="#64748b" />
                                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{anm.raw}</span>
                                    {anm.parentName && <span style={{ color: '#334155', fontSize: 9 }}>parent: {anm.parentName}</span>}
                                  </div>
                                );
                              })}
                            </details>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: preview + detail */}
          <div style={S.main}>
            <div style={{ flex: 1, overflow: 'hidden', minHeight: 0 }}>
              <VideoPreviewPanel src={previewVideoSrc} title={previewTitle} onClose={function() { setPreviewVideoSrc(null); setPreviewTitle(''); }} />
            </div>

            {/* Selected animation detail */}
            {selectedAnm && (
              <div style={{ background: '#1e293b', borderRadius: 8, padding: 14, border: '1px solid #334155', flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 10 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: '#e2e8f0', marginBottom: 2 }}>{selectedAnm.anm.raw}</div>
                    <div style={{ fontSize: 11, color: '#475569' }}>
                      ARK: {selectedAnm.ark.name}
                    </div>
                    {selectedAnm.anm.filePath && (
                      <div style={{ fontSize: 10, color: '#334155', marginTop: 2, wordBreak: 'break-all' }}>{selectedAnm.anm.filePath}</div>
                    )}
                  </div>
                  <ScoreBadge score={selectedAnm.ark.score} />
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                  <Pill label={selectedAnm.anm.label || 'Anim'} color={anmTypeColor(selectedAnm.anm.label)} />
                  <Pill label={'Sit: ' + selectedAnm.ark.sitType} color={SIT_COLORS[selectedAnm.ark.sitType] || '#94a3b8'} />
                  <Pill label={'Slot: ' + selectedAnm.ark.slotConfig} color="#64748b" />
                  <Pill label={'Prop: ' + selectedAnm.ark.propType} color="#a78bfa" />
                  {selectedAnm.anm.direction && <Pill label={'Dir: ' + selectedAnm.anm.direction} color="#64748b" />}
                  {ueResolvedArks[selectedAnm.ark.id]
                    ? <Pill label={selectedAnm.anm.isParented ? 'Parented (child)' : 'Non-parented (root)'} color={selectedAnm.anm.isParented ? '#64748b' : '#4ade80'} title="Resolved from UE" />
                    : <Pill label={selectedAnm.anm.parentedHeuristic ? 'Likely parented [est]' : 'Likely root [est]'} color={selectedAnm.anm.parentedHeuristic ? '#64748b' : '#facc15'} title="Heuristic estimate — connect UE for exact data" />
                  }
                  {videoMap[selectedAnm.anm.raw] && <Pill label="Video matched" color="#4ade80" />}
                </div>

                {/* Skeleton that will be used */}
                <div style={{ fontSize: 10, color: '#475569', marginBottom: 10, fontFamily: 'monospace', background: '#0f172a', padding: '4px 8px', borderRadius: 4 }}>
                  {(function() {
                    var skel = resolveSkeletonPath(config, selectedAnm.ark, selectedAnm.anm);
                    var isFemale = skel === (config.skeletonPathFemale || CONFIG_DEFAULTS.skeletonPathFemale);
                    return (
                      <span>
                        <span style={{ color: isFemale ? '#f9a8d4' : '#93c5fd', marginRight: 6 }}>{isFemale ? '♀' : '♂'}</span>
                        {skel}
                      </span>
                    );
                  })()}
                </div>

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {videoMap[selectedAnm.anm.raw] && (
                    <button onClick={function() { handlePreview(selectedAnm.anm, selectedAnm.ark); }} style={S.btn('ghost')}>▶ Preview Video</button>
                  )}
                  <button onClick={function() { handleAddToSequence(selectedAnm.anm, selectedAnm.ark); }} style={S.btn('primary')}>+ Add to Sequence</button>
                  {ueStatus === 'connected' && (
                    <button onClick={function() { handlePlayInUE(selectedAnm.anm, selectedAnm.ark); }} style={S.btn('ghost')}>Play in UE</button>
                  )}
                  <button onClick={function() { handleExportAnm(selectedAnm.anm, selectedAnm.ark); }}
                    disabled={ueStatus !== 'connected'}
                    title={ueStatus !== 'connected' ? 'Requires UE connection' : 'Export this animation to MP4'}
                    style={{ ...S.btn('violet'), opacity: ueStatus !== 'connected' ? 0.4 : 1, cursor: ueStatus !== 'connected' ? 'not-allowed' : 'pointer' }}>
                    Export MP4
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sequence tab */}
      {tab === 'sequence' && (
        <div style={{ ...S.body, flexDirection: 'column', overflow: 'hidden', position: 'relative' }}>
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0' }}><W k="Sequence Builder" /></span>
            <span style={{ fontSize: 12, color: '#64748b' }}>{sequence.length} clip{sequence.length !== 1 ? 's' : ''}</span>
            <span style={{ fontSize: 11, color: sequence.filter(function(c) { return c.videoPath; }).length > 0 ? '#4ade80' : '#475569' }}>
              {sequence.filter(function(c) { return c.videoPath; }).length} with video
            </span>
            <div style={{ position: 'relative' }}>
              <button
                onClick={function() { setShowSeqSocketPicker(!showSeqSocketPicker); }}
                style={{
                  fontSize: 10, fontWeight: 600, padding: '3px 10px', borderRadius: 4, cursor: 'pointer',
                  background: sequenceSocketLayout ? '#7c3aed18' : '#1e293b',
                  color: sequenceSocketLayout ? '#a78bfa' : '#64748b',
                  border: '1px solid ' + (sequenceSocketLayout ? '#7c3aed44' : '#334155'),
                  display: 'flex', alignItems: 'center', gap: 4,
                }}
                title={sequenceSocketLayout ? 'Socket: ' + (sequenceSocketLayout.path || sequenceSocketLayout.name) : 'Select socket layout for all clips'}
              >
                <span>⬡</span>
                <span>{sequenceSocketLayout ? sequenceSocketLayout.name : 'Socket Layout'}</span>
                <span style={{ fontSize: 8, opacity: 0.6 }}>▼</span>
              </button>
              {showSeqSocketPicker && (
                <div style={{
                  position: 'absolute', top: '100%', left: 0, zIndex: 100, marginTop: 4,
                  background: '#1e293b', border: '1px solid #334155', borderRadius: 6,
                  maxHeight: 240, overflowY: 'auto', width: 260, boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
                }}>
                  <div style={{ padding: '6px 10px', fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', borderBottom: '1px solid #334155' }}>
                    Socket Layout (all clips)
                  </div>
                  {sequenceSocketLayout && (
                    <div
                      onClick={function() { setSequenceSocketLayout(null); setShowSeqSocketPicker(false); }}
                      style={{ padding: '6px 10px', fontSize: 11, color: '#f87171', cursor: 'pointer', borderBottom: '1px solid #1e293b44' }}
                      onMouseEnter={function(e) { e.currentTarget.style.background = '#334155'; }}
                      onMouseLeave={function(e) { e.currentTarget.style.background = 'transparent'; }}
                    >✕ Clear socket</div>
                  )}
                  {socketLayouts.length === 0 ? (
                    <div style={{ padding: '10px', fontSize: 11, color: '#475569', textAlign: 'center' }}>
                      {ueStatus === 'connected' ? 'No socket layouts loaded. Fetch from UE first.' : 'Connect to UE to load socket layouts.'}
                    </div>
                  ) : socketLayouts.map(function(sl) {
                    var isActive = sequenceSocketLayout && (sequenceSocketLayout.name || sequenceSocketLayout.path) === (sl.name || sl.path);
                    var metaPills = [];
                    if (sl.sitType) metaPills.push(sl.sitType);
                    if (sl.slotConfig) metaPills.push(sl.slotConfig.toUpperCase());
                    if (sl.propType) metaPills.push(sl.propType);
                    return (
                      <div key={sl.name || sl.path}
                        onClick={function() { setSequenceSocketLayout(sl); setShowSeqSocketPicker(false); }}
                        style={{
                          padding: '5px 10px', fontSize: 11, cursor: 'pointer',
                          color: isActive ? '#a78bfa' : '#cbd5e1',
                          background: isActive ? '#7c3aed18' : 'transparent',
                          borderBottom: '1px solid #1e293b44',
                        }}
                        onMouseEnter={function(e) { if (!isActive) e.currentTarget.style.background = '#334155'; }}
                        onMouseLeave={function(e) { e.currentTarget.style.background = isActive ? '#7c3aed18' : 'transparent'; }}
                      >
                        <div style={{ fontWeight: isActive ? 600 : 400 }}>{sl.name || sl.path.split('/').pop()}</div>
                        {metaPills.length > 0 && (
                          <div style={{ display: 'flex', gap: 3, marginTop: 2 }}>
                            {metaPills.map(function(p, pi) {
                              return <span key={pi} style={{ fontSize: 9, padding: '1px 4px', borderRadius: 3, background: '#334155', color: '#94a3b8' }}>{p}</span>;
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <button
              onClick={function() { setShowSocketDebug(!showSocketDebug); }}
              style={{
                fontSize: 10, fontWeight: 600, padding: '3px 10px', borderRadius: 4, cursor: 'pointer',
                background: showSocketDebug ? '#f59e0b18' : '#1e293b',
                color: showSocketDebug ? '#fbbf24' : '#64748b',
                border: '1px solid ' + (showSocketDebug ? '#f59e0b44' : '#334155'),
              }}
              title="Socket debug panel — inspect resolved positions, preview markers, apply without animations"
            >
              <span>🔧</span> Socket Debug{socketDebugData && socketDebugData.appliedCount != null ? ' (' + socketDebugData.appliedCount + ' applied)' : ''}
            </button>
            <div style={{ flex: 1 }} />
            {sequence.length > 1 && (
              <button onClick={handleSortBySlot} style={S.btn('ghost')} title="Sort by TrIn → Idle → TrOut order">⇅ Slot Order</button>
            )}
            {sequence.length > 0 && (
              <>
                {ueStatus === 'connected' && (
                  <button onClick={handleSendSequenceToViewer} disabled={viewerGlbExporting}
                    style={S.btn('primary')} title="Export sequence to 3D Viewer for playback and inspection">
                    {viewerGlbExporting ? '⏳ Sending…' : '▶ Send to 3D Viewer'}
                  </button>
                )}
                {sequence.some(function(c) { return c.videoPath; }) && (
                  <button onClick={handlePlaySequence} style={S.btn('ghost')} title="Play matched video exports in sequence">▶ Video Stitch</button>
                )}
                {ueStatus === 'connected' && props.length === 0 && (
                  <button onClick={handleFetchProps} style={S.btn('ghost')} title="Fetch props from UE">⬡ Props</button>
                )}
                <button onClick={handleExportSequenceJson} style={S.btn('ghost')}>↓ JSON</button>
                <button onClick={function() { handleStopUESequence(); setSequence([]); setSeqPlaying(false); setPreviewVideoSrc(null); setSequenceSocketLayout(null); setSocketDebugData(null); setSocketPreviewActive(false); }} style={S.btn('danger')}>Clear</button>
              </>
            )}
          </div>

          {/* Socket Debug Panel */}
          {showSocketDebug && (
            <div style={{ background: '#0f172a', borderBottom: '1px solid #334155', padding: '10px 16px', flexShrink: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#fbbf24' }}>Socket Debug</span>
                <span style={{ fontSize: 10, color: '#64748b' }}>
                  Selected: {sequenceSocketLayout ? (sequenceSocketLayout.name || sequenceSocketLayout.path) : 'None'}
                </span>
                {socketDebugData && socketDebugData.inferred && (
                  <span style={{ fontSize: 9, color: '#64748b' }}>
                    [inferred: {socketDebugData.inferred.slots ? socketDebugData.inferred.slots + ' slots' : ''}{socketDebugData.inferred.prop ? ' ' + socketDebugData.inferred.prop : ''}{socketDebugData.inferred.sit ? ' ' + socketDebugData.inferred.sit : ''}]
                  </span>
                )}
                {viewerMsgRef.current ? (
                  <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#4ade8018', color: '#4ade80' }}>viewer ready</span>
                ) : (
                  <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#f8717118', color: '#f87171' }}>viewer not mounted</span>
                )}
                <div style={{ flex: 1 }} />
                <button
                  onClick={handleSocketTestRead}
                  disabled={!sequenceSocketLayout || ueStatus !== 'connected'}
                  style={Object.assign({}, S.btn('ghost'), {
                    fontSize: 10, padding: '2px 8px',
                    opacity: (!sequenceSocketLayout || ueStatus !== 'connected') ? 0.4 : 1,
                    color: '#38bdf8',
                    border: '1px solid #38bdf844',
                  })}
                  title="Fetch socket data from UE for the selected layout"
                >⬡ Test Read from UE</button>
                <button
                  onClick={handleSocketPreviewInViewer}
                  disabled={!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0}
                  style={Object.assign({}, S.btn('ghost'), {
                    fontSize: 10, padding: '2px 8px',
                    opacity: (!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0) ? 0.4 : 1,
                    color: '#a78bfa',
                    border: '1px solid #7c3aed44',
                  })}
                  title="Show colored sphere markers at socket positions in 3D viewer"
                >◉ Preview Markers</button>
                <button
                  onClick={handleSocketApplyToModel}
                  disabled={!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0}
                  style={Object.assign({}, S.btn('ghost'), {
                    fontSize: 10, padding: '2px 8px',
                    opacity: (!socketDebugData || !socketDebugData.sockets || socketDebugData.sockets.length === 0) ? 0.4 : 1,
                    color: '#4ade80',
                    border: '1px solid #4ade8044',
                  })}
                  title="Apply socket positions to loaded characters (no animation needed)"
                >⬡ Apply to Model</button>
                {socketPreviewActive && (
                  <button
                    onClick={handleClearSocketPreview}
                    style={Object.assign({}, S.btn('ghost'), { fontSize: 10, padding: '2px 8px', color: '#f87171', border: '1px solid #f8717144' })}
                  >✕ Clear Markers</button>
                )}
              </div>

              {socketDebugData && socketDebugData.loading && (
                <div style={{ fontSize: 11, color: '#94a3b8', padding: '6px 0' }}>⏳ Reading socket data from UE…</div>
              )}

              {socketDebugData && !socketDebugData.loading && (function() {
                var dd = socketDebugData;
                var hasSockets = dd.sockets && dd.sockets.length > 0;
                var isNative = dd.source === 'ue-native';
                var ueScale = 0.01;
                var DEG2RAD = Math.PI / 180;
                var SLOT_COLORS = ['#38bdf8', '#f472b6', '#4ade80', '#fbbf24', '#a78bfa', '#fb923c'];

                return (
                  <div>
                    {/* Error / warning banner */}
                    {dd.error && (
                      <div style={{ fontSize: 11, color: '#fbbf24', padding: '6px 10px', background: '#f59e0b12', borderRadius: 4, marginBottom: 6, border: '1px solid #f59e0b33' }}>
                        ⚠ {dd.error}
                      </div>
                    )}

                    {/* ── UE Debug Log (always visible when present) ── */}
                    {dd.debug && dd.debug.length > 0 && (
                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', marginBottom: 3, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          UE Python Log ({dd.debug.length} entries)
                        </div>
                        <div style={{ fontSize: 9, color: '#94a3b8', fontFamily: 'monospace', maxHeight: 200, overflowY: 'auto', background: '#020617', borderRadius: 4, padding: 8, border: '1px solid #1e293b', lineHeight: 1.6 }}>
                          {dd.debug.map(function(d, di) {
                            var text = typeof d === 'string' ? d : JSON.stringify(d);
                            var isError = /error|fail|FAILED|None/i.test(text);
                            var isSocket = /socket/i.test(text);
                            var isMethod = /^Method|^Fallback|^SM |^StaticMesh|^SceneComponent|^Final/i.test(text);
                            var lineColor = isError ? '#f87171' : isMethod ? '#60a5fa' : isSocket ? '#a78bfa' : '#64748b';
                            return <div key={di} style={{ color: lineColor, borderBottom: isMethod ? '1px solid #1e293b' : 'none', paddingBottom: isMethod ? 2 : 0, marginBottom: isMethod ? 2 : 0 }}>{text}</div>;
                          })}
                        </div>
                      </div>
                    )}

                    {/* ── Source & metadata pills ── */}
                    <div style={{ display: 'flex', gap: 6, marginBottom: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: 10, fontWeight: 600, padding: '2px 6px', borderRadius: 3, background: isNative ? '#4ade8018' : '#f59e0b18', color: isNative ? '#4ade80' : '#fbbf24' }}>
                        {isNative ? '✓ UE Native Sockets' : '⚡ Fallback Generated'}
                      </span>
                      {hasSockets && (
                        <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 3, background: '#334155', color: '#94a3b8' }}>
                          {dd.sockets.length} socket{dd.sockets.length !== 1 ? 's' : ''}
                        </span>
                      )}
                      {dd.assetType && (
                        <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 3, background: '#334155', color: '#94a3b8' }}>
                          {dd.assetType}
                        </span>
                      )}
                      {dd.layoutName && (
                        <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#1e293b', color: '#475569', fontFamily: 'monospace' }}>
                          {dd.layoutName}
                        </span>
                      )}
                      {dd.appliedCount != null && (
                        <span style={{ fontSize: 10, fontWeight: 600, padding: '2px 6px', borderRadius: 3, background: dd.appliedCount > 0 ? '#4ade8018' : '#f8717118', color: dd.appliedCount > 0 ? '#4ade80' : '#f87171' }}>
                          {dd.appliedCount > 0 ? '✓ Applied to ' + dd.appliedCount + ' char' + (dd.appliedCount !== 1 ? 's' : '') : '✕ Applied to 0 characters'}
                        </span>
                      )}
                    </div>

                    {/* ── Metadata row ── */}
                    {dd.metadata && (dd.metadata.sitType || dd.metadata.propType || dd.metadata.slotCount || dd.metadata.connections) && (
                      <div style={{ display: 'flex', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
                        {dd.metadata.connections && <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#7c3aed22', color: '#a78bfa' }}>connections: {dd.metadata.connections}</span>}
                        {dd.metadata.sitType && <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#7c3aed22', color: '#a78bfa' }}>sit: {dd.metadata.sitType}</span>}
                        {dd.metadata.propType && <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#7c3aed22', color: '#a78bfa' }}>prop: {dd.metadata.propType}</span>}
                        {dd.metadata.slotCount != null && <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: '#7c3aed22', color: '#a78bfa' }}>slots: {dd.metadata.slotCount}</span>}
                      </div>
                    )}

                    {/* ── Socket cards ── */}
                    {hasSockets && (
                      <div>
                        <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          Socket Positions {isNative ? '(from UE)' : '(generated fallback)'}
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 6 }}>
                          {dd.sockets.map(function(sock, si) {
                            var color = SLOT_COLORS[si % SLOT_COLORS.length];
                            var uePos = sock.position || { x: 0, y: 0, z: 0 };
                            var threePos = {
                              x: (uePos.x || 0) * ueScale,
                              y: (uePos.z || 0) * ueScale,
                              z: (uePos.y || 0) * ueScale,
                            };
                            var hasQuat = sock.rotation && sock.rotation.w != null;
                            var hasEuler = sock.rotation && !hasQuat && (sock.rotation.pitch != null || sock.rotation.yaw != null);
                            return (
                              <div key={si} style={{ background: '#1e293b', border: '1px solid #334155', borderRadius: 6, padding: '8px 10px', borderLeft: '3px solid ' + color }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                                  <span style={{ fontSize: 11, fontWeight: 700, color: color }}>
                                    Slot {sock.slotId != null ? sock.slotId : si}
                                  </span>
                                  {sock.socketName && <span style={{ fontSize: 9, color: '#64748b', fontFamily: 'monospace' }}>{sock.socketName}</span>}
                                  {sock.generated && <span style={{ fontSize: 8, padding: '0 4px', borderRadius: 2, background: '#f59e0b22', color: '#fbbf24', fontWeight: 600 }}>GEN</span>}
                                </div>
                                <table style={{ fontSize: 9, fontFamily: 'monospace', color: '#94a3b8', borderCollapse: 'collapse', width: '100%' }}>
                                  <tbody>
                                    <tr>
                                      <td style={{ color: '#475569', paddingRight: 8, verticalAlign: 'top', whiteSpace: 'nowrap' }}>UE pos</td>
                                      <td>x={_fmtNum(uePos.x)} y={_fmtNum(uePos.y)} z={_fmtNum(uePos.z)}</td>
                                    </tr>
                                    <tr style={{ color: '#60a5fa' }}>
                                      <td style={{ paddingRight: 8, verticalAlign: 'top', whiteSpace: 'nowrap' }}>Three pos</td>
                                      <td>x={threePos.x.toFixed(4)} y={threePos.y.toFixed(4)} z={threePos.z.toFixed(4)}</td>
                                    </tr>
                                    {hasQuat && (
                                      <tr>
                                        <td style={{ color: '#475569', paddingRight: 8 }}>quat</td>
                                        <td>x={_fmtNum(sock.rotation.x)} y={_fmtNum(sock.rotation.y)} z={_fmtNum(sock.rotation.z)} w={_fmtNum(sock.rotation.w)}</td>
                                      </tr>
                                    )}
                                    {hasEuler && (
                                      <tr>
                                        <td style={{ color: '#475569', paddingRight: 8 }}>euler°</td>
                                        <td>p={_fmtNum(sock.rotation.pitch)} y={_fmtNum(sock.rotation.yaw)} r={_fmtNum(sock.rotation.roll)}</td>
                                      </tr>
                                    )}
                                    {hasEuler && (
                                      <tr style={{ color: '#60a5fa' }}>
                                        <td style={{ paddingRight: 8 }}>Three rad</td>
                                        <td>rx={((sock.rotation.roll || 0) * DEG2RAD).toFixed(4)} ry={(-((sock.rotation.yaw || 0)) * DEG2RAD).toFixed(4)} rz={((sock.rotation.pitch || 0) * DEG2RAD).toFixed(4)}</td>
                                      </tr>
                                    )}
                                    {!hasQuat && !hasEuler && (
                                      <tr><td colSpan={2} style={{ color: '#475569' }}>no rotation data</td></tr>
                                    )}
                                    {sock.scale && (
                                      <tr>
                                        <td style={{ color: '#475569', paddingRight: 8 }}>scale</td>
                                        <td>{_fmtNum(sock.scale.x)} {_fmtNum(sock.scale.y)} {_fmtNum(sock.scale.z)}</td>
                                      </tr>
                                    )}
                                  </tbody>
                                </table>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* ── Raw JSON (collapsed) ── */}
                    <details style={{ marginTop: 6 }}>
                      <summary style={{ fontSize: 9, color: '#475569', cursor: 'pointer' }}>Raw JSON response</summary>
                      <pre style={{ fontSize: 8, color: '#64748b', fontFamily: 'monospace', maxHeight: 160, overflowY: 'auto', background: '#020617', borderRadius: 4, padding: 6, marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                        {JSON.stringify(dd, null, 2)}
                      </pre>
                    </details>
                  </div>
                );
              })()}

              {!socketDebugData && (
                <div style={{ fontSize: 11, color: '#475569', padding: '6px 0' }}>
                  Select a socket layout above and click "Test Read from UE" to inspect socket data.
                </div>
              )}
            </div>
          )}

          {/* Sequence video preview (plays through all clips with video) */}
          {seqPlaying && previewVideoSrc && (
            <div style={{ height: 260, padding: '0 16px 10px', flexShrink: 0 }}>
              <VideoPreviewPanel
                src={previewVideoSrc}
                title={previewTitle}
                onEnded={handleSeqEnded}
                onClose={function() { setPreviewVideoSrc(null); setSeqPlaying(false); setSeqCurrentClip(null); setSeqClips([]); }}
                propOverlay={seqCurrentClip ? seqCurrentClip.propOverlay : null}
                propName={seqCurrentClip ? seqCurrentClip.propName : null}
                onPropOverlayChange={seqCurrentClip ? function(ov) { handlePropOverlayChange(seqCurrentClip.clipId, ov); } : null}
              />
            </div>
          )}

          {/* Clip list */}
          <div style={{ flex: 1, overflowX: 'auto', overflowY: 'auto', padding: 16 }}>
            {sequence.length === 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#475569', fontSize: 14, textAlign: 'center', gap: 8 }}>
                <span>Add animations from the Catalog to build a stitch sequence.</span>
                <span style={{ fontSize: 12 }}>Click "+ Seq" on any animation entry, or use "Add All to Seq" on an ARK.</span>
              </div>
            ) : !isMultiLane ? (
              <div ref={seqContainerRef} style={{ display: 'flex', alignItems: 'flex-start', gap: 0, padding: '8px 4px 8px', minHeight: 110 }}>
                {sequence.map(function(clip, idx) {
                  var showDropBefore = dragFrom >= 0 && dragOver === idx && dragFrom !== idx && dragOver !== dragFrom + 1;
                  return (
                    <React.Fragment key={clip.clipId}>
                      {showDropBefore && (
                        <div style={{ width: 4, minHeight: 100, borderRadius: 3, background: '#7c3aed', margin: '0 4px', flexShrink: 0, transition: 'all 0.12s ease', boxShadow: '0 0 8px #7c3aed66' }} />
                      )}
                      <div data-seq-card="" style={{ flexShrink: 0, margin: '0 12px' }}>
                        <SequenceClip clip={clip} index={idx} total={sequence.length}
                          showConnector={idx < sequence.length - 1}
                          showCharacterLabel={false}
                          onRemove={function(i) { setSequence(function(prev) { return prev.filter(function(_, j) { return j !== i; }); }); }}
                          onDragStart={handleSeqDragStart}
                          onDragHover={handleSeqDragHover}
                          isDragging={dragFrom === idx}
                          isDropTarget={false}
                          onAssignProp={function(clipId) { setPendingClipId(clipId); setShowPropPicker(true); if (props.length === 0 && ueStatus === 'connected') handleFetchProps(); }}
                          onRemoveProp={handleRemoveProp}
                        />
                      </div>
                    </React.Fragment>
                  );
                })}
                {dragFrom >= 0 && dragOver === sequence.length && (
                  <div style={{ width: 4, minHeight: 100, borderRadius: 3, background: '#7c3aed', margin: '0 4px', flexShrink: 0, transition: 'all 0.12s ease', boxShadow: '0 0 8px #7c3aed66' }} />
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 0, minHeight: 110 }}>
                {laneKeys.map(function(lk) {
                  var lane = sequenceLanes[lk];
                  return (
                    <div key={lk} style={{
                      display: 'flex',
                      borderBottom: '1px solid #1e293b',
                      paddingBottom: 10,
                      marginBottom: 8,
                    }}>
                      <div style={{
                        width: 100, flexShrink: 0, fontSize: 11, fontWeight: 600, color: '#94a3b8',
                        paddingTop: 10, paddingRight: 8, alignSelf: 'flex-start',
                      }}>
                        {lane.label}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 0, overflowX: 'auto', flex: 1, padding: '8px 4px 8px' }}>
                        {lane.clips.map(function(clip, li) {
                          var globalIdx = sequence.findIndex(function(c) { return c.clipId === clip.clipId; });
                          var isLastInLane = li === lane.clips.length - 1;
                          var showDropBefore = dragFrom >= 0 && dragOver === globalIdx && dragFrom !== globalIdx && dragOver !== dragFrom + 1;
                          return (
                            <React.Fragment key={clip.clipId}>
                              {showDropBefore && (
                                <div style={{ width: 4, minHeight: 100, borderRadius: 3, background: '#7c3aed', margin: '0 4px', flexShrink: 0, boxShadow: '0 0 8px #7c3aed66' }} />
                              )}
                              <div data-seq-card="" style={{ flexShrink: 0, margin: '0 12px' }}>
                                <SequenceClip clip={clip} index={globalIdx} total={sequence.length}
                                  showConnector={!isLastInLane}
                                  showCharacterLabel={true}
                                  onRemove={function(i) { setSequence(function(prev) { return prev.filter(function(_, j) { return j !== i; }); }); }}
                                  onDragStart={handleSeqDragStart}
                                  onDragHover={handleSeqDragHover}
                                  isDragging={dragFrom === globalIdx}
                                  isDropTarget={false}
                                  onAssignProp={function(clipId) { setPendingClipId(clipId); setShowPropPicker(true); if (props.length === 0 && ueStatus === 'connected') handleFetchProps(); }}
                                  onRemoveProp={handleRemoveProp}
                                />
                              </div>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

        </div>
      )}

      {/* 3D Viewer tab — always mounted so iframe + Three.js state persist across tab switches */}
      <div style={{ flex: 1, display: tab === 'viewer' ? 'flex' : 'none', overflow: 'hidden' }}>
          {/* ── Left scene panel ── */}
          <div style={{ width: 240, borderRight: '1px solid #1e293b', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: '#111827', flexShrink: 0 }}>
            <div style={{ overflowY: 'auto', flex: 1, padding: '10px 10px 6px' }}>

              {/* Character */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>Character</div>

                {/* Loaded character badge */}
                {viewerCharacter ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: '#1e293b', borderRadius: 6, padding: '6px 8px', border: '1px solid #334155', marginBottom: 6 }}>
                    <span style={{ fontSize: 11, color: '#e2e8f0', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{viewerCharacter.name}</span>
                    <button onClick={function() {
                      setViewerCharacter(null);
                      setViewerCharOptions(null);
                      setViewerLoadedLayers([]);
                      setViewerSkeletonReady(false);
                      setViewerSkeletonVisible(false);
                      setViewerCharSelected(false);
                      viewerSend({ type: 'LOAD_CHARACTER', name: '', arrayBuffer: new ArrayBuffer(0) });
                    }} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: 14, lineHeight: 1, padding: '0 2px' }} title="Remove character">×</button>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: '#475569', padding: '2px 0 4px' }}>No character loaded.</div>
                )}

                {/* Character transform + skeleton controls */}
                {viewerCharacter && (<>
                  <div style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
                    <button
                      onClick={function() {
                        if (viewerCharSelected) {
                          viewerSend({ type: 'DESELECT_ALL' });
                        } else {
                          viewerSend({ type: 'SELECT_CHARACTER' });
                        }
                      }}
                      title={viewerCharSelected ? 'Deselect character (hide gizmo)' : 'Select character to move/rotate/scale'}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: viewerCharSelected ? '#1c3026' : '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid ' + (viewerCharSelected ? '#22c55e' : '#334155'),
                        color: viewerCharSelected ? '#4ade80' : '#64748b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span style={{ fontSize: 12 }}>{viewerCharSelected ? '\u2714' : '\u271A'}</span>
                      <span>{viewerCharSelected ? 'Gizmo On' : 'Select'}</span>
                    </button>
                    {viewerSkeletonReady && (
                      <button
                        onClick={function() { viewerSend({ type: 'TOGGLE_SKELETON' }); }}
                        title={viewerSkeletonVisible ? 'Hide bone overlay' : 'Show bone overlay'}
                        style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                          background: viewerSkeletonVisible ? '#1e3a5f' : '#1e293b', borderRadius: 4,
                          padding: '5px 6px', border: '1px solid ' + (viewerSkeletonVisible ? '#3b82f6' : '#334155'),
                          color: viewerSkeletonVisible ? '#60a5fa' : '#64748b', cursor: 'pointer',
                          fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                        <span style={{ fontSize: 11 }}>\u2620</span>
                        <span>{viewerSkeletonVisible ? 'Bones On' : 'Bones'}</span>
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
                    <button
                      onClick={function() { viewerSend({ type: 'SKINNING_DIAGNOSTIC' }); }}
                      title="Analyze skinning data: sentinel verts, zero-weight verts, bone assignments"
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid #334155',
                        color: '#f59e0b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span style={{ fontSize: 11 }}>?</span>
                      <span>Skinning Report</span>
                    </button>
                    <button
                      onClick={function() {
                        viewerSend({ type: 'FREEZE_TPOSE', enabled: !frozenTpose });
                      }}
                      title={frozenTpose ? 'Resume animation (unfreeze)' : 'Freeze at T-pose to check static skinning'}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: frozenTpose ? '#3b1818' : '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid ' + (frozenTpose ? '#ef4444' : '#334155'),
                        color: frozenTpose ? '#f87171' : '#64748b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span style={{ fontSize: 11 }}>{frozenTpose ? '\u25B6' : '\u2744'}</span>
                      <span>{frozenTpose ? 'Unfreeze' : 'T-Pose'}</span>
                    </button>
                    <button
                      onClick={function() { viewerSend({ type: 'TOGGLE_SKINNING' }); }}
                      title={skinningDisabled
                        ? 'Re-enable GPU skinning (bone transforms applied)'
                        : 'Disable GPU skinning to see raw geometry without bone transforms'}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: skinningDisabled ? '#1a1a2e' : '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid ' + (skinningDisabled ? '#8b5cf6' : '#334155'),
                        color: skinningDisabled ? '#a78bfa' : '#64748b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span>{skinningDisabled ? 'Raw' : 'Skin'}</span>
                    </button>
                    <button
                      onClick={function() {
                        var next = !vanillaMode;
                        viewerSend({ type: 'SET_VANILLA_MODE', enabled: next });
                        setVanillaMode(next);
                      }}
                      title={vanillaMode
                        ? 'Vanilla ON: Zero processing, original GLB data. Re-load character to apply.'
                        : 'Enable vanilla mode: skip all processing, use raw GLB data. Re-load character to apply.'}
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: vanillaMode ? '#1a2e1a' : '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid ' + (vanillaMode ? '#22c55e' : '#334155'),
                        color: vanillaMode ? '#4ade80' : '#64748b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span>{vanillaMode ? 'Vanilla' : 'Normal'}</span>
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
                    <button
                      onClick={function() { viewerSend({ type: 'DUMP_SKINNING_STATE', label: 'manual-dump' }); }}
                      title="Dump current skinning state"
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid #334155',
                        color: '#c084fc', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span>Dump State</span>
                    </button>
                    <button
                      onClick={function() {
                        var lines = [];
                        lines.push('=== Animation Viewer Debug Export ===');
                        lines.push('Time: ' + new Date().toISOString());
                        lines.push('Character: ' + (viewerCharacter ? viewerCharacter.name : 'none'));
                        lines.push('Anims loaded: ' + viewerAnims.length);
                        if (viewerAnims.length > 0) {
                          viewerAnims.forEach(function(a) { lines.push('  - ' + a.name); });
                        }
                        lines.push('');

                        var hasVerdict = false;
                        skinningDebugReports.forEach(function(rpt) {
                          if (rpt.verdict) {
                            hasVerdict = true;
                            lines.push('>>> VERDICT [' + rpt.label + ']: ' + rpt.verdict.summary);
                            lines.push('    Full skin transform: ' + (rpt.verdict.fullSkinTransformOk ? 'OK' : 'FAILED'));
                            lines.push('    Vertex positions: ' + (rpt.verdict.vertexPositionOk ? 'OK' : 'FAILED'));
                          } else if (rpt.label === 'first-anim-frame' && rpt.vertexVerification) {
                            hasVerdict = true;
                            lines.push('>>> ANIMATED FRAME [' + rpt.label + ']: vertex displacement from bind-pose is expected');
                          }
                        });
                        if (hasVerdict) lines.push('');

                        // Skinning report summary
                        if (skinningReport) {
                          lines.push('[Skinning Report]');
                          lines.push('Meshes: ' + skinningReport.meshCount + '  Verts: ' + skinningReport.totalVerts);
                          lines.push('Sentinel: ' + skinningReport.totalSentinel + '  ZeroWt: ' + skinningReport.totalZeroWeight +
                            (skinningReport.totalRenormalized ? '  Renormalized: ' + skinningReport.totalRenormalized : ''));
                          lines.push('Scale: ' + (skinningReport.scaleApplied ? skinningReport.scaleFactor.toFixed(4) : 'none'));
                          if (skinningReport.meshes) {
                            skinningReport.meshes.forEach(function(m) {
                              lines.push('  ' + m.name + ': ' + m.vertexCount + ' verts, ' + m.boneCount + ' bones' +
                                (m.isStatic ? ' [STATIC]' : ''));
                            });
                          }
                          lines.push('');
                        }
                        // Track report summary
                        if (animTrackReport) {
                          lines.push('[Track Report]');
                          lines.push('Tracks: ' + animTrackReport.totalTracks + '  Bound: ' + animTrackReport.bound + '  Unbound: ' + animTrackReport.unbound);
                          lines.push('Pos: ' + animTrackReport.positionTracks + '  Rot: ' + animTrackReport.rotationTracks + '  Scale: ' + animTrackReport.scaleTracks);
                          if (animTrackReport.positionTracksStripped) lines.push('Pos stripped: ' + animTrackReport.positionTracksStripped);
                          if (animTrackReport.positionTracksRetargeted) lines.push('Pos retargeted: ' + animTrackReport.positionTracksRetargeted);
                          lines.push('');
                        }
                        // Debug reports
                        skinningDebugReports.forEach(function(rpt) {
                          // Multi-slot reports (from dumpSlotSkinningState)
                          if (rpt.isMultiSlot && rpt.slots) {
                            lines.push('[' + rpt.label + '] MULTI-SLOT (' + rpt.slotCount + ' slots)');
                            rpt.slots.forEach(function(slot) {
                              lines.push('');
                              lines.push('  --- Slot ' + slot.slotId + ' ---');
                              lines.push('  Playing: ' + slot.playing + '  Queue: ' + slot.animQueueLength);
                              if (slot.animNames && slot.animNames.length > 0) {
                                lines.push('  Anims: ' + slot.animNames.join(' → '));
                              }
                              lines.push('  Mixer time: ' + (slot.mixerTime != null ? slot.mixerTime.toFixed(3) : 'n/a'));
                              lines.push('  Root position: ' + slot.rootPosition + '  scale: ' + slot.rootScale);
                              if (slot.verdict) {
                                lines.push('  VERDICT: ' + slot.verdict.summary);
                              }
                              (slot.meshes || []).forEach(function(m) {
                                lines.push('  ' + m.name + ' (' + m.vertexCount + ' verts, ' + m.boneCount + ' bones) bindMode=' + m.bindMode);
                                lines.push('    worldPos: ' + m.meshWorldPos);
                                var fsc = m.fullSkinCheck;
                                if (fsc) lines.push('    Full shader: ' + fsc.bad + '/' + fsc.total + ' bad' + (fsc.worst ? ' worst: ' + fsc.worst + ' err=' + fsc.worstErr.toFixed(4) : ''));
                                if (m.keyBones) {
                                  m.keyBones.forEach(function(kb) {
                                    lines.push('    ' + kb.name + '[' + kb.idx + '] world=' + kb.worldPos + ' shaderErr=' + kb.fullShaderErr);
                                  });
                                }
                                if (m.sampleVerts) {
                                  m.sampleVerts.forEach(function(sv) {
                                    lines.push('    v' + sv.vi + ': wt=[' + sv.weights.join(',') + '] sum=' + sv.weightSum);
                                  });
                                }
                              });
                              if (slot.vertexVerification) {
                                var vv = slot.vertexVerification;
                                lines.push('  Vertex verify: ' + (vv.animated ? 'animated (displacement expected)' : vv.allPass ? 'ALL PASS' : 'FAIL maxErr=' + vv.maxError.toFixed(6)));
                              }
                            });
                            lines.push('');
                            return;
                          }
                          // Stitch timeline / generic lines reports
                          if (rpt.lines && rpt.lines.length > 0) {
                            lines.push('[' + rpt.label + ']' + (rpt.title ? ' ' + rpt.title : ''));
                            rpt.lines.forEach(function(l) { lines.push('  ' + l); });
                            lines.push('');
                            if (rpt.label !== 'transition-boundary') return;
                          }
                          // Transition boundary reports
                          if (rpt.label === 'transition-boundary' && rpt.transitions) {
                            lines.push('[transition-boundary] at t=' + rpt.globalTime);
                            rpt.transitions.forEach(function(tr) {
                              lines.push('  Slot ' + tr.slotId + ': clip ' + tr.fromClip + ' → ' + tr.toClip + ' at boundary=' + tr.boundary + 's pos=' + tr.rootPos);
                              (tr.activeAnims || []).forEach(function(aa) {
                                lines.push('    ' + aa.name + ': t=' + aa.time + ' w=' + aa.weight);
                              });
                            });
                            lines.push('');
                            return;
                          }
                          lines.push('[' + rpt.label + ']');
                          if (rpt.note) lines.push('NOTE: ' + rpt.note);
                          if (rpt.mismatches) {
                            if (rpt.retargetCount) lines.push('Retargeted ' + rpt.retargetCount + ' position track(s) to character proportions');
                            if (rpt.mismatches.length === 0) {
                              lines.push('No scale mismatch after retargeting');
                            } else {
                              rpt.mismatches.forEach(function(mm) {
                                lines.push(mm.bone + ': anim=' + mm.animPos + ' char=' + mm.charPos + ' ratio=' + mm.ratio);
                              });
                            }
                          }
                          if (rpt.bones) {
                            lines.push('Bone state (first anim frame):');
                            lines.push('bone | localPos | bindPos | worldPos | shaderTx | err (full shader) | rawErr (bone*IBM only)');
                            rpt.bones.forEach(function(b) {
                              lines.push(b.name + ' | ' + b.localPos + ' | ' + (b.bindPos || 'n/a') + ' | ' + b.worldPos +
                                ' | ' + b.skinTranslation + ' mag=' + b.skinTranslationMag +
                                ' | ' + b.err + (b.rawErr ? ' | raw=' + b.rawErr : ''));
                            });
                          }
                          if (rpt.meshes) {
                            rpt.meshes.forEach(function(m) {
                              lines.push(m.name + ' (' + m.vertexCount + ' verts, ' + m.boneCount + ' bones)');
                              lines.push('  bindMode: ' + m.bindMode);
                              lines.push('  bindMatrix: ' + m.bindMatrix);
                              lines.push('  bindMatrixInverse: ' + m.bindMatrixInverse);
                              lines.push('  meshWorldPos: ' + m.meshWorldPos);
                              var ibc = m.ibmIdentityCheck;
                              if (ibc) lines.push('  IBM identity check (intermediate bone*IBM vs I): ' +
                                ibc.bad + '/' + ibc.total + ' bad' + (ibc.worst ? ' worst: ' + ibc.worst + ' err=' + ibc.worstErr.toFixed(4) : ''));
                              var fsc = m.fullSkinCheck;
                              if (fsc) lines.push('  Full shader check (bindMatInv * bone*IBM * bindMat vs I): ' +
                                fsc.bad + '/' + fsc.total + ' bad' + (fsc.worst ? ' worst: ' + fsc.worst + ' err=' + fsc.worstErr.toFixed(4) : ''));
                              var uc = m.uniformityCheck;
                              if (uc) lines.push('  Uniformity (all bones same?): ' +
                                (uc.nonUniform === 0 ? 'UNIFORM (all ' + uc.total + ' match ' + uc.refBone + ')' : uc.nonUniform + '/' + uc.total + ' inconsistent') +
                                (uc.worstBone ? ' worst: ' + uc.worstBone + ' dev=' + uc.worstDeviation.toFixed(4) : ''));
                              if (m.weightFormat) {
                                lines.push('  Weight format: ' + m.weightFormat.type +
                                  (m.weightFormat.normalized ? ' (normalized — GPU divides by ' + (m.weightFormat.bytesPerElement === 1 ? '255' : '65535') + ')' : ' (float)'));
                              }
                              if (m.keyBones && m.keyBones.length > 0) {
                                lines.push('  Key Bones:');
                                lines.push('  name | localPos | worldPos | ibmBindPos | B*IBM err | fullShaderErr');
                                m.keyBones.forEach(function(kb) {
                                  lines.push('  ' + kb.name + '[' + kb.idx + '] | ' + kb.localPos + ' | ' + kb.worldPos +
                                    ' | ' + kb.ibmBindPos + ' | ' + kb.boneTimesIBM_err +
                                    (kb.fullShaderErr ? ' | shader=' + kb.fullShaderErr : ''));
                                });
                              }
                              if (m.sampleVerts && m.sampleVerts.length > 0) {
                                lines.push('  Sample Verts (weights shown as GPU-visible normalized [0-1]):');
                                m.sampleVerts.forEach(function(sv) {
                                  lines.push('  v' + sv.vi + ': idx=[' + sv.indices.join(',') + '] wt=[' + sv.weights.join(',') +
                                    '] sum=' + sv.weightSum + ' bones=[' + sv.boneNames.join(',') + ']');
                                });
                              }
                            });
                          }
                          if (rpt.vertexVerification) {
                            var vv = rpt.vertexVerification;
                            if (vv.animated) {
                              lines.push('[Vertex Positions (animated)] displacement from bind-pose (expected during animation):');
                            } else {
                              lines.push('[Vertex Position Verification] ' + (vv.allPass ? 'ALL PASS' : 'FAILED — maxErr=' + vv.maxError.toFixed(6)));
                            }
                            if (vv.verts) {
                              vv.verts.forEach(function(v) {
                                var statusStr = vv.animated ? ('disp=' + v.error) : (v.pass ? 'OK' : 'FAIL');
                                lines.push('  ' + v.mesh + ' v' + v.vi + ' (' + v.bone + '): expected=' + v.expected +
                                  ' actual=' + v.actual + ' err=' + v.error + ' wSum=' + v.weightSum + ' ' + statusStr);
                                if (v.debugIndices) {
                                  lines.push('    bones=[' + v.debugBoneNames.join(',') + '] idx=[' + v.debugIndices.join(',') +
                                    '] wt=[' + v.debugWeights.join(',') + ']');
                                }
                              });
                            }
                          }
                          lines.push('');
                        });
                        var text = lines.join('\n');
                        if (navigator.clipboard && navigator.clipboard.writeText) {
                          navigator.clipboard.writeText(text).then(function() {
                            alert('Debug info copied to clipboard (' + lines.length + ' lines)');
                          });
                        } else {
                          var ta = document.createElement('textarea');
                          ta.value = text;
                          document.body.appendChild(ta);
                          ta.select();
                          document.execCommand('copy');
                          document.body.removeChild(ta);
                          alert('Debug info copied to clipboard (' + lines.length + ' lines)');
                        }
                      }}
                      title="Copy essential debug info to clipboard"
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: '#1a2332', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid #3b82f6',
                        color: '#60a5fa', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span>Copy Debug</span>
                    </button>
                    <button
                      onClick={function() { setSkinningDebugReports([]); }}
                      title="Clear all debug reports"
                      style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        background: '#1e293b', borderRadius: 4,
                        padding: '5px 6px', border: '1px solid #334155',
                        color: '#64748b', cursor: 'pointer',
                        fontSize: 10, fontWeight: 600, transition: 'all 150ms ease' }}>
                      <span>Clear</span>
                    </button>
                  </div>
                </>)}

                {/* Vanilla Diagnostic Panel */}
                {vanillaDiag && (
                  <div style={{ marginBottom: 6, background: '#0f172a', borderRadius: 6,
                    border: '1px solid #22c55e', padding: 8 }}>
                    <div style={{ fontSize: 10, fontWeight: 700, color: '#4ade80', textTransform: 'uppercase',
                      letterSpacing: '0.06em', marginBottom: 4 }}>
                      GLB Consistency Check (Vanilla Mode)
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: 9 }}>
                      <span style={{ color: '#94a3b8' }}>Bones checked:</span>
                      <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{vanillaDiag.totalBones}</span>
                      <span style={{ color: '#94a3b8' }}>Deviate from identity:</span>
                      <span style={{ color: vanillaDiag.badBones > 0 ? '#f87171' : '#4ade80', fontWeight: 600 }}>
                        {vanillaDiag.badBones}
                      </span>
                      <span style={{ color: '#94a3b8' }}>Worst bone:</span>
                      <span style={{ color: '#fbbf24', fontWeight: 600 }}>
                        {vanillaDiag.worstBone} (err={vanillaDiag.worstError ? vanillaDiag.worstError.toFixed(4) : '?'})
                      </span>
                    </div>
                    <div style={{ fontSize: 8, color: vanillaDiag.badBones > 0 ? '#f87171' : '#4ade80', marginTop: 4 }}>
                      {vanillaDiag.badBones > 0
                        ? 'GLB data is INCONSISTENT: bone hierarchy does not match inverseBindMatrices. The GLB export is the root cause.'
                        : 'GLB data is CONSISTENT: bone hierarchy matches inverseBindMatrices. Problem is in post-load processing.'}
                    </div>
                  </div>
                )}

                {/* Skinning Report Panel */}
                {skinningReport && skinningReportOpen && (
                  <div style={{ marginBottom: 6, background: '#0f172a', borderRadius: 6,
                    border: '1px solid #334155', padding: 8, maxHeight: 350, overflowY: 'auto' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                        Skinning Report
                      </span>
                      <button onClick={function() { setSkinningReportOpen(false); }}
                        style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 12, padding: '0 2px' }}>
                        {'\u2715'}
                      </button>
                    </div>

                    {skinningReport.error ? (
                      <div style={{ color: '#f87171', fontSize: 10 }}>{skinningReport.error}</div>
                    ) : (
                      <div>
                        {/* Summary */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 10px', fontSize: 9, marginBottom: 6 }}>
                          <span style={{ color: '#94a3b8' }}>Meshes:</span>
                          <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{skinningReport.meshCount}</span>
                          <span style={{ color: '#94a3b8' }}>Total verts:</span>
                          <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{skinningReport.totalVerts.toLocaleString()}</span>
                          <span style={{ color: '#94a3b8' }}>Sentinel verts:</span>
                          <span style={{ color: skinningReport.totalSentinel > 0 ? '#f87171' : '#4ade80', fontWeight: 600 }}>
                            {skinningReport.totalSentinel.toLocaleString()}
                            {skinningReport.totalVerts > 0 && (' (' + (100 * skinningReport.totalSentinel / skinningReport.totalVerts).toFixed(1) + '%)')}
                          </span>
                          <span style={{ color: '#94a3b8' }}>Zero-weight verts:</span>
                          <span style={{ color: skinningReport.totalZeroWeight > 0 ? '#fbbf24' : '#4ade80', fontWeight: 600 }}>
                            {skinningReport.totalZeroWeight.toLocaleString()}
                          </span>
                          <span style={{ color: '#94a3b8' }}>Valid verts:</span>
                          <span style={{ color: '#4ade80', fontWeight: 600 }}>{skinningReport.totalValid.toLocaleString()}</span>
                          <span style={{ color: '#94a3b8' }}>Bone-0 dominant:</span>
                          <span style={{ color: skinningReport.totalBone0Dominant > 100 ? '#f87171' : '#e2e8f0', fontWeight: 600 }}>
                            {skinningReport.totalBone0Dominant.toLocaleString()}
                          </span>
                          {skinningReport.totalRenormalized > 0 && (
                            <>
                              <span style={{ color: '#94a3b8' }}>Renormalized:</span>
                              <span style={{ color: '#a78bfa', fontWeight: 600 }}>
                                {skinningReport.totalRenormalized.toLocaleString()} verts (weights rescaled to sum=1.0)
                              </span>
                            </>
                          )}
                          <span style={{ color: '#94a3b8' }}>Scale applied:</span>
                          <span style={{ color: skinningReport.scaleApplied ? '#fbbf24' : '#e2e8f0', fontWeight: 600 }}>
                            {skinningReport.scaleApplied ? ('Yes (' + skinningReport.scaleFactor.toFixed(4) + ')') : 'No (1.0)'}
                          </span>
                        </div>

                        {/* Pre-pass census (before repair) */}
                        {skinningReport.preCensus && (
                          <div style={{ background: '#1e293b', borderRadius: 4, padding: '4px 6px', marginBottom: 6 }}>
                            <div style={{ fontSize: 8, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase',
                              letterSpacing: '0.06em', marginBottom: 2 }}>Before Repair (raw GLB)</div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1px 10px', fontSize: 9 }}>
                              <span style={{ color: '#94a3b8' }}>Raw sentinel:</span>
                              <span style={{ color: '#f87171', fontWeight: 600 }}>
                                {skinningReport.preCensus.sentinel.toLocaleString()}
                                {skinningReport.preCensus.total > 0 &&
                                  (' (' + (100 * skinningReport.preCensus.sentinel / skinningReport.preCensus.total).toFixed(1) + '%)')}
                              </span>
                              <span style={{ color: '#94a3b8' }}>Raw zero-wt:</span>
                              <span style={{ color: '#fbbf24', fontWeight: 600 }}>
                                {skinningReport.preCensus.zeroWeight.toLocaleString()}
                              </span>
                            </div>
                          </div>
                        )}

                        {/* Per-mesh details */}
                        <div style={{ fontSize: 9, fontWeight: 700, color: '#475569', textTransform: 'uppercase',
                          letterSpacing: '0.06em', marginBottom: 3, borderTop: '1px solid #1e293b', paddingTop: 4 }}>
                          Per-Mesh Breakdown
                        </div>
                        {skinningReport.meshes.map(function(m) {
                          var hasProblem = m.sentinelCount > 0 || m.zeroWeightCount > 0 || m.bone0DominantCount > 50;
                          return (
                            <div key={m.index} style={{ marginBottom: 5, padding: '4px 5px', borderRadius: 4,
                              background: hasProblem ? '#1c1207' : '#0f172a',
                              border: '1px solid ' + (hasProblem ? '#78350f' : '#1e293b') }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                  {/* Mesh visibility toggle */}
                                  <button
                                    onClick={function() { viewerSend({ type: 'TOGGLE_MESH', meshIndex: m.index }); }}
                                    title={m.visible ? 'Hide this mesh' : 'Show this mesh'}
                                    style={{ width: 16, height: 16, borderRadius: 3, border: '1px solid #334155',
                                      background: m.visible ? '#1e293b' : '#0f172a',
                                      color: m.visible ? '#4ade80' : '#334155',
                                      cursor: 'pointer', fontSize: 9, padding: 0,
                                      display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    {m.visible ? '\u25C9' : '\u25CB'}
                                  </button>
                                  <span style={{ color: '#e2e8f0', fontWeight: 600, fontSize: 9 }}>
                                    {m.name}
                                  </span>
                                </div>
                                <span style={{ color: '#64748b', fontSize: 8 }}>
                                  {m.vertexCount.toLocaleString()} verts
                                  {m.isSkinned ? ' \u00B7 ' + m.boneCount + ' bones' : ' \u00B7 static'}
                                </span>
                              </div>
                              {m.isSkinned && (m.sentinelCount > 0 || m.zeroWeightCount > 0 || m.bone0DominantCount > 0) && (
                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
                                  {m.sentinelCount > 0 && (
                                    <span style={{ fontSize: 8, padding: '1px 4px', borderRadius: 3,
                                      background: '#7f1d1d', color: '#fca5a5' }}>
                                      sentinel: {m.sentinelCount}
                                    </span>
                                  )}
                                  {m.zeroWeightCount > 0 && (
                                    <span style={{ fontSize: 8, padding: '1px 4px', borderRadius: 3,
                                      background: '#78350f', color: '#fde68a' }}>
                                      zero-wt: {m.zeroWeightCount}
                                    </span>
                                  )}
                                  {m.bone0DominantCount > 0 && (
                                    <span style={{ fontSize: 8, padding: '1px 4px', borderRadius: 3,
                                      background: '#1e3a5f', color: '#93c5fd' }}>
                                      bone0: {m.bone0DominantCount}
                                    </span>
                                  )}
                                  {m.identityInverseCount > 0 && (
                                    <span style={{ fontSize: 8, padding: '1px 4px', borderRadius: 3,
                                      background: '#3b0764', color: '#d8b4fe' }}>
                                      ident-inv: {m.identityInverseCount}
                                    </span>
                                  )}
                                </div>
                              )}
                              {m.topBones && m.topBones.length > 0 && (
                                <div style={{ marginTop: 3, fontSize: 8, color: '#64748b' }}>
                                  <span style={{ fontWeight: 600 }}>Top bones: </span>
                                  {m.topBones.slice(0, 5).map(function(tb, i) {
                                    return (
                                      <span key={i}>
                                        {i > 0 && ', '}
                                        <span style={{ color: '#94a3b8' }}>{tb.name}</span>
                                        <span style={{ color: '#475569' }}>({tb.count})</span>
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Animation Track Report */}
                {animTrackReport && (
                  <div style={{ marginBottom: 6, background: '#0f172a', borderRadius: 6,
                    border: '1px solid #334155', padding: 8 }}>
                    <div style={{ fontSize: 10, fontWeight: 700, color: '#60a5fa', textTransform: 'uppercase',
                      letterSpacing: '0.06em', marginBottom: 4 }}>
                      Animation Track Binding
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 10px', fontSize: 9 }}>
                      <span style={{ color: '#94a3b8' }}>Total tracks:</span>
                      <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{animTrackReport.totalTracks}</span>
                      <span style={{ color: '#94a3b8' }}>Bound:</span>
                      <span style={{ color: '#4ade80', fontWeight: 600 }}>{animTrackReport.bound}</span>
                      <span style={{ color: '#94a3b8' }}>Unbound:</span>
                      <span style={{ color: animTrackReport.unbound > 0 ? '#f87171' : '#4ade80', fontWeight: 600 }}>
                        {animTrackReport.unbound}
                      </span>
                      <span style={{ color: '#94a3b8' }}>Position tracks:</span>
                      <span style={{ color: animTrackReport.posTracks > 0 ? '#fbbf24' : '#e2e8f0', fontWeight: 600 }}>
                        {animTrackReport.posTracks}
                      </span>
                      <span style={{ color: '#94a3b8' }}>Rotation tracks:</span>
                      <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{animTrackReport.rotTracks}</span>
                      <span style={{ color: '#94a3b8' }}>Scale tracks:</span>
                      <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{animTrackReport.scaleTracks}</span>
                      <span style={{ color: '#94a3b8' }}>Char bones:</span>
                      <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{animTrackReport.characterBoneCount}</span>
                      {animTrackReport.positionTracksStripped > 0 && (
                        <>
                          <span style={{ color: '#94a3b8' }}>Pos stripped:</span>
                          <span style={{ color: '#4ade80', fontWeight: 600 }}>{animTrackReport.positionTracksStripped}</span>
                        </>
                      )}
                      {animTrackReport.positionTracksRetargeted > 0 && (
                        <>
                          <span style={{ color: '#94a3b8' }}>Pos retargeted:</span>
                          <span style={{ color: '#a78bfa', fontWeight: 600 }}>{animTrackReport.positionTracksRetargeted}</span>
                        </>
                      )}
                    </div>
                    {animTrackReport.unboundNames && animTrackReport.unboundNames.length > 0 && (
                      <div style={{ marginTop: 4, fontSize: 8, color: '#f87171' }}>
                        <span style={{ fontWeight: 600 }}>Unbound: </span>
                        {animTrackReport.unboundNames.join(', ')}
                      </div>
                    )}
                    {animTrackReport.posTrackSamples && animTrackReport.posTrackSamples.length > 0 && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 8, fontWeight: 600, color: '#fbbf24', marginBottom: 2 }}>
                          Position track frame-0 values (scale check):
                        </div>
                        {animTrackReport.posTrackSamples.map(function(s, i) {
                          var mag = Math.sqrt(s.x*s.x + s.y*s.y + s.z*s.z);
                          return (
                            <div key={i} style={{ fontSize: 8, color: '#94a3b8', fontFamily: 'monospace' }}>
                              {s.bone}: ({s.x}, {s.y}, {s.z})
                              <span style={{ color: mag > 10 ? '#f87171' : '#4ade80', marginLeft: 4 }}>
                                mag={mag.toFixed(2)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Deep Skinning Debug Panel */}
                {skinningDebugReports.length > 0 && (
                  <div style={{ marginBottom: 6, background: '#0f172a', borderRadius: 6,
                    border: '1px solid #c084fc', padding: 8, maxHeight: 500, overflowY: 'auto' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, color: '#c084fc', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                        Deep Skinning Debug ({skinningDebugReports.length} reports)
                      </span>
                      <button onClick={function() { setSkinningDebugReports([]); }}
                        style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 12, padding: '0 2px' }}>
                        {'\u2715'}
                      </button>
                    </div>
                    {skinningDebugReports.map(function(rpt, ri) {
                      return (
                        <div key={ri} style={{ marginBottom: 8, borderBottom: '1px solid #1e293b', paddingBottom: 6 }}>
                          <div style={{ fontSize: 9, fontWeight: 700, color: '#a78bfa', marginBottom: 4 }}>
                            [{rpt.label}]
                          </div>

                          {/* Verdict banner */}
                          {rpt.verdict && (
                            <div style={{ marginBottom: 6, padding: '4px 8px', borderRadius: 4,
                              background: rpt.verdict.summary.startsWith('PASS') ? '#052e16' : rpt.verdict.summary.startsWith('WARN') ? '#422006' : '#450a0a',
                              border: '1px solid ' + (rpt.verdict.summary.startsWith('PASS') ? '#166534' : rpt.verdict.summary.startsWith('WARN') ? '#854d0e' : '#991b1b') }}>
                              <div style={{ fontSize: 10, fontWeight: 800,
                                color: rpt.verdict.summary.startsWith('PASS') ? '#4ade80' : rpt.verdict.summary.startsWith('WARN') ? '#fbbf24' : '#f87171' }}>
                                {rpt.verdict.summary}
                              </div>
                              <div style={{ fontSize: 8, color: '#94a3b8', marginTop: 2, display: 'flex', gap: 12 }}>
                                <span>Full skin transform: <span style={{ color: rpt.verdict.fullSkinTransformOk ? '#4ade80' : '#f87171', fontWeight: 700 }}>
                                  {rpt.verdict.fullSkinTransformOk ? 'OK' : 'FAILED'}</span></span>
                                <span>Vertex positions: <span style={{ color: rpt.verdict.vertexPositionOk ? '#4ade80' : '#f87171', fontWeight: 700 }}>
                                  {rpt.verdict.vertexPositionOk ? 'OK' : 'FAILED'}</span></span>
                              </div>
                            </div>
                          )}

                          {rpt.vertexVerification && (
                            <div style={{ marginBottom: 4 }}>
                              {rpt.vertexVerification.animated ? (
                                <div style={{ fontSize: 8, fontWeight: 600, color: '#a78bfa', marginBottom: 2 }}>
                                  Vertex Displacements (animated — displacement from bind-pose is expected):
                                </div>
                              ) : (
                                <div style={{ fontSize: 8, fontWeight: 600,
                                  color: rpt.vertexVerification.allPass ? '#4ade80' : '#f87171', marginBottom: 2 }}>
                                  Vertex Position Check: {rpt.vertexVerification.allPass ? 'ALL PASS' : 'FAILED — max err=' + rpt.vertexVerification.maxError.toFixed(6)}
                                </div>
                              )}
                              {rpt.vertexVerification.verts && rpt.vertexVerification.verts.map(function(v, vi) {
                                var isAnimated = rpt.vertexVerification.animated;
                                var lineColor = isAnimated ? '#94a3b8' : (v.pass ? '#94a3b8' : '#f87171');
                                var statusColor = isAnimated ? '#a78bfa' : (v.pass ? '#4ade80' : '#f87171');
                                var statusText = isAnimated ? ('disp=' + v.error) : (v.pass ? 'OK' : 'FAIL');
                                return (
                                  <div key={vi} style={{ fontSize: 7, fontFamily: 'monospace', color: lineColor }}>
                                    <span style={{ color: '#64748b' }}>{v.mesh}</span>
                                    {' v' + v.vi + ' (' + v.bone + '): '}
                                    <span style={{ color: statusColor, fontWeight: 700 }}>
                                      {statusText}
                                    </span>
                                    {' wSum=' + v.weightSum}
                                    {(isAnimated || !v.pass) && (<span> bind={v.expected} pos={v.actual}</span>)}
                                    {v.debugIndices && (
                                      <div style={{ paddingLeft: 16, color: '#fbbf24', fontSize: 7 }}>
                                        bones=[{v.debugBoneNames.join(',')}] idx=[{v.debugIndices.join(',')}] wt=[{v.debugWeights.join(',')}]
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Scale mismatch report */}
                          {rpt.mismatches && (
                            <div style={{ marginBottom: 4 }}>
                              {rpt.retargetCount > 0 && (
                                <div style={{ fontSize: 8, fontWeight: 600, color: '#a78bfa', marginBottom: 2 }}>
                                  Retargeted {rpt.retargetCount} position track(s) to character proportions
                                </div>
                              )}
                              <div style={{ fontSize: 8, fontWeight: 600, color: rpt.mismatches.length > 0 ? '#f87171' : '#4ade80' }}>
                                {rpt.mismatches.length > 0
                                  ? 'SCALE MISMATCH DETECTED (post-retarget) in ' + rpt.mismatches.length + ' position tracks:'
                                  : 'No scale mismatch after retargeting'}
                              </div>
                              {rpt.mismatches.map(function(mm, mi) {
                                return (
                                  <div key={mi} style={{ fontSize: 8, fontFamily: 'monospace', color: '#f87171', marginTop: 2 }}>
                                    <span style={{ color: '#fbbf24' }}>{mm.bone}</span>
                                    : anim={mm.animPos} char={mm.charPos} ratio=
                                    <span style={{ color: '#f87171', fontWeight: 700 }}>{mm.ratio}</span>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* First anim frame bones */}
                          {rpt.bones && (
                            <div>
                              <div style={{ fontSize: 8, fontWeight: 600, color: '#60a5fa', marginBottom: 2 }}>
                                Bone state (first anim frame):
                              </div>
                              {rpt.note && (
                                <div style={{ fontSize: 7, color: '#64748b', fontStyle: 'italic', marginBottom: 2 }}>{rpt.note}</div>
                              )}
                              <div style={{ display: 'grid', gridTemplateColumns: 'auto auto auto auto auto auto auto', gap: '1px 6px', fontSize: 7, fontFamily: 'monospace' }}>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>bone</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>localPos</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>bindPos</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>worldPos</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>shaderTx</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>err (shader)</span>
                                <span style={{ color: '#64748b', fontWeight: 700 }}>rawErr</span>
                                {rpt.bones.map(function(b, bi) {
                                  var errNum = parseFloat(b.err);
                                  var rawErrNum = b.rawErr ? parseFloat(b.rawErr) : errNum;
                                  return (
                                    <React.Fragment key={bi}>
                                      <span style={{ color: '#fbbf24' }}>{b.name}</span>
                                      <span style={{ color: '#94a3b8' }}>{b.localPos}</span>
                                      <span style={{ color: b.bindPos !== 'n/a' ? '#a78bfa' : '#475569' }}>{b.bindPos || 'n/a'}</span>
                                      <span style={{ color: '#94a3b8' }}>{b.worldPos}</span>
                                      <span style={{ color: errNum > 1 ? '#f87171' : '#94a3b8' }}>
                                        {b.skinTranslation} mag={b.skinTranslationMag}
                                      </span>
                                      <span style={{ color: errNum > 1 ? '#f87171' : errNum > 0.1 ? '#fbbf24' : '#4ade80', fontWeight: 700 }}>
                                        {b.err}
                                      </span>
                                      <span style={{ color: rawErrNum > 1 ? '#f87171' : '#475569', fontSize: 6 }}>
                                        {b.rawErr || b.err}
                                      </span>
                                    </React.Fragment>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Hierarchy dump */}
                          {rpt.hierarchy && (
                            <div style={{ marginBottom: 4 }}>
                              <div style={{ fontSize: 8, fontWeight: 600, color: '#38bdf8', marginBottom: 2 }}>
                                Scene Hierarchy (first 30 nodes):
                              </div>
                              {rpt.hierarchy.map(function(h, hi) {
                                return (
                                  <div key={hi} style={{ fontSize: 7, fontFamily: 'monospace', color: '#94a3b8' }}>
                                    <span style={{ color: h.type.includes('SkinnedMesh') ? '#f87171' : h.type.includes('Bone') ? '#fbbf24' : '#64748b' }}>
                                      {h.name}
                                    </span>
                                    <span style={{ color: '#475569' }}>{h.type}</span>
                                    {' pos=' + h.pos + ' wPos=' + h.worldPos}
                                    {' parent=' + h.parentName}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Multi-slot first-frame / manual reports */}
                          {rpt.isMultiSlot && rpt.slots && (
                            <div style={{ marginBottom: 4 }}>
                              <div style={{ fontSize: 8, fontWeight: 700, color: '#60a5fa', marginBottom: 3 }}>
                                Multi-Slot ({rpt.slotCount} characters) — t={rpt.globalTime || '0'}
                              </div>
                              {rpt.slots.map(function(slot, si) {
                                return (
                                  <div key={si} style={{ marginBottom: 4, padding: 4, background: '#0f172a', borderRadius: 4, border: '1px solid #1e293b' }}>
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#fbbf24', marginBottom: 2 }}>
                                      Slot {slot.slotId} — mixer t={slot.mixerTime || 'n/a'} — pos={slot.rootPos || 'n/a'}
                                    </div>
                                    {slot.activeAnims && slot.activeAnims.length > 0 && (
                                      <div style={{ marginBottom: 2 }}>
                                        {slot.activeAnims.map(function(aa, ai) {
                                          return (
                                            <div key={ai} style={{ fontSize: 7, fontFamily: 'monospace', color: '#94a3b8' }}>
                                              {aa.name}: t={aa.time}/{aa.duration} w={aa.weight} {aa.enabled ? '' : <span style={{ color: '#f87171' }}>[disabled]</span>}
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                    {slot.keyBones && slot.keyBones.length > 0 && (
                                      <div style={{ display: 'grid', gridTemplateColumns: 'auto auto auto', gap: '1px 6px', fontSize: 7, fontFamily: 'monospace' }}>
                                        {slot.keyBones.map(function(kb, kbi) {
                                          var errNum = parseFloat(kb.err);
                                          return (
                                            <React.Fragment key={kbi}>
                                              <span style={{ color: '#fbbf24' }}>{kb.name}</span>
                                              <span style={{ color: '#94a3b8' }}>{kb.worldPos}</span>
                                              <span style={{ color: errNum > 1 ? '#f87171' : errNum > 0.1 ? '#fbbf24' : '#4ade80', fontWeight: 700 }}>{kb.err}</span>
                                            </React.Fragment>
                                          );
                                        })}
                                      </div>
                                    )}
                                    {slot.verdict && (
                                      <div style={{ fontSize: 7, fontWeight: 700, marginTop: 2,
                                        color: slot.verdict.summary.startsWith('PASS') ? '#4ade80' : slot.verdict.summary.startsWith('WARN') ? '#fbbf24' : '#f87171' }}>
                                        {slot.verdict.summary}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Stitch timeline (frame-by-frame root+pelvis around boundaries) */}
                          {rpt.label === 'stitch-timeline' && rpt.lines && (
                            <div style={{ marginBottom: 4 }}>
                              <div style={{ fontSize: 8, fontWeight: 700, color: '#22d3ee', marginBottom: 3 }}>
                                {rpt.title || 'Stitch Timeline'}
                              </div>
                              <div style={{ fontFamily: 'monospace', fontSize: 7, color: '#cbd5e1', whiteSpace: 'pre', lineHeight: 1.5,
                                background: '#0c1222', padding: 4, borderRadius: 4, border: '1px solid #164e63', maxHeight: 200, overflowY: 'auto' }}>
                                {rpt.lines.join('\n')}
                              </div>
                            </div>
                          )}

                          {/* Generic lines-based reports (clip-advance etc.) */}
                          {rpt.lines && rpt.label !== 'stitch-timeline' && (
                            <div style={{ marginBottom: 4 }}>
                              {rpt.title && (
                                <div style={{ fontSize: 8, fontWeight: 700, color: '#a78bfa', marginBottom: 3 }}>
                                  {rpt.title}
                                </div>
                              )}
                              <div style={{ fontFamily: 'monospace', fontSize: 7, color: '#cbd5e1', whiteSpace: 'pre', lineHeight: 1.4,
                                background: '#0f172a', padding: 4, borderRadius: 4 }}>
                                {rpt.lines.join('\n')}
                              </div>
                            </div>
                          )}

                          {/* Transition boundary reports */}
                          {rpt.label === 'transition-boundary' && rpt.transitions && (
                            <div style={{ marginBottom: 4 }}>
                              <div style={{ fontSize: 8, fontWeight: 700, color: '#fb923c', marginBottom: 3 }}>
                                Clip Transition at t={rpt.globalTime}
                              </div>
                              {rpt.transitions.map(function(tr, ti) {
                                return (
                                  <div key={ti} style={{ marginBottom: 3, padding: 3, background: '#1a1410', borderRadius: 4, border: '1px solid #92400e44' }}>
                                    <div style={{ fontSize: 7, fontWeight: 700, color: '#fbbf24' }}>
                                      Slot {tr.slotId} — clip {tr.fromClip} → {tr.toClip} at boundary={tr.boundary}s — pos={tr.rootPos}
                                    </div>
                                    {tr.activeAnims && tr.activeAnims.map(function(aa, ai) {
                                      return (
                                        <div key={ai} style={{ fontSize: 7, fontFamily: 'monospace', color: '#94a3b8' }}>
                                          {aa.name}: t={aa.time} w={aa.weight}
                                        </div>
                                      );
                                    })}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {/* Per-mesh detailed info */}
                          {rpt.meshes && rpt.meshes.map(function(m, mi) {
                            return (
                              <div key={mi} style={{ marginBottom: 4, padding: 4, background: '#1e293b', borderRadius: 4 }}>
                                <div style={{ fontSize: 8, fontWeight: 700, color: '#f59e0b', marginBottom: 2 }}>
                                  {m.name} ({m.vertexCount} verts, {m.boneCount} bones)
                                </div>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1px 8px', fontSize: 7, fontFamily: 'monospace' }}>
                                  <span style={{ color: '#94a3b8' }}>bindMode:</span>
                                  <span style={{ color: m.bindMode === 'AttachedBindMode' ? '#4ade80' : '#f87171', fontWeight: 600 }}>{m.bindMode}</span>
                                  <span style={{ color: '#94a3b8' }}>bindMatrix:</span>
                                  <span style={{ color: '#e2e8f0', wordBreak: 'break-all' }}>{m.bindMatrix}</span>
                                  <span style={{ color: '#94a3b8' }}>bindMatrixInverse:</span>
                                  <span style={{ color: '#e2e8f0', wordBreak: 'break-all' }}>{m.bindMatrixInverse}</span>
                                  <span style={{ color: '#94a3b8' }}>meshWorldPos:</span>
                                  <span style={{ color: '#e2e8f0' }}>{m.meshWorldPos}</span>
                                  <span style={{ color: '#94a3b8' }}>IBM identity check (bone*IBM vs I):</span>
                                  <span style={{ color: m.ibmIdentityCheck.bad > 0 ? '#fbbf24' : '#4ade80', fontWeight: 600 }}>
                                    {m.ibmIdentityCheck.bad}/{m.ibmIdentityCheck.total}
                                    {m.ibmIdentityCheck.bad > 0 && m.ibmIdentityCheck.bad === m.ibmIdentityCheck.total
                                      ? ' (all uniform — expected with autoFrame)'
                                      : m.ibmIdentityCheck.bad > 0 ? ' bad' : ' OK'}
                                    {m.ibmIdentityCheck.worst && (' worst: ' + m.ibmIdentityCheck.worst + ' err=' + m.ibmIdentityCheck.worstErr.toFixed(4))}
                                  </span>
                                  {m.fullSkinCheck && (<>
                                    <span style={{ color: '#94a3b8' }}>Full shader check (bindMatInv*bone*IBM*bindMat):</span>
                                    <span style={{ color: m.fullSkinCheck.bad > 0 ? '#f87171' : '#4ade80', fontWeight: 700 }}>
                                      {m.fullSkinCheck.bad}/{m.fullSkinCheck.total} {m.fullSkinCheck.bad > 0 ? 'FAILED' : 'ALL PASS'}
                                      {m.fullSkinCheck.worst && m.fullSkinCheck.bad > 0 && (' worst: ' + m.fullSkinCheck.worst + ' err=' + m.fullSkinCheck.worstErr.toFixed(4))}
                                    </span>
                                  </>)}
                                  {m.uniformityCheck && (<>
                                    <span style={{ color: '#94a3b8' }}>Uniformity (all bones same?):</span>
                                    <span style={{ color: m.uniformityCheck.nonUniform > 0 ? '#f87171' : '#4ade80', fontWeight: 700 }}>
                                      {m.uniformityCheck.nonUniform > 0
                                        ? 'INCONSISTENT: ' + m.uniformityCheck.nonUniform + '/' + m.uniformityCheck.total + ' deviate from ' + m.uniformityCheck.refBone
                                        : 'UNIFORM (all ' + m.uniformityCheck.total + ' match ' + m.uniformityCheck.refBone + ')'}
                                      {m.uniformityCheck.worstDeviation > 0 && (
                                        ' worst: ' + m.uniformityCheck.worstBone + ' dev=' + m.uniformityCheck.worstDeviation.toFixed(4)
                                      )}
                                    </span>
                                  </>)}
                                  {m.weightFormat && (<>
                                    <span style={{ color: '#94a3b8' }}>Weight storage:</span>
                                    <span style={{ color: '#e2e8f0' }}>
                                      {m.weightFormat.type}
                                      {m.weightFormat.normalized
                                        ? ' (normalized — GPU divides by ' + (m.weightFormat.bytesPerElement === 1 ? '255' : m.weightFormat.bytesPerElement === 2 ? '65535' : '?') + ')'
                                        : ' (float, raw values)'}
                                    </span>
                                  </>)}
                                </div>

                                {/* Key bones table */}
                                {m.keyBones && m.keyBones.length > 0 && (
                                  <div style={{ marginTop: 4 }}>
                                    <div style={{ fontSize: 7, fontWeight: 600, color: '#fbbf24', marginBottom: 2 }}>Key Bones:</div>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'auto auto auto auto auto auto', gap: '1px 4px', fontSize: 7, fontFamily: 'monospace' }}>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>name</span>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>localPos</span>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>worldPos</span>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>ibmBindPos</span>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>B*IBM err</span>
                                      <span style={{ color: '#64748b', fontWeight: 700 }}>shader err</span>
                                      {m.keyBones.map(function(kb, kbi) {
                                        var kbErr = parseFloat(kb.boneTimesIBM_err);
                                        var shaderErr = kb.fullShaderErr ? parseFloat(kb.fullShaderErr) : kbErr;
                                        return (
                                          <React.Fragment key={kbi}>
                                            <span style={{ color: '#fbbf24' }}>{kb.name}[{kb.idx}]</span>
                                            <span style={{ color: '#94a3b8' }}>{kb.localPos}</span>
                                            <span style={{ color: '#94a3b8' }}>{kb.worldPos}</span>
                                            <span style={{ color: '#94a3b8' }}>{kb.ibmBindPos}</span>
                                            <span style={{ color: kbErr > 1 ? '#f87171' : kbErr > 0.1 ? '#fbbf24' : '#4ade80' }}>
                                              {kb.boneTimesIBM_err}
                                            </span>
                                            <span style={{ color: shaderErr > 0.1 ? '#f87171' : '#4ade80', fontWeight: 700 }}>
                                              {kb.fullShaderErr || '-'}
                                            </span>
                                          </React.Fragment>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}

                                {/* Sample vertices */}
                                {m.sampleVerts && m.sampleVerts.length > 0 && (
                                  <div style={{ marginTop: 4 }}>
                                    <div style={{ fontSize: 7, fontWeight: 600, color: '#94a3b8', marginBottom: 2 }}>
                                      Sample Verts
                                      {m.weightFormat && m.weightFormat.normalized && (
                                        <span style={{ color: '#64748b', fontWeight: 400 }}> (weights normalized to [0-1])</span>
                                      )}:
                                    </div>
                                    {m.sampleVerts.map(function(sv, svi) {
                                      var wSum = parseFloat(sv.weightSum || '0');
                                      var sumOk = wSum > 0.99 && wSum < 1.01;
                                      return (
                                        <div key={svi} style={{ fontSize: 7, fontFamily: 'monospace', color: '#64748b' }}>
                                          v{sv.vi}: idx=[{sv.indices.join(',')}] wt=[{sv.weights.join(',')}]
                                          {sv.weightSum && (
                                            <span style={{ color: sumOk ? '#4ade80' : '#f87171', fontWeight: 600 }}>
                                              {' sum=' + sv.weightSum}
                                            </span>
                                          )}
                                          {' bones=[' + sv.boneNames.join(',') + ']'}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Layer toggle list */}
                {viewerLoadedLayers.length > 1 && (
                  <div style={{ marginBottom: 6 }}>
                    <div style={{ fontSize: 9, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }}>Layers</div>
                    {viewerLoadedLayers.map(function(layer) {
                      var layerColor = layer.key === 'body' ? '#34d399' : /cloth|upper|lower|vest|knick|boot|scarf/i.test(layer.key) ? '#60a5fa'
                        : /hair|head/i.test(layer.key) ? '#f472b6' : /accessor|goggle|hat/i.test(layer.key) ? '#fbbf24' : '#94a3b8';
                      return (
                        <div key={layer.key} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '2px 0' }}>
                          <button
                            onClick={function() { viewerSend({ type: 'TOGGLE_LAYER', layerKey: layer.key }); }}
                            title={layer.visible ? 'Hide layer' : 'Show layer'}
                            style={{ width: 18, height: 18, borderRadius: 3, border: '1px solid #334155',
                              background: layer.visible ? '#1e293b' : '#0f172a', color: layer.visible ? layerColor : '#334155',
                              cursor: 'pointer', fontSize: 11, lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
                              padding: 0, flexShrink: 0 }}>
                            {layer.visible ? '👁' : '—'}
                          </button>
                          <span style={{ fontSize: 9, color: layerColor, background: '#1e293b', borderRadius: 2,
                            padding: '1px 4px', flexShrink: 0, textTransform: 'uppercase', fontWeight: 700 }}>
                            {layer.key}
                          </span>
                          <span style={{ flex: 1, fontSize: 10, color: layer.visible ? '#cbd5e1' : '#475569',
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {layer.name}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* ── Quick-load proxy body (clean SKEL_Metahuman_Body, no AC_ issues) ── */}
                <div style={{ fontSize: 9, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 3 }}>Quick Load</div>
                <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
                  <button
                    disabled={viewerGlbExporting || ueStatus !== 'connected'}
                    onClick={function() { loadCharacterMeshPath('/Game/RiggedObjects/Characters/Human/BodyTemplates/SK_m_med_nrw_rig', 'body', 'Male Proxy'); }}
                    style={{ flex: 1, fontSize: 10, padding: '5px 6px', borderRadius: 4,
                      border: '1px solid #334155', background: '#1e293b', color: '#60a5fa',
                      cursor: 'pointer', fontWeight: 600,
                      opacity: (ueStatus === 'connected' && !viewerGlbExporting) ? 1 : 0.4 }}>
                    Male Body
                  </button>
                  <button
                    disabled={viewerGlbExporting || ueStatus !== 'connected'}
                    onClick={function() { loadCharacterMeshPath('/Game/RiggedObjects/Characters/Human/BodyTemplates/SK_f_med_nrw_rig', 'body', 'Female Proxy'); }}
                    style={{ flex: 1, fontSize: 10, padding: '5px 6px', borderRadius: 4,
                      border: '1px solid #334155', background: '#1e293b', color: '#f472b6',
                      cursor: 'pointer', fontWeight: 600,
                      opacity: (ueStatus === 'connected' && !viewerGlbExporting) ? 1 : 0.4 }}>
                    Female Body
                  </button>
                </div>

                {/* ── Paste any UE path or file path ── */}
                <div style={{ fontSize: 10, color: '#64748b', marginBottom: 4 }}>Paste asset path (AC_, SK_, or file path):</div>
                <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                  <input
                    value={viewerCharPathInput}
                    onChange={function(e) { setViewerCharPathInput(e.target.value); setViewerCharOptions(null); }}
                    onKeyDown={function(e) { if (e.key === 'Enter') handleResolveCharacterPath(); }}
                    placeholder="D:\sun-dev\...\AC_PoppySweeting.uasset"
                    style={{ flex: 1, fontSize: 10, padding: '4px 6px', background: '#0f172a', border: '1px solid #334155',
                      borderRadius: 4, color: '#e2e8f0', minWidth: 0 }}
                  />
                  <button
                    disabled={!viewerCharPathInput.trim() || viewerCharResolving || viewerGlbExporting || ueStatus !== 'connected'}
                    onClick={handleResolveCharacterPath}
                    title={ueStatus !== 'connected' ? 'UE must be connected' : 'Resolve & load character'}
                    style={{ padding: '4px 8px', fontSize: 11, borderRadius: 4, border: '1px solid #6366f1',
                      background: '#312e81', color: '#a5b4fc', cursor: 'pointer', flexShrink: 0,
                      opacity: (ueStatus === 'connected' && !viewerCharResolving && !viewerGlbExporting && viewerCharPathInput.trim()) ? 1 : 0.4 }}>
                    {viewerCharResolving ? '…' : '↗'}
                  </button>
                </div>

                {/* Multi-layer mesh picker (e.g. body + clothing from AC asset) */}
                {viewerCharOptions && viewerCharOptions.meshes && viewerCharOptions.meshes.length > 0 && (
                  <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: 5, padding: '6px 8px', marginBottom: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 5 }}>
                      <span style={{ fontSize: 10, color: '#94a3b8', flex: 1 }}>
                        {viewerCharOptions.meshes.length} mesh layer(s) found:
                      </span>
                      <button disabled={viewerGlbExporting}
                        onClick={function() { loadAllCharacterLayers(viewerCharOptions.meshes,
                          viewerCharPathInput.split('/').pop().split('.')[0].replace(/^AC_|^SMIC_/, '')); }}
                        style={{ fontSize: 10, padding: '2px 8px', borderRadius: 3,
                          border: '1px solid #6366f1', background: '#312e81', color: '#a5b4fc', cursor: 'pointer' }}>
                        ↗ Load All
                      </button>
                    </div>
                    {viewerCharOptions.meshes.map(function(m, i) {
                      var layerColor = m.layer === 'body' ? '#34d399' : m.layer === 'clothing' ? '#60a5fa' : m.layer === 'hair' ? '#f472b6' : '#94a3b8';
                      return (
                        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                          <span style={{ fontSize: 9, color: layerColor, background: '#1e293b', borderRadius: 2,
                            padding: '1px 4px', flexShrink: 0, textTransform: 'uppercase', fontWeight: 700 }}>
                            {m.layer || 'body'}
                          </span>
                          <span style={{ flex: 1, fontSize: 10, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={m.path}>{m.name}</span>
                          <button disabled={viewerGlbExporting}
                            onClick={function() { loadCharacterMeshPath(m.path, m.layer || 'body', m.name); }}
                            style={{ fontSize: 9, padding: '2px 6px', borderRadius: 3,
                              border: '1px solid #475569', background: '#1e293b', color: '#94a3b8', cursor: 'pointer', flexShrink: 0 }}>
                            ↗
                          </button>
                        </div>
                      );
                    })}
                    {viewerCharOptions.warning && (
                      <div style={{ fontSize: 9, color: '#fbbf24', marginTop: 3 }}>{viewerCharOptions.warning}</div>
                    )}
                  </div>
                )}
                {viewerCharOptions && viewerCharOptions.meshes && viewerCharOptions.meshes.length === 0 && viewerCharOptions.warning && (
                  <div style={{ fontSize: 10, color: '#f87171', marginBottom: 4, lineHeight: 1.4 }}>
                    {viewerCharOptions.warning}
                    {viewerCharOptions.debug && viewerCharOptions.debug.length > 0 && (
                      <div style={{ marginTop: 3, color: '#fbbf24', fontSize: 9, fontFamily: 'monospace' }}>
                        {viewerCharOptions.debug.map(function(s, i) { return <div key={i}>{s}</div>; })}
                      </div>
                    )}
                  </div>
                )}

                {/* ── Quick-load defaults ── */}
                <div style={{ fontSize: 10, color: '#475569', marginTop: 6, marginBottom: 3 }}>Or use configured default:</div>
                <button
                  disabled={viewerGlbExporting || ueStatus !== 'connected' || !config.skeletonPathFemale}
                  onClick={async function() {
                    var path = config.skeletonPathFemale || CONFIG_DEFAULTS.skeletonPathFemale;
                    var baseName = path.split('/').pop();
                    // AC_ assets need the full resolver (body + clothing SMIC layers)
                    if (/^AC_/i.test(baseName)) {
                      setViewerCharPathInput(path);
                      setViewerCharResolving(true);
                      setViewerCharOptions(null);
                      try {
                        var res = await bridgeRef.current.resolveCharacterAsset(path);
                        var meshes = (res && res.meshes) || [];
                        if (meshes.length === 0) {
                          showToast((res && res.warning) || 'No meshes found for: ' + path, 'warn');
                          setViewerCharOptions(res || { meshes: [], warning: 'Nothing found' });
                        } else if (meshes.length === 1) {
                          await loadCharacterMeshPath(meshes[0].path, meshes[0].layer || 'body', meshes[0].name);
                        } else {
                          setViewerCharOptions(res);
                          // Auto-load all layers without waiting for user click
                          loadAllCharacterLayers(meshes, baseName.replace(/^AC_/, ''));
                        }
                      } catch(e) { showToast('Resolve failed: ' + e.message, 'warn'); }
                      finally { setViewerCharResolving(false); }
                    } else {
                      await loadCharacterMeshPath(path, 'body');
                    }
                  }}
                  style={{ marginTop: 2, width: '100%', padding: '5px 0', fontSize: 11, borderRadius: 5,
                    border: '1px solid #4f46e5', background: '#1e1b4b', color: '#a5b4fc',
                    cursor: ueStatus === 'connected' ? 'pointer' : 'not-allowed', opacity: ueStatus === 'connected' ? 1 : 0.5 }}>
                  {viewerCharResolving ? '…' : '♀ Poppy Sweeting'}
                </button>
                <button
                  disabled={viewerGlbExporting || ueStatus !== 'connected' || !config.skeletonPathMale}
                  onClick={async function() {
                    var path = config.skeletonPathMale || CONFIG_DEFAULTS.skeletonPathMale;
                    var baseName = path.split('/').pop();
                    if (/^AC_/i.test(baseName)) {
                      setViewerCharPathInput(path);
                      setViewerCharResolving(true);
                      setViewerCharOptions(null);
                      try {
                        var res = await bridgeRef.current.resolveCharacterAsset(path);
                        var meshes = (res && res.meshes) || [];
                        if (meshes.length === 0) {
                          showToast((res && res.warning) || 'No meshes found', 'warn');
                        } else if (meshes.length === 1) {
                          await loadCharacterMeshPath(meshes[0].path, meshes[0].layer || 'body', meshes[0].name);
                        } else {
                          loadAllCharacterLayers(meshes, baseName.replace(/^AC_/, ''));
                        }
                      } catch(e) { showToast('Resolve failed: ' + e.message, 'warn'); }
                      finally { setViewerCharResolving(false); }
                    } else {
                      await loadCharacterMeshPath(path, 'body');
                    }
                  }}
                  style={{ marginTop: 4, width: '100%', padding: '5px 0', fontSize: 11, borderRadius: 5,
                    border: '1px solid #1d4ed8', background: '#1e3a5f', color: '#60a5fa',
                    cursor: ueStatus === 'connected' ? 'pointer' : 'not-allowed', opacity: ueStatus === 'connected' ? 1 : 0.5 }}>
                  ♂ Male Template
                </button>
                {viewerGlbProgress && (
                  <div style={{ fontSize: 10, color: '#60a5fa', marginTop: 4, textAlign: 'center' }}>{viewerGlbProgress}</div>
                )}
              </div>

              {/* Animations */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.08em', flex: 1 }}>
                    Animations ({viewerAnims.length})
                  </div>
                  {viewerAnims.length > 0 && (
                    <button onClick={function() {
                      viewerAnims.forEach(function(a) { viewerSend({ type: 'REMOVE_ANIMATION', id: a.id }); });
                      setViewerAnims([]);
                      setViewerSlotCharPaths({});
                    }} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: 10 }}>Clear all</button>
                  )}
                </div>
                {viewerAnims.length === 0 && (
                  <div style={{ fontSize: 11, color: '#475569', lineHeight: 1.5, padding: '4px 0' }}>
                    No animations yet.
                    <br />
                    {ueStatus === 'connected'
                      ? 'In Catalog, expand an ARK and click the green \u2192 3D button on any animation.'
                      : 'Connect UE first, then use \u2192 3D in the Catalog.'}
                  </div>
                )}
                {viewerAnims.length === 0 && sequence.some(function(c) { return c.uePath; }) && ueStatus === 'connected' && (
                  <button
                    disabled={viewerGlbExporting}
                    onClick={handleSendSequenceToViewer}
                    style={{ marginTop: 6, width: '100%', padding: '5px 0', fontSize: 11, borderRadius: 5,
                      border: '1px solid #4f46e5', background: '#1e1b4b', color: '#a5b4fc',
                      cursor: 'pointer', opacity: viewerGlbExporting ? 0.5 : 1 }}>
                    {viewerGlbExporting ? '⏳ Sending…' : '⬆ Send Sequence (' + sequence.filter(function(c) { return c.uePath; }).length + ') to Viewer'}
                  </button>
                )}
                {viewerAnims.map(function(a, i) {
                  return (
                    <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px', background: '#1a2235', borderRadius: 4, marginBottom: 3, border: '1px solid #1e293b' }}>
                      <span style={{ fontSize: 9, color: '#475569', minWidth: 14, textAlign: 'right' }}>{i + 1}</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 10, color: '#cbd5e1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
                        {a.slot && <div style={{ fontSize: 9, color: '#64748b' }}>{a.slot}</div>}
                        {a.duration > 0 && <div style={{ fontSize: 9, color: '#475569' }}>{a.duration.toFixed(2)}s</div>}
                      </div>
                      <button onClick={function() {
                        viewerSend({ type: 'REMOVE_ANIMATION', id: a.id });
                        setViewerAnims(function(prev) { return prev.filter(function(x) { return x.id !== a.id; }); });
                      }} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 12, padding: '0 2px', flexShrink: 0 }}>×</button>
                    </div>
                  );
                })}
              </div>

              {/* Scene Characters — show when multi-slot characters are loaded */}
              {(function() {
                var slotNums = [];
                var seen = {};
                viewerAnims.forEach(function(a) {
                  if (a.characterSlot != null && !seen[a.characterSlot]) {
                    seen[a.characterSlot] = true;
                    slotNums.push(a.characterSlot);
                  }
                });
                if (slotNums.length < 2) return null;
                return (
                  <div style={{ marginBottom: 14 }}>
                    <div style={{ fontSize: 10, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>
                      Scene Characters ({slotNums.length})
                    </div>
                    <div style={{ fontSize: 9, color: '#64748b', marginBottom: 6 }}>Click a character in the viewer or use buttons below to move/rotate them.</div>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 4 }}>
                      {slotNums.map(function(sn) {
                        var isActive = viewerSelectedSlot === sn;
                        return (
                          <button key={sn}
                            onClick={function() {
                              if (isActive) {
                                viewerSend({ type: 'DESELECT_ALL' });
                              } else {
                                viewerSend({ type: 'SELECT_SLOT', slotId: sn });
                              }
                            }}
                            style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px',
                              borderRadius: 5, fontSize: 10, fontWeight: 600, cursor: 'pointer',
                              transition: 'all 150ms ease',
                              background: isActive ? '#1c3026' : '#1e293b',
                              border: '1px solid ' + (isActive ? '#22c55e' : '#334155'),
                              color: isActive ? '#4ade80' : '#94a3b8' }}>
                            <span style={{ fontSize: 11 }}>{isActive ? '\u2714' : '\u2022'}</span>
                            <span>Actor {sn + 1}</span>
                          </button>
                        );
                      })}
                      {viewerSelectedSlot != null && (
                        <button
                          onClick={function() { viewerSend({ type: 'DESELECT_ALL' }); }}
                          style={{ padding: '4px 8px', borderRadius: 5, fontSize: 10, cursor: 'pointer',
                            background: '#1e293b', border: '1px solid #334155', color: '#64748b' }}>
                          Deselect
                        </button>
                      )}
                    </div>
                    {viewerSelectedSlot != null && (
                      <div style={{ fontSize: 9, color: '#4ade80', padding: '2px 0' }}>
                        Actor {viewerSelectedSlot + 1} selected — use Move/Rotate/Scale gizmo to reposition
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Props */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#475569', textTransform: 'uppercase', letterSpacing: '0.08em', flex: 1 }}>
                    Props ({viewerProps3d.length})
                  </div>
                </div>
                {viewerProps3d.map(function(p) {
                  var isSelected = viewerSelectedProp === p.id;
                  return (
                    <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px',
                      background: isSelected ? '#1e3a5f' : '#1a2235', borderRadius: 4, marginBottom: 3,
                      border: isSelected ? '1px solid #3b82f6' : '1px solid #1e293b', cursor: 'pointer' }}
                      onClick={function() {
                        var newSel = isSelected ? null : p.id;
                        setViewerSelectedProp(newSel);
                        viewerSend({ type: 'SELECT_PROP', id: newSel });
                      }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 10, color: '#cbd5e1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</div>
                      </div>
                      <button onClick={function(e) {
                        e.stopPropagation();
                        viewerSend({ type: 'REMOVE_PROP', id: p.id });
                        if (viewerSelectedProp === p.id) setViewerSelectedProp(null);
                        setViewerProps3d(function(prev) { return prev.filter(function(x) { return x.id !== p.id; }); });
                      }} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 12, padding: '0 2px', flexShrink: 0 }}>×</button>
                    </div>
                  );
                })}
                <button
                  disabled={viewerGlbExporting || ueStatus !== 'connected'}
                  onClick={function() {
                    if (props.length === 0 && ueStatus === 'connected') handleFetchProps();
                    setPendingClipId('__viewer_prop__');
                    setShowPropPicker(true);
                  }}
                  style={{ marginTop: 4, width: '100%', padding: '5px 0', fontSize: 11, borderRadius: 5,
                    border: '1px solid #334155', background: 'none', color: '#94a3b8',
                    cursor: ueStatus === 'connected' ? 'pointer' : 'not-allowed', opacity: ueStatus === 'connected' ? 1 : 0.5 }}>
                  + Add Prop
                </button>
              </div>
            </div>

            {/* Record canvas video (WebM) — replaces heavy interactive HTML export */}
            <div style={{ padding: '8px 10px', borderTop: '1px solid #1e293b', flexShrink: 0 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                <button
                  disabled={viewerRecording || (!viewerCharacter && viewerAnims.length === 0)}
                  onClick={function() {
                    if (!viewerCharacter && viewerAnims.length === 0) {
                      showToast('Load a character and animations first.', 'warn');
                      return;
                    }
                    setViewerRecording(true);
                    setViewerPlaying(true);
                    showToast('Recording… plays sequence once, then saves WebM.', 'info');
                    viewerSend({ type: 'START_RECORDING' });
                  }}
                  style={{
                    flex: 1, padding: '7px 0', fontSize: 12, fontWeight: 700,
                    borderRadius: 6, border: 'none',
                    background: viewerRecording ? '#374151' : '#b91c1c',
                    color: '#fff', cursor: 'pointer',
                    opacity: (!viewerCharacter && viewerAnims.length === 0) ? 0.5 : 1,
                  }}>
                  {viewerRecording ? '⏺ Recording…' : '⏺ Record video'}
                </button>
                {viewerRecording && (
                  <button
                    type="button"
                    onClick={function() {
                      viewerSend({ type: 'STOP_RECORDING' });
                    }}
                    style={{
                      padding: '7px 10px', fontSize: 11, fontWeight: 600,
                      borderRadius: 6, border: '1px solid #475569',
                      background: '#1e293b', color: '#e2e8f0', cursor: 'pointer', flexShrink: 0,
                    }}>
                    Stop
                  </button>
                )}
              </div>
              {viewerRecording && (
                <div style={{ fontSize: 10, color: '#f87171', marginBottom: 4, textAlign: 'center', fontWeight: 600 }}>
                  ● REC — capturing canvas
                </div>
              )}
              <div style={{ fontSize: 10, color: '#475569', textAlign: 'center', lineHeight: 1.4 }}>
                Saves as .webm (VP8/VP9) — what you see in the viewer, one play-through
              </div>
            </div>
          </div>

          {/* ── Right: Three.js canvas + bottom controls ── */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {/* Canvas area */}
            <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
              <ThreeViewer
                iframeRef={viewerMsgRef}
                onReady={function() { setViewerReady(true); }}
                onTimeUpdate={function(t) { setViewerTime(t); }}
                onDurationChange={function(d) { setViewerDuration(d); }}
                onPlaybackEnded={function() { setViewerPlaying(false); }}
                onRecordingComplete={function(blob, mimeType) {
                  setViewerRecording(false);
                  setViewerPlaying(false);
                  var url = URL.createObjectURL(blob);
                  var a = document.createElement('a');
                  a.href = url;
                  a.download = 'animation-viewer-export.webm';
                  a.click();
                  setTimeout(function() { URL.revokeObjectURL(url); }, 5000);
                  showToast('Video saved (WebM)', 'ok');
                }}
                onRecordingError={function(msg) {
                  setViewerRecording(false);
                  setViewerPlaying(false);
                  showToast(msg || 'Recording failed', 'warn');
                }}
              />
              {!viewerReady && (
                <div style={{ position: 'absolute', top: 8, right: 8, fontSize: 10, color: '#475569', background: '#0d1117', padding: '3px 8px', borderRadius: 4 }}>
                  Loading Three.js…
                </div>
              )}
            </div>

            {/* Bottom controls bar */}
            <div style={{ background: '#111827', borderTop: '1px solid #1e293b', padding: '8px 14px', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              {/* Playback */}
              <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                <button onClick={function() {
                  if (!viewerPlaying) { viewerSend({ type: 'PLAY' }); setViewerPlaying(true); }
                  else { viewerSend({ type: 'PAUSE' }); setViewerPlaying(false); }
                }} style={{ padding: '4px 10px', fontSize: 14, borderRadius: 5, border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer', minWidth: 32, textAlign: 'center' }}>
                  {viewerPlaying ? '⏸' : '▶'}
                </button>
                <button onClick={function() {
                  viewerSend({ type: 'STOP' });
                  setViewerPlaying(false);
                  setViewerTime(0);
                }} style={{ padding: '4px 8px', fontSize: 14, borderRadius: 5, border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer' }}>■</button>
              </div>

              {/* Time scrub */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                <span style={{ fontSize: 11, color: '#94a3b8', minWidth: 36, textAlign: 'right', fontFamily: 'monospace' }}>{viewerTime.toFixed(2)}</span>
                <input type="range" min={0} max={viewerDuration || 1} step={0.01} value={viewerTime}
                  onChange={function(e) {
                    var t = parseFloat(e.target.value);
                    setViewerTime(t);
                    viewerSend({ type: 'SEEK', time: t });
                  }}
                  style={{ flex: 1, accentColor: '#3b82f6' }} />
                <span style={{ fontSize: 11, color: '#475569', minWidth: 36, fontFamily: 'monospace' }}>{viewerDuration.toFixed(2)}</span>
              </div>

              {/* Divider */}
              <div style={{ width: 1, height: 24, background: '#1e293b', flexShrink: 0 }} />

              {/* Gizmo mode */}
              <div style={{ display: 'flex', gap: 3 }}>
                {['translate', 'rotate', 'scale'].map(function(mode) {
                  var labels = { translate: 'Move', rotate: 'Rotate', scale: 'Scale' };
                  var active = viewerTransformMode === mode;
                  return (
                    <button key={mode} onClick={function() {
                      setViewerTransformMode(mode);
                      viewerSend({ type: 'SET_TRANSFORM_MODE', mode: mode });
                    }} style={{ padding: '3px 8px', fontSize: 10, borderRadius: 4,
                      border: active ? '1px solid #3b82f6' : '1px solid #334155',
                      background: active ? '#1e3a5f' : '#1e293b',
                      color: active ? '#60a5fa' : '#64748b', cursor: 'pointer' }}>
                      {labels[mode]}
                    </button>
                  );
                })}
              </div>

              {/* Divider */}
              <div style={{ width: 1, height: 24, background: '#1e293b', flexShrink: 0 }} />

              {/* Camera presets */}
              <div style={{ display: 'flex', gap: 3 }}>
                {['front', 'side', 'top', 'iso'].map(function(preset) {
                  return (
                    <button key={preset} onClick={function() { viewerSend({ type: 'SET_CAMERA', preset: preset }); }}
                      style={{ padding: '3px 8px', fontSize: 10, borderRadius: 4,
                        border: '1px solid #334155', background: '#1e293b', color: '#64748b', cursor: 'pointer',
                        textTransform: 'capitalize' }}>
                      {preset}
                    </button>
                  );
                })}
              </div>

              {/* Connection status hint */}
              {ueStatus !== 'connected' && (
                <span style={{ fontSize: 10, color: '#ef444466', marginLeft: 'auto' }}>Connect UE to load GLBs</span>
              )}
            </div>
          </div>
        </div>

      {/* Export tab */}
      {tab === 'export' && (
        <div style={{ ...S.body, flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0' }}><W k="MP4 Export Queue" /></span>
            <ConnectionBadge status={ueStatus} />
            <div style={{ flex: 1 }} />
            {exportQueue.length > 0 && (
              <>
                {!exportRunning && <button onClick={function() { exportMgrRef.current?.startQueue(); }} style={S.btn('primary')}>▶ Start Queue</button>}
                <button onClick={function() { exportMgrRef.current?.cancelAll(); }} style={S.btn('danger')}>Cancel All</button>
                <button onClick={function() { exportMgrRef.current?.clearCompleted(); }} style={S.btn('ghost')}>Clear Done</button>
              </>
            )}
          </div>
          {exportQueue.length > 0 && (
            <div style={{ padding: '8px 16px', background: '#0f172a', borderBottom: '1px solid #1e293b', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
              <span style={{ fontSize: 12, color: '#94a3b8' }}>{exportStats.done} done · {exportStats.running} running · {exportStats.queued} queued · {exportStats.failed} failed</span>
              <div style={{ flex: 1, height: 4, borderRadius: 2, background: '#1e293b', overflow: 'hidden' }}>
                <div style={{ width: exportStats.pct + '%', height: '100%', background: '#3b82f6', transition: 'width 0.3s' }} />
              </div>
              <span style={{ fontSize: 12, color: '#64748b' }}>{exportStats.pct}%</span>
            </div>
          )}
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {exportQueue.length === 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#475569', fontSize: 14, gap: 10, textAlign: 'center', padding: 32 }}>
                No export jobs queued.
                <span style={{ fontSize: 12 }}>Click "MP4" or "Export All" on any animation in the Catalog.{ueStatus !== 'connected' ? ' (Requires UE connection)' : ''}</span>
              </div>
            )}
            {exportQueue.map(function(job) {
              return <ExportJobRow key={job.id} job={job} onCancel={function(id) { exportMgrRef.current?.cancelJob(id); }} />;
            })}
          </div>
        </div>
      )}

      {/* Prop picker modal — fixed so it's never clipped by overflow:hidden ancestors */}
      {showPropPicker && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999 }}>
          <div style={{ background: '#1e293b', borderRadius: 10, border: '1px solid #334155', width: 420, maxHeight: 500, display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid #334155', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontWeight: 700, color: '#e2e8f0', fontSize: 13 }}>
                {pendingClipId === '__viewer_prop__' ? 'Add Prop to 3D Viewer' : 'Assign Prop'}
              </span>
              <div style={{ flex: 1 }} />
              <button onClick={function() { setShowPropPicker(false); setPendingClipId(null); }}
                style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 20, lineHeight: 1 }}>×</button>
            </div>
            <div style={{ padding: '8px 12px', borderBottom: '1px solid #1e293b' }}>
              <input value={propSearch} onChange={function(e) { setPropSearch(e.target.value); }}
                placeholder="Search props…" autoFocus
                style={{ width: '100%', background: '#0f172a', border: '1px solid #334155', borderRadius: 5, color: '#e2e8f0', padding: '6px 10px', fontSize: 12 }} />
            </div>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {ueStatus !== 'connected' ? (
                <div style={{ padding: 20, color: '#475569', fontSize: 13, textAlign: 'center' }}>
                  Connect UE to browse props.<br />
                  <button onClick={handleFetchProps} style={{ ...S.btn('ghost'), marginTop: 10 }}>⬡ Fetch Props from UE</button>
                </div>
              ) : props.length === 0 ? (
                <div style={{ padding: 20, color: '#475569', fontSize: 13, textAlign: 'center' }}>
                  <button onClick={handleFetchProps} style={S.btn('ghost')}>⬡ Fetch Props from UE</button>
                </div>
              ) : (
                (propSearch ? props.filter(function(p) { return p.name.toLowerCase().includes(propSearch.toLowerCase()); }) : props)
                  .map(function(p) {
                    return (
                      <div key={p.path} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 14px', borderBottom: '1px solid #0f172a', cursor: 'pointer' }}
                        onMouseEnter={function(e) { e.currentTarget.style.background = '#263148'; }}
                        onMouseLeave={function(e) { e.currentTarget.style.background = 'none'; }}>
                        <span style={{ flex: 1, fontSize: 12, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                        <span style={{ fontSize: 10, color: p.isBlueprint ? '#a78bfa' : '#64748b', background: '#0f172a', borderRadius: 3, padding: '1px 5px', flexShrink: 0 }}>
                          {p.isBlueprint ? 'BP' : p.type === 'SkeletalMesh' ? 'SK' : 'SM'}
                        </span>
                        <button onClick={function() { handleAssignProp(pendingClipId, p.path, p.name, p); }}
                          style={{ ...S.btn('primary'), fontSize: 11, padding: '3px 10px' }}>Assign</button>
                      </div>
                    );
                  })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Status bar */}
      <div style={S.statusBar}>
        {scanResult ? (
          <>
            <span>{scanResult.arks.length} ARKs · {totalNonParented} root anims · {Object.keys(videoMap).length} videos matched</span>
            {Object.keys(ueResolvedArks).length > 0 && <span style={{ color: '#4ade80' }}>{Object.keys(ueResolvedArks).length} ARKs UE-resolved</span>}
            <span style={{ color: '#334155' }}>Scanned {new Date(scanResult.scannedAt).toLocaleTimeString()}</span>
          </>
        ) : (
          <span>No scan yet</span>
        )}
        <div style={{ flex: 1 }} />
        {exportRunning && <span style={{ color: '#60a5fa' }}>Exporting…</span>}
      </div>
    </div>
  );
}
