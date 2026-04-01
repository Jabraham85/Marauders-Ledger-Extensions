import React, {
  useState, useEffect, useRef, useCallback, useMemo, memo,
} from 'react';
import { useTheme, W } from '../theme/ThemeProvider';
import { scanAnimations, scanVideoFolder, matchVideosToArks, applyUeParentageData, applyArkConnectionsData, stationTypeCategory } from './animationScanner.js';
import { UERemoteBridge } from './ueRemoteBridge.js';
import { UEExportManager } from './ueExportManager.js';

// ---------------------------------------------------------------------------
// Config — with sensible defaults baked in
// ---------------------------------------------------------------------------
var CONFIG_KEY = 'animation-viewer/v1/config';

var CONFIG_DEFAULTS = {
  rcHost: 'localhost',
  rcHttpPort: 30010,
  rcWsPort: 30020,
  autoConnect: false,
  autoFetchParentage: false,
  exportResolution: '1920x1080',
  filenamePattern: '{AnimName}',
  // ARK category filter — only ARKs referencing this category asset will be shown
  // Set this to your project's ARK_Category data asset UE path
  arkCategoryPath: '/Game/Gameplay/Stations/ARK_Files/ARK_Category/ARK_Category_Stations_Generic',
  // UE path for the ARK_Files folder (used in the Python query)
  arkFilesUEPath: '/Game/Gameplay/Stations/ARK_Files',
  // Female default: Poppy Sweeting (F_MED_NRW)
  skeletonPathFemale: '/Game/RiggedObjects/Characters/Human/BodyTemplates/SK_f_med_nrw_rig',
  // Male default: generic male student (M_MED_NRW) — same build as Garreth Weasley
  skeletonPathMale: '/Game/RiggedObjects/Characters/Human/BodyTemplates/SK_m_med_nrw_rig',
  // Comma-separated UE content paths scanned when browsing props
  propSearchPaths: '/Game/Gameplay/Stations,/Game/Art/Props/Stations',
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
  onSelect, onPreview, onPlayInUE, onExport, onAddToSeq,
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
  onExportAll, onAddAllToSeq, onRefreshParentage,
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
var SequenceClip = memo(function SequenceClip({ clip, index, total, onRemove, onDragStart, onDragOver, isDragging, isDropTarget, onAssignProp, onRemoveProp }) {
  var color = anmTypeColor(clip.animLabel);
  var hasVideo = !!clip.videoPath;
  var hasUe = !!clip.uePath;
  var hasProp = !!clip.propName;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, flexShrink: 0, position: 'relative' }}>
      <div
        onPointerDown={function(e) { e.currentTarget.setPointerCapture(e.pointerId); onDragStart(e, index); }}
        onPointerEnter={function() { onDragOver(index); }}
        style={{
          width: 160, borderRadius: 6,
          background: color + '18',
          border: isDropTarget ? '2px dashed ' + color : '2px solid ' + color + '55',
          borderLeft: '4px solid ' + color,
          display: 'flex', flexDirection: 'column', gap: 2,
          padding: '6px 8px 6px 8px', cursor: isDragging ? 'grabbing' : 'grab',
          opacity: isDragging ? 0.45 : 1, userSelect: 'none', touchAction: 'none', position: 'relative',
          transform: isDropTarget && !isDragging ? 'scale(1.04)' : 'none',
          transition: 'transform 0.1s, border 0.1s',
        }}
      >
        {/* Header row: position badge + slot label + status dots */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{ fontSize: 9, fontWeight: 700, color: '#475569', background: '#1e293b', borderRadius: 3, padding: '1px 4px', minWidth: 16, textAlign: 'center' }}>#{index + 1}</span>
          <span style={{ fontSize: 10, fontWeight: 700, color, textTransform: 'uppercase', letterSpacing: '0.06em', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{clip.animLabel || 'Anim'}</span>
          <span title={hasUe ? 'UE path available — can play live' : 'No UE path'}
            style={{ width: 7, height: 7, borderRadius: '50%', background: hasUe ? '#a78bfa' : '#334155', flexShrink: 0 }} />
          <span title={hasVideo ? 'Video export matched' : 'No video export yet'}
            style={{ width: 7, height: 7, borderRadius: '50%', background: hasVideo ? '#4ade80' : '#334155', flexShrink: 0 }} />
        </div>
        <div style={{ fontSize: 11, fontWeight: 600, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{clip.behaviorName || clip.arkName}</div>
        <div style={{ fontSize: 10, color: '#64748b' }}>{clip.sitType} · {clip.slotConfig}</div>
        {/* Prop badge */}
        {hasProp && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 3, marginTop: 1 }}>
            <span style={{ fontSize: 9, background: '#0ea5e918', border: '1px solid #0ea5e940', color: '#38bdf8', borderRadius: 3, padding: '1px 5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 110 }}>⬡ {clip.propName}</span>
            <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onRemoveProp(clip.clipId); }}
              style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 10, padding: 0, lineHeight: 1 }}>×</button>
          </div>
        )}
        {/* Remove button */}
        <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onRemove(index); }}
          style={{ position: 'absolute', top: 3, right: 5, background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 13 }}>×</button>
      </div>
      {/* Assign prop button below card */}
      <button onPointerDown={function(e) { e.stopPropagation(); }} onClick={function() { onAssignProp(clip.clipId); }}
        style={{ fontSize: 9, padding: '2px 6px', borderRadius: 3, border: '1px solid #334155',
          background: hasProp ? '#0c4a6e' : 'none', color: hasProp ? '#38bdf8' : '#475569', cursor: 'pointer' }}>
        {hasProp ? '⬡ Change Prop' : '+ Prop'}
      </button>
      {/* Arrow connector */}
      {index < total - 1 && (
        <div style={{ position: 'absolute', right: -18, top: 36, color: '#475569', fontSize: 16, pointerEvents: 'none' }}>→</div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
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
      {row('Prop Search Paths', 'propSearchPaths', 'text', '/Game/Gameplay/Stations,/Game/Art/Props/Stations', 'Comma-separated UE content paths to scan for static/skeletal mesh props')}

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
            Poppy Sweeting (F_MED_NRW)
          </label>
          <input type="text" value={local.skeletonPathFemale || ''}
            onChange={function(e) { update('skeletonPathFemale', e.target.value); }}
            style={{ width: '100%', padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 12, boxSizing: 'border-box', fontFamily: 'monospace' }} />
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
  var [seqPlaying, setSeqPlaying] = useState(false);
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

          // Use the file-based path: Python writes to disk, we read it back
          var rawResp = null;
          var parseError = null;
          var ueArkData = null;
          try {
            var { PY } = await import('./ueRemoteBridge.js');
            var outPath = UERemoteBridge.tempFilePath(config.contentRoot || 'C:\\Temp');
            bridgeRef.current.setContentRoot(config.contentRoot || '');

            var script = PY.getArksByCategory(categoryPath, arkFilesPath);
            rawResp = await bridgeRef.current.executePython(
              script + '\ntry:\n    with open(\'' + outPath.replace(/\\/g, '\\\\') + '\', \'w\', encoding=\'utf-8\') as _f:\n        _f.write(_result if isinstance(_result, str) else str(_result))\nexcept Exception as _e:\n    pass'
            );

            // Read result file via tauriInvoke('read_text_file') — the correct
            // Rust command exposed to extensions via window.appAPI.tauriInvoke.
            var text = '';
            if (window.appAPI.tauriInvoke) {
              text = await window.appAPI.tauriInvoke('marketplace_read_text_file', { path: outPath });
            } else if (window.appAPI.readLocalFileBase64) {
              var b64 = await window.appAPI.readLocalFileBase64(outPath);
              if (b64) text = atob(b64);
            }
            if (text && text.trim()) ueArkData = JSON.parse(text.trim());
          } catch (pe) {
            parseError = String(pe.message || pe);
          }

          addDebugEntry('getArksByCategory (file)', rawResp, ueArkData, parseError);
          setShowDebug(true);

          if (Array.isArray(ueArkData) && ueArkData.length > 0) {
            setScanProgress('Applying ' + ueArkData.length + ' ARKs from UE…');
            applyArkConnectionsData(result.arks, ueArkData);
            var resolvedMap = {};
            for (var ark of result.arks) { if (ark.ueResolved) resolvedMap[ark.id] = true; }
            setUeResolvedArks(resolvedMap);
            var enrichedArks = [...result.arks];
            setScanResult({ ...result, arks: enrichedArks });
            // Re-persist with the UE-enriched data so the cache includes connections.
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
    var { PY } = await import('./ueRemoteBridge.js');
    await runDebugScript(
      'ARK property inspection (find connections field)',
      PY.inspectArkProperties(arkPath)
    );

    // Test 5: DEEP INSPECT the first ArkEditorConnection struct using dir().
    // This tells us the exact slot-type and animation property names to use in
    // getArksByCategory. Run this when connections are found but all show 0 anims.
    await runDebugScript(
      'ArkEditorConnection props via dir() — slot & anim field names',
      PY.inspectConnectionProperties(arkPath)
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
    if (ok && scanResult) {
      var ueData = await bridge.listAnimationsFromUE();
      if (Array.isArray(ueData)) setUeAssets(ueData);
      if (config.autoFetchParentage) await fetchAllParentage(scanResult);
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
  function handleAddToSequence(anm, ark) {
    setSequence(function(prev) {
      return [...prev, {
        clipId: Date.now() + Math.random(),
        animRaw: anm.raw,
        animLabel: anm.label,
        arkName: ark.name,
        behaviorName: ark.behaviorName,
        sitType: ark.sitType,
        slotConfig: ark.slotConfig,
        filePath: anm.filePath,
        uePath: anm.uePath || null,
        videoPath: videoMap[anm.raw]?.path || null,
      }];
    });
  }

  function handleAddAllToSequence(ark) {
    var anims = ark.nonParentedAnims || [];
    if (anims.length === 0) {
      showToast('No animations loaded for ' + (ark.behaviorName || ark.name) + '. Run UE Debug → "ARK property inspection" to find the connection field.', 'warn');
      return;
    }
    var toAdd = anims.map(function(anm) {
      return {
        clipId: Date.now() + Math.random(),
        animRaw: anm.raw,
        animLabel: anm.label,
        arkName: ark.name,
        behaviorName: ark.behaviorName,
        sitType: ark.sitType,
        slotConfig: ark.slotConfig,
        filePath: anm.filePath,
        uePath: anm.uePath || null,
        videoPath: videoMap[anm.raw]?.path || null,
      };
    });
    setSequence(function(prev) { return [...prev, ...toAdd]; });
    showToast('Added ' + toAdd.length + ' animation' + (toAdd.length !== 1 ? 's' : '') + ' to sequence.', 'ok');
    setTab('sequence');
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

  // -------------------------------------------------------------------------
  // Sequence drag (pointer events)
  // -------------------------------------------------------------------------
  function handleSeqDragStart(e, index) {
    dragRef.current = { active: true, fromIndex: index, toIndex: index };
    setDragFrom(index);

    function onUp() {
      var from = dragRef.current.fromIndex; var to = dragRef.current.toIndex;
      if (from !== to && from >= 0 && to >= 0) {
        setSequence(function(prev) {
          var next = [...prev]; var item = next.splice(from, 1)[0]; next.splice(to, 0, item); return next;
        });
      }
      dragRef.current = { active: false, fromIndex: -1, toIndex: -1 };
      setDragFrom(-1);
      setDragOver(-1);
      window.removeEventListener('pointerup', onUp);
    }
    window.addEventListener('pointerup', onUp);
  }

  function handleSeqDragOver(index) {
    if (!dragRef.current.active) return;
    dragRef.current.toIndex = index;
    setDragOver(index);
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

  function handleFetchProps() {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) {
      showToast('Connect UE first to browse props.', 'warn');
      return;
    }
    var paths = (config.propSearchPaths || '/Game/Gameplay/Stations,/Game/Art/Props/Stations')
      .split(',').map(function(p) { return p.trim(); }).filter(Boolean);
    bridge.listStationProps(paths).then(function(result) {
      setProps(result || []);
      if (!result || result.length === 0) showToast('No static/skeletal meshes found in those paths.', 'warn');
    }).catch(function(err) {
      showToast('Prop scan failed: ' + (err.message || err), 'error');
    });
  }

  function handleAssignProp(clipId, propPath, propNameVal) {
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
      return { animName: c.animRaw, animLabel: c.animLabel, arkName: c.arkName, behaviorName: c.behaviorName, sitType: c.sitType, slotConfig: c.slotConfig, uePath: found?.path || c.uePath || null, videoPath: c.videoPath || null };
    });
    var blob = new Blob([JSON.stringify({ sequence: data, createdAt: new Date().toISOString() }, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob); var a = document.createElement('a');
    a.href = url; a.download = 'anim-sequence-' + Date.now() + '.json'; a.click(); URL.revokeObjectURL(url);
  }

  // -------------------------------------------------------------------------
  // Styles
  // -------------------------------------------------------------------------
  var S = {
    root: { display: 'flex', flexDirection: 'column', height: '100%', background: '#0f172a', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', overflow: 'hidden' },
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
        <button onClick={handleConnectUE} style={S.btn(ueStatus === 'connected' ? 'ghost' : 'primary')}>
          {ueStatus === 'connected' ? 'Disconnect UE' : ueStatus === 'connecting' ? 'Connecting…' : 'Connect UE'}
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
        {/* Cache age indicator */}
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
          {scanning ? (scanProgress || 'Scanning…') : (cacheSavedAt ? '⟳ Rescan' : '⟳ Scan Content')}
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
                          Parsed: {entry.parsed.length} items (first: {JSON.stringify(entry.parsed[0]).slice(0, 120)})
                        </span>
                      : typeof entry.parsed === 'object'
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
                Configure the UE Content Root in Settings,<br />then click "Scan Content".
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
            <div style={{ flex: 1 }} />
            {sequence.length > 1 && (
              <button onClick={handleSortBySlot} style={S.btn('ghost')} title="Sort by TrIn → Idle → TrOut order">⇅ Slot Order</button>
            )}
            {sequence.length > 0 && (
              <>
                {/* UE live preview — plays without needing MP4 exports */}
                {ueStatus === 'connected' && (
                  <button onClick={handlePlayInUESequence} style={S.btn('primary')} title="Play sequence live in UE viewport (no export needed)">▶ Preview in UE</button>
                )}
                {ueStatus === 'connected' && ueSeqTimersRef.current.length > 0 && (
                  <button onClick={handleStopUESequence} style={S.btn('danger')} title="Stop UE sequence">■ Stop</button>
                )}
                {/* Video preview — requires matched MP4 exports */}
                {sequence.some(function(c) { return c.videoPath; }) && (
                  <button onClick={handlePlaySequence} style={S.btn('ghost')} title="Play matched video exports in sequence">▶ Video Stitch</button>
                )}
                {ueStatus === 'connected' && props.length === 0 && (
                  <button onClick={handleFetchProps} style={S.btn('ghost')} title="Fetch props from UE">⬡ Props</button>
                )}
                <button onClick={handleExportSequenceJson} style={S.btn('ghost')}>↓ JSON</button>
                <button onClick={function() { handleStopUESequence(); setSequence([]); setSeqPlaying(false); setPreviewVideoSrc(null); }} style={S.btn('danger')}>Clear</button>
              </>
            )}
          </div>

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
            ) : (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 24, padding: '8px 4px 8px', minHeight: 110 }}>
                {sequence.map(function(clip, idx) {
                  return (
                    <SequenceClip key={clip.clipId} clip={clip} index={idx} total={sequence.length}
                      onRemove={function(i) { setSequence(function(prev) { return prev.filter(function(_, j) { return j !== i; }); }); }}
                      onDragStart={handleSeqDragStart}
                      onDragOver={handleSeqDragOver}
                      isDragging={dragFrom === idx}
                      isDropTarget={dragOver === idx && dragFrom !== idx}
                      onAssignProp={function(clipId) { setPendingClipId(clipId); setShowPropPicker(true); if (props.length === 0 && ueStatus === 'connected') handleFetchProps(); }}
                      onRemoveProp={handleRemoveProp}
                    />
                  );
                })}
              </div>
            )}
          </div>

          {/* Prop picker modal */}
          {showPropPicker && (
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
              <div style={{ background: '#1e293b', borderRadius: 10, border: '1px solid #334155', width: 420, maxHeight: 480, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                <div style={{ padding: '12px 16px', borderBottom: '1px solid #334155', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontWeight: 700, color: '#e2e8f0', fontSize: 13 }}>Assign Prop</span>
                  <div style={{ flex: 1 }} />
                  <button onClick={function() { setShowPropPicker(false); setPendingClipId(null); }}
                    style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 18 }}>×</button>
                </div>
                <div style={{ padding: '8px 12px', borderBottom: '1px solid #1e293b' }}>
                  <input value={propSearch} onChange={function(e) { setPropSearch(e.target.value); }}
                    placeholder="Search props…"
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
                            <span style={{ fontSize: 10, color: '#64748b', background: '#0f172a', borderRadius: 3, padding: '1px 5px', flexShrink: 0 }}>{p.type === 'SkeletalMesh' ? 'SK' : 'SM'}</span>
                            <button onClick={function() { handleAssignProp(pendingClipId, p.path, p.name); }}
                              style={{ ...S.btn('primary'), fontSize: 11, padding: '3px 10px' }}>Assign</button>
                          </div>
                        );
                      })
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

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
