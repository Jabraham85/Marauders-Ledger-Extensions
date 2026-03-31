import React, {
  useState, useEffect, useRef, useCallback, useMemo, memo,
} from 'react';
import { useTheme, W } from '../theme/ThemeProvider';
import { scanAnimations, scanVideoFolder, matchVideosToArks } from './animationScanner.js';
import { UERemoteBridge } from './ueRemoteBridge.js';
import { UEExportManager } from './ueExportManager.js';

// ---------------------------------------------------------------------------
// Config key
// ---------------------------------------------------------------------------
var CONFIG_KEY = 'animation-viewer/v1/config';

function loadConfig() {
  try { return JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null') || {}; } catch { return {}; }
}
function saveConfig(cfg) {
  try { localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg)); } catch {}
}

// ---------------------------------------------------------------------------
// Tauri helpers
// ---------------------------------------------------------------------------
function convertFileSrc(path) {
  var convert = window.__TAURI__?.core?.convertFileSrc || window.__TAURI__?.convertFileSrc;
  if (typeof convert === 'function') return convert(path);
  return 'http://asset.localhost/' + encodeURIComponent(path);
}

function getZoom() {
  return parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
}

// ---------------------------------------------------------------------------
// Pill component for score / metadata
// ---------------------------------------------------------------------------
var Pill = memo(function Pill({ label, color, title }) {
  return (
    <span
      title={title}
      style={{
        display: 'inline-block',
        padding: '1px 7px',
        borderRadius: 9999,
        fontSize: 10,
        fontWeight: 700,
        letterSpacing: '0.04em',
        background: color + '22',
        color: color,
        border: '1px solid ' + color + '44',
        whiteSpace: 'nowrap',
      }}
    >{label}</span>
  );
});

// ---------------------------------------------------------------------------
// Score badge
// ---------------------------------------------------------------------------
var ScoreBadge = memo(function ScoreBadge({ score }) {
  if (!score) return null;
  var color = score.total >= 15 ? '#4ade80' : score.total >= 8 ? '#facc15' : '#94a3b8';
  var title = 'Score breakdown: Transition ' + score.breakdown.transition +
    ' + Idles ' + score.breakdown.idles +
    ' + Event Response ' + score.breakdown.eventResponse +
    ' = ' + score.breakdown.base +
    ' × People ' + score.peopleMult +
    ' × Gender ' + score.genderMult +
    ' = ' + score.total;
  return <Pill label={score.total.toFixed(1)} color={color} title={title} />;
});

// ---------------------------------------------------------------------------
// UE Connection status badge
// ---------------------------------------------------------------------------
var ConnectionBadge = memo(function ConnectionBadge({ status }) {
  var colors = {
    connected: '#4ade80',
    connecting: '#facc15',
    error: '#f87171',
    disconnected: '#64748b',
  };
  var labels = {
    connected: 'UE Connected',
    connecting: 'Connecting…',
    error: 'UE Unreachable',
    disconnected: 'UE Offline',
  };
  var color = colors[status] || colors.disconnected;
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5,
      padding: '3px 10px', borderRadius: 9999, fontSize: 11, fontWeight: 600,
      background: color + '18', color: color, border: '1px solid ' + color + '40',
    }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, display: 'inline-block' }} />
      {labels[status] || 'Unknown'}
    </span>
  );
});

// ---------------------------------------------------------------------------
// Video player panel
// ---------------------------------------------------------------------------
var VideoPreviewPanel = memo(function VideoPreviewPanel({ src, title, onClose }) {
  var videoRef = useRef(null);
  var [playing, setPlaying] = useState(false);
  var [currentTime, setCurrentTime] = useState(0);
  var [duration, setDuration] = useState(0);

  function toggle() {
    var v = videoRef.current;
    if (!v) return;
    if (v.paused) { v.play(); setPlaying(true); }
    else { v.pause(); setPlaying(false); }
  }

  function onTimeUpdate() {
    if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
  }
  function onLoadedMeta() {
    if (videoRef.current) setDuration(videoRef.current.duration || 0);
  }
  function onSeek(e) {
    var v = videoRef.current;
    if (!v || !duration) return;
    var pct = parseFloat(e.target.value) / 100;
    v.currentTime = pct * duration;
    setCurrentTime(v.currentTime);
  }
  function fmt(t) {
    var s = Math.floor(t % 60);
    var m = Math.floor(t / 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  if (!src) return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: '#0f172a', borderRadius: 8, color: '#64748b', fontSize: 13 }}>
      No video preview — select an animation with a matched video export.
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, background: '#0f172a', borderRadius: 8, overflow: 'hidden', position: 'relative' }}>
      {title && (
        <div style={{ padding: '6px 12px', background: '#1e293b', color: '#e2e8f0', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ flex: 1 }}>{title}</span>
          {onClose && <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 16, lineHeight: 1 }}>×</button>}
        </div>
      )}
      <video
        ref={videoRef}
        src={src}
        style={{ width: '100%', flex: 1, objectFit: 'contain', background: '#000' }}
        onTimeUpdate={onTimeUpdate}
        onLoadedMetadata={onLoadedMeta}
        onEnded={() => setPlaying(false)}
      />
      <div style={{ padding: '8px 12px', background: '#1e293b', display: 'flex', alignItems: 'center', gap: 10 }}>
        <button onClick={toggle} style={{
          width: 28, height: 28, borderRadius: 4, border: 'none', cursor: 'pointer',
          background: '#3b82f6', color: '#fff', fontSize: 12, fontWeight: 700,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          {playing ? '⏸' : '▶'}
        </button>
        <span style={{ fontSize: 11, color: '#94a3b8', minWidth: 60 }}>{fmt(currentTime)} / {fmt(duration)}</span>
        <input type="range" min={0} max={100}
          value={duration ? (currentTime / duration) * 100 : 0}
          onChange={onSeek}
          style={{ flex: 1, accentColor: '#3b82f6', cursor: 'pointer' }}
        />
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Catalog row
// ---------------------------------------------------------------------------
var CatalogRow = memo(function CatalogRow({ ark, selected, hasVideo, onSelect, onPreview, onPlayInUE, onExport, ueConnected }) {
  var colorMap = {
    SitNormal: '#60a5fa', SitHigh: '#a78bfa', SitLow: '#38bdf8',
    SitMed: '#4ade80', SitSlide: '#fb923c', SitStepOver: '#fbbf24',
    SitLedge: '#c084fc', FS: '#2dd4bf',
  };
  var sitColor = colorMap[ark.sitType] || '#94a3b8';

  return (
    <div
      onClick={() => onSelect(ark)}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px',
        borderBottom: '1px solid #1e293b',
        background: selected ? '#1e3a5f' : 'transparent',
        cursor: 'pointer',
        borderLeft: selected ? '3px solid #3b82f6' : '3px solid transparent',
      }}
    >
      {/* Sit type pill */}
      <Pill label={ark.sitType || '?'} color={sitColor} />
      {/* Slot config */}
      <Pill label={ark.slotConfig || '?'} color="#94a3b8" />

      {/* Name */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {ark.behaviorName || ark.name}
        </div>
        <div style={{ fontSize: 10, color: '#64748b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {ark.propType}{ark.characterTag ? ' · ' + ark.characterTag : ''}
        </div>
      </div>

      {/* Score badge */}
      <ScoreBadge score={ark.score} />

      {/* Video indicator */}
      {hasVideo && <span title="Video export available" style={{ fontSize: 11, color: '#4ade80' }}>▶</span>}
      {ark.isStaging && <Pill label="Staging" color="#fbbf24" />}

      {/* Action buttons (visible on row hover via inline approach) */}
      <div style={{ display: 'flex', gap: 4 }} onClick={e => e.stopPropagation()}>
        {hasVideo && (
          <button onClick={() => onPreview(ark)} title="Preview video"
            style={{ padding: '2px 6px', fontSize: 10, borderRadius: 4, border: '1px solid #334155', background: '#1e293b', color: '#94a3b8', cursor: 'pointer' }}>
            Preview
          </button>
        )}
        {ueConnected && (
          <button onClick={() => onPlayInUE(ark)} title="Play in UE editor"
            style={{ padding: '2px 6px', fontSize: 10, borderRadius: 4, border: '1px solid #1d4ed8', background: '#1e3a5f', color: '#60a5fa', cursor: 'pointer' }}>
            UE ▶
          </button>
        )}
        <button onClick={() => onExport(ark)} title={ueConnected ? 'Export to MP4' : 'Export requires UE connection'}
          disabled={!ueConnected}
          style={{ padding: '2px 6px', fontSize: 10, borderRadius: 4, border: '1px solid #4f46e5', background: ueConnected ? '#1e1b4b' : '#1e293b', color: ueConnected ? '#a5b4fc' : '#475569', cursor: ueConnected ? 'pointer' : 'not-allowed' }}>
          Export
        </button>
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Sequence timeline clip
// ---------------------------------------------------------------------------
var SequenceClip = memo(function SequenceClip({ clip, index, total, onRemove, onDragStart, dragging }) {
  var colorMap = {
    SitNormal: '#60a5fa', SitHigh: '#a78bfa', SitLow: '#38bdf8',
    SitMed: '#4ade80', SitSlide: '#fb923c', SitStepOver: '#fbbf24',
    SitLedge: '#c084fc', FS: '#2dd4bf',
  };
  var color = colorMap[clip.sitType] || '#94a3b8';

  return (
    <div
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); onDragStart(e, index); }}
      style={{
        minWidth: 120, maxWidth: 200, height: 64, borderRadius: 6,
        background: color + '18', border: '2px solid ' + color + '55',
        borderLeft: '4px solid ' + color,
        display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
        padding: '6px 8px', cursor: dragging ? 'grabbing' : 'grab',
        opacity: dragging ? 0.5 : 1, userSelect: 'none', touchAction: 'none',
        flexShrink: 0, position: 'relative',
      }}
    >
      <div style={{ fontSize: 11, fontWeight: 700, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {clip.behaviorName || clip.name}
      </div>
      <div style={{ fontSize: 10, color: '#64748b' }}>{clip.sitType} · {clip.slotConfig}</div>
      <button
        onPointerDown={e => e.stopPropagation()}
        onClick={() => onRemove(index)}
        style={{ position: 'absolute', top: 3, right: 4, background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 13, lineHeight: 1 }}>×</button>
      {/* Connector arrow between clips */}
      {index < total - 1 && (
        <div style={{ position: 'absolute', right: -14, top: '50%', transform: 'translateY(-50%)', color: '#475569', fontSize: 16, pointerEvents: 'none' }}>→</div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Export progress row
// ---------------------------------------------------------------------------
var ExportJobRow = memo(function ExportJobRow({ job, onCancel }) {
  var statusColors = { queued: '#94a3b8', running: '#60a5fa', complete: '#4ade80', failed: '#f87171', cancelled: '#64748b' };
  var color = statusColors[job.status] || '#94a3b8';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: '1px solid #1e293b' }}>
      <span style={{ width: 70, fontSize: 10, fontWeight: 700, color, textTransform: 'uppercase' }}>{job.status}</span>
      <span style={{ flex: 1, fontSize: 12, color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{job.arkName}</span>
      {job.status === 'running' && (
        <div style={{ width: 80, height: 4, borderRadius: 2, background: '#1e293b', overflow: 'hidden' }}>
          <div style={{ width: job.progress + '%', height: '100%', background: '#3b82f6', transition: 'width 0.3s' }} />
        </div>
      )}
      {job.status === 'complete' && job.outputPath && (
        <span title={job.outputPath} style={{ fontSize: 10, color: '#4ade80' }}>✓</span>
      )}
      {job.error && <span title={job.error} style={{ fontSize: 10, color: '#f87171' }}>⚠</span>}
      {(job.status === 'queued' || job.status === 'running') && (
        <button onClick={() => onCancel(job.id)} style={{ padding: '1px 6px', fontSize: 10, border: '1px solid #334155', background: 'none', color: '#94a3b8', borderRadius: 3, cursor: 'pointer' }}>✕</button>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Settings panel
// ---------------------------------------------------------------------------
var SettingsPanel = memo(function SettingsPanel({ config, onChange }) {
  var [local, setLocal] = useState({ ...config });

  function update(key, val) {
    var next = { ...local, [key]: val };
    setLocal(next);
    onChange(next);
  }

  function row(label, key, type, placeholder, hint) {
    return (
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>{label}</label>
        <input
          type={type || 'text'}
          value={local[key] || ''}
          onChange={e => update(key, type === 'number' ? parseInt(e.target.value, 10) : e.target.value)}
          placeholder={placeholder || ''}
          style={{ width: '100%', padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13, boxSizing: 'border-box' }}
        />
        {hint && <div style={{ fontSize: 11, color: '#475569', marginTop: 3 }}>{hint}</div>}
      </div>
    );
  }

  return (
    <div style={{ padding: 24, maxWidth: 600 }}>
      <div style={{ fontSize: 16, fontWeight: 700, color: '#e2e8f0', marginBottom: 20 }}><W k="Animation Viewer Settings" /></div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Project Paths</div>
      {row('UE Content Root', 'contentRoot', 'text', 'D:\\Sundance\\Content', 'Folder containing your Unreal project Content directory')}
      {row('Video Exports Folder', 'videoExportsPath', 'text', 'D:\\AnimExports', 'Folder where .mp4 exports are saved')}

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>UE Remote Control</div>
      {row('Host', 'rcHost', 'text', 'localhost', 'Hostname or IP of the machine running UE')}
      {row('HTTP Port', 'rcHttpPort', 'number', '30010', 'Remote Control HTTP port (default: 30010)')}
      {row('WebSocket Port', 'rcWsPort', 'number', '30020', 'Remote Control WebSocket port (default: 30020)')}

      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13, color: '#e2e8f0' }}>
          <input type="checkbox" checked={!!local.autoConnect} onChange={e => update('autoConnect', e.target.checked)}
            style={{ accentColor: '#3b82f6', width: 14, height: 14 }} />
          Auto-connect to UE on extension load
        </label>
      </div>

      <div style={{ fontSize: 13, fontWeight: 700, color: '#94a3b8', marginBottom: 12, marginTop: 24, textTransform: 'uppercase', letterSpacing: '0.08em' }}>MP4 Export Defaults</div>
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>Resolution</label>
        <select value={local.exportResolution || '1920x1080'} onChange={e => update('exportResolution', e.target.value)}
          style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13 }}>
          <option value="1280x720">720p (1280×720)</option>
          <option value="1920x1080">1080p (1920×1080)</option>
          <option value="3840x2160">4K (3840×2160)</option>
        </select>
      </div>
      {row('Preview Skeleton Path', 'skeletonPath', 'text', '/Game/Characters/SK_Human_M', 'UE asset path to the skeleton to use for preview renders')}
      {row('Filename Pattern', 'filenamePattern', 'text', '{AnimName}', 'Tokens: {AnimName} {SitType} {SlotConfig} {Gender}')}
      <div style={{ marginBottom: 16 }}>
        <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#94a3b8', marginBottom: 4 }}>Camera Preset</label>
        <select value={local.cameraPreset || 'auto'} onChange={e => update('cameraPreset', e.target.value)}
          style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 13 }}>
          <option value="auto">Auto-frame skeleton</option>
          <option value="front">Front</option>
          <option value="side">Side (45°)</option>
          <option value="three-quarter">Three-quarter</option>
        </select>
      </div>

      <div style={{ padding: 12, borderRadius: 6, background: '#1e293b', border: '1px solid #334155', fontSize: 12, color: '#94a3b8', marginTop: 8 }}>
        <strong style={{ color: '#60a5fa' }}>To enable UE Remote Control:</strong><br />
        1. Open your UE project → Edit → Plugins → search "Remote Control API" → Enable<br />
        2. In the UE console (backtick): <code style={{ background: '#0f172a', padding: '1px 4px', borderRadius: 3 }}>WebControl.StartServer</code><br />
        3. Or enable "Start on Startup" in Project Settings → Remote Control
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

  // Config
  var [config, setConfig] = useState(loadConfig);

  function updateConfig(next) {
    setConfig(next);
    saveConfig(next);
  }

  // Active tab
  var [tab, setTab] = useState('catalog'); // catalog | sequence | export | settings

  // Scan state
  var [scanResult, setScanResult] = useState(null);
  var [scanning, setScanning] = useState(false);
  var [scanProgress, setScanProgress] = useState('');
  var [scanError, setScanError] = useState(null);

  // Video match map: arkId -> { path, score }
  var [videoMap, setVideoMap] = useState({});

  // UE bridge + status
  var bridgeRef = useRef(null);
  var exportMgrRef = useRef(null);
  var [ueStatus, setUeStatus] = useState('disconnected');

  // UE-enriched asset data (from Asset Registry query)
  var [ueAssets, setUeAssets] = useState([]);

  // Catalog UI state
  var [searchText, setSearchText] = useState('');
  var [filterSitType, setFilterSitType] = useState('');
  var [filterSlot, setFilterSlot] = useState('');
  var [filterProp, setFilterProp] = useState('');
  var [filterStaging, setFilterStaging] = useState(false);
  var [selectedArk, setSelectedArk] = useState(null);
  var [previewVideoSrc, setPreviewVideoSrc] = useState(null);
  var [previewTitle, setPreviewTitle] = useState('');
  var [selectedArkIds, setSelectedArkIds] = useState(new Set());

  // Sequence builder
  var [sequence, setSequence] = useState([]);
  var [seqPlaying, setSeqPlaying] = useState(false);
  var seqVideoRef = useRef(null);
  var seqIndexRef = useRef(0);

  // Drag state for sequence builder (pointer events)
  var dragRef = useRef({ active: false, fromIndex: -1, toIndex: -1 });
  var [dragFrom, setDragFrom] = useState(-1);
  var [dragOver, setDragOver] = useState(-1);

  // Export manager state
  var [exportQueue, setExportQueue] = useState([]);
  var [exportRunning, setExportRunning] = useState(false);

  // ---------------------------------------------------------------------------
  // Initialize bridge + export manager
  // ---------------------------------------------------------------------------
  useEffect(function() {
    var cfg = loadConfig();
    var bridge = new UERemoteBridge({
      host: cfg.rcHost || 'localhost',
      httpPort: cfg.rcHttpPort || 30010,
      wsPort: cfg.rcWsPort || 30020,
    });
    bridge.onStatusChange(setUeStatus);
    bridgeRef.current = bridge;

    var mgr = new UEExportManager(bridge);
    mgr.onQueueChange(function(q) { setExportQueue([...q]); });
    mgr.onJobUpdate(function() { setExportRunning(mgr.isRunning); });
    exportMgrRef.current = mgr;

    // Auto-connect if configured
    if (cfg.autoConnect) {
      bridge.connect().catch(function() {});
    }

    return function() { bridge.disconnect(); };
  }, []);

  // Re-init bridge when config changes (host/port)
  useEffect(function() {
    var bridge = bridgeRef.current;
    if (bridge) {
      bridge._host = config.rcHost || 'localhost';
      bridge._httpPort = config.rcHttpPort || 30010;
      bridge._wsPort = config.rcWsPort || 30020;
    }
  }, [config.rcHost, config.rcHttpPort, config.rcWsPort]);

  // ---------------------------------------------------------------------------
  // Scan
  // ---------------------------------------------------------------------------
  async function handleScan() {
    var root = config.contentRoot;
    if (!root) { setScanError('Set the UE Content Root in Settings first.'); return; }
    setScanError(null);
    setScanning(true);
    setScanProgress('Starting scan…');
    setScanResult(null);

    try {
      var result = await scanAnimations(root, function(msg, pct) {
        setScanProgress(msg + (pct ? ' (' + pct + '%)' : ''));
      });
      setScanResult(result);

      // Match videos
      if (config.videoExportsPath) {
        var videoFiles = await scanVideoFolder(config.videoExportsPath);
        var matched = matchVideosToArks(videoFiles, result.arks);
        setVideoMap(matched);
      }

      // If UE connected, enrich with Asset Registry data
      if (bridgeRef.current && bridgeRef.current.isConnected) {
        var ueData = await bridgeRef.current.listAnimationsFromUE();
        if (Array.isArray(ueData)) setUeAssets(ueData);
      }
    } catch (err) {
      setScanError(String(err.message || err));
    } finally {
      setScanning(false);
      setScanProgress('');
    }
  }

  // ---------------------------------------------------------------------------
  // UE connection toggle
  // ---------------------------------------------------------------------------
  async function handleConnectUE() {
    var bridge = bridgeRef.current;
    if (!bridge) return;
    if (bridge.isConnected) {
      bridge.disconnect();
    } else {
      setUeStatus('connecting');
      var ok = await bridge.connect();
      if (ok && scanResult) {
        var ueData = await bridge.listAnimationsFromUE();
        if (Array.isArray(ueData)) setUeAssets(ueData);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------------
  function handlePreview(ark) {
    var vid = videoMap[ark.id];
    if (vid) {
      setPreviewVideoSrc(convertFileSrc(vid.path));
      setPreviewTitle(ark.name);
    }
  }

  async function handlePlayInUE(ark) {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) return;
    var animPath = ark.uePath || null;
    if (!animPath) {
      // Try to find in ueAssets by name
      var found = ueAssets.find(function(a) {
        return a.name && ark.name && (a.name.toLowerCase() === ark.name.toLowerCase() || a.path?.includes(ark.name));
      });
      if (found) animPath = found.path;
    }
    if (!animPath) { alert('UE asset path not found for this animation. Ensure UE is connected and re-scan.'); return; }
    await bridge.playAnimationInUE(animPath, config.skeletonPath || '');
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------
  function buildExportSettings() {
    var res = (config.exportResolution || '1920x1080').split('x');
    return {
      outputFolder: config.videoExportsPath || '',
      width: parseInt(res[0], 10) || 1920,
      height: parseInt(res[1], 10) || 1080,
      skeletonPath: config.skeletonPath || '',
      filenamePattern: config.filenamePattern || '{AnimName}',
      bgColor: '#000000',
      camera: config.cameraPreset || 'auto',
    };
  }

  async function handleExportSingle(ark) {
    var mgr = exportMgrRef.current;
    if (!mgr) return;
    // Enrich with UE path
    var enriched = { ...ark };
    var found = ueAssets.find(function(a) { return a.name?.toLowerCase() === ark.name?.toLowerCase() || a.path?.includes(ark.name); });
    if (found) enriched.uePath = found.path;
    mgr.enqueue([enriched], buildExportSettings());
    mgr.startQueue();
    setTab('export');
  }

  function handleExportSelected() {
    var mgr = exportMgrRef.current;
    if (!mgr || !scanResult) return;
    var toExport = scanResult.arks.filter(function(a) { return selectedArkIds.has(a.id); }).map(function(a) {
      var enriched = { ...a };
      var found = ueAssets.find(function(u) { return u.name?.toLowerCase() === a.name?.toLowerCase(); });
      if (found) enriched.uePath = found.path;
      return enriched;
    });
    if (!toExport.length) { alert('Select animations first (Ctrl+click rows in the catalog).'); return; }
    mgr.enqueue(toExport, buildExportSettings());
    mgr.startQueue();
    setTab('export');
  }

  function handleExportAllMissing() {
    var mgr = exportMgrRef.current;
    if (!mgr || !scanResult) return;
    var missing = scanResult.arks.filter(function(a) { return !videoMap[a.id]; }).map(function(a) {
      var enriched = { ...a };
      var found = ueAssets.find(function(u) { return u.name?.toLowerCase() === a.name?.toLowerCase(); });
      if (found) enriched.uePath = found.path;
      return enriched;
    });
    if (!missing.length) { alert('All animations already have video exports!'); return; }
    mgr.enqueue(missing, buildExportSettings());
    mgr.startQueue();
    setTab('export');
  }

  // ---------------------------------------------------------------------------
  // Sequence builder
  // ---------------------------------------------------------------------------
  function handleAddToSequence(ark) {
    setSequence(function(prev) { return [...prev, { ...ark, clipId: Date.now() + Math.random() }]; });
  }

  function handleRemoveFromSequence(index) {
    setSequence(function(prev) { return prev.filter(function(_, i) { return i !== index; }); });
  }

  // Pointer-event drag reorder for sequence clips
  function handleSeqDragStart(e, index) {
    dragRef.current = { active: true, fromIndex: index, toIndex: index };
    setDragFrom(index);

    function onMove(ev) {
      var els = document.elementsFromPoint(ev.clientX / getZoom(), ev.clientY / getZoom());
      var target = els.find(function(el) { return el.dataset && el.dataset.clipIndex !== undefined; });
      if (target) {
        var toIdx = parseInt(target.dataset.clipIndex, 10);
        if (toIdx !== dragRef.current.toIndex) {
          dragRef.current.toIndex = toIdx;
          setDragOver(toIdx);
        }
      }
    }

    function onUp() {
      var from = dragRef.current.fromIndex;
      var to = dragRef.current.toIndex;
      if (from !== to && from >= 0 && to >= 0) {
        setSequence(function(prev) {
          var next = [...prev];
          var item = next.splice(from, 1)[0];
          next.splice(to, 0, item);
          return next;
        });
      }
      dragRef.current = { active: false, fromIndex: -1, toIndex: -1 };
      setDragFrom(-1);
      setDragOver(-1);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // Sequence video playback
  async function handlePlaySequence() {
    if (!sequence.length) return;
    var clips = sequence.filter(function(c) { return videoMap[c.id]; });
    if (!clips.length) { alert('No video previews available for the animations in the sequence. Export MP4s first.'); return; }
    setSeqPlaying(true);
    seqIndexRef.current = 0;

    function playNext() {
      var idx = seqIndexRef.current;
      if (idx >= clips.length) { setSeqPlaying(false); return; }
      var clip = clips[idx];
      var src = convertFileSrc(videoMap[clip.id].path);
      setPreviewVideoSrc(src);
      setPreviewTitle('Sequence: ' + (idx + 1) + ' / ' + clips.length + ' — ' + clip.behaviorName);
      // Move to next after video ends (handled by video onEnded via setTimeout estimate)
      seqIndexRef.current++;
    }

    playNext();
  }

  function handlePlaySequenceInUE() {
    var bridge = bridgeRef.current;
    if (!bridge || !bridge.isConnected) { alert('UE must be connected to play the sequence in UE.'); return; }
    // Play each clip sequentially in UE (fire and forget, UE handles timing)
    var delay = 0;
    for (var clip of sequence) {
      var animPath = ueAssets.find(function(a) { return a.name?.toLowerCase() === clip.name?.toLowerCase(); })?.path;
      if (!animPath) continue;
      // eslint-disable-next-line no-loop-func
      (function(path, d) {
        setTimeout(function() { bridge.playAnimationInUE(path, config.skeletonPath || ''); }, d);
      })(animPath, delay);
      delay += 4000; // 4s per clip placeholder
    }
  }

  function handleExportSequenceJson() {
    var data = sequence.map(function(c) {
      return {
        name: c.name,
        sitType: c.sitType,
        slotConfig: c.slotConfig,
        propType: c.propType,
        behaviorName: c.behaviorName,
        uePath: ueAssets.find(function(a) { return a.name?.toLowerCase() === c.name?.toLowerCase(); })?.path || null,
        videoPath: videoMap[c.id]?.path || null,
      };
    });
    var json = JSON.stringify({ sequence: data, createdAt: new Date().toISOString() }, null, 2);
    var blob = new Blob([json], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'animation-sequence-' + Date.now() + '.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---------------------------------------------------------------------------
  // Catalog filter / grouping
  // ---------------------------------------------------------------------------
  var filteredArks = useMemo(function() {
    if (!scanResult) return [];
    var arks = scanResult.arks;
    var q = searchText.trim().toLowerCase();
    return arks.filter(function(a) {
      if (filterSitType && a.sitType !== filterSitType) return false;
      if (filterSlot && a.slotConfig !== filterSlot) return false;
      if (filterProp && a.propType !== filterProp) return false;
      if (!filterStaging && a.isStaging) return false;
      if (q && !a.name.toLowerCase().includes(q) && !a.behaviorName?.toLowerCase().includes(q) && !a.propType?.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [scanResult, searchText, filterSitType, filterSlot, filterProp, filterStaging]);

  var sitTypes = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.sitType; }))].filter(Boolean).sort();
  }, [scanResult]);

  var slotConfigs = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.slotConfig; }))].filter(Boolean).sort();
  }, [scanResult]);

  var propTypes = useMemo(function() {
    if (!scanResult) return [];
    return [...new Set(scanResult.arks.map(function(a) { return a.propType; }))].filter(Boolean).sort();
  }, [scanResult]);

  var exportStats = exportMgrRef.current ? exportMgrRef.current.getStats() : { total: 0, done: 0, pct: 0, running: 0, queued: 0 };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  var TABS = [
    { id: 'catalog', label: 'Catalog' },
    { id: 'sequence', label: 'Sequence' },
    { id: 'export', label: exportQueue.length > 0 ? 'Export (' + exportStats.queued + '+' + exportStats.running + ')' : 'Export' },
    { id: 'settings', label: 'Settings' },
  ];

  var S = {
    root: { display: 'flex', flexDirection: 'column', height: '100%', background: '#0f172a', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif', overflow: 'hidden' },
    header: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0 },
    title: { fontSize: 16, fontWeight: 700, color: '#e2e8f0', marginRight: 8 },
    tabBar: { display: 'flex', borderBottom: '1px solid #334155', background: '#1e293b', flexShrink: 0 },
    tab: function(active) { return {
      padding: '8px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
      color: active ? '#60a5fa' : '#64748b', background: 'none', border: 'none',
      borderBottom: active ? '2px solid #3b82f6' : '2px solid transparent',
    }; },
    body: { display: 'flex', flex: 1, overflow: 'hidden' },
    sidebar: { width: 340, borderRight: '1px solid #1e293b', display: 'flex', flexDirection: 'column', overflow: 'hidden' },
    main: { flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
    filterRow: { display: 'flex', gap: 6, padding: '8px 10px', background: '#1e293b', borderBottom: '1px solid #0f172a', flexShrink: 0 },
    scrollList: { flex: 1, overflowY: 'auto' },
    statusBar: { padding: '4px 12px', background: '#1e293b', borderTop: '1px solid #334155', fontSize: 11, color: '#64748b', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 },
    btn: function(variant) {
      var variants = {
        primary: { padding: '5px 14px', borderRadius: 6, border: 'none', background: '#2563eb', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' },
        ghost: { padding: '5px 12px', borderRadius: 6, border: '1px solid #334155', background: 'none', color: '#94a3b8', fontSize: 12, cursor: 'pointer' },
        danger: { padding: '5px 12px', borderRadius: 6, border: '1px solid #ef4444', background: 'none', color: '#f87171', fontSize: 12, cursor: 'pointer' },
        violet: { padding: '5px 14px', borderRadius: 6, border: 'none', background: '#7c3aed', color: '#fff', fontSize: 12, fontWeight: 600, cursor: 'pointer' },
      };
      return variants[variant] || variants.ghost;
    },
  };

  return (
    <div style={S.root}>
      {/* Header */}
      <div style={S.header}>
        <span style={S.title}><W k="Animation Viewer" /></span>
        <ConnectionBadge status={ueStatus} />
        <button onClick={handleConnectUE} style={S.btn(ueStatus === 'connected' ? 'ghost' : 'primary')}>
          {ueStatus === 'connected' ? 'Disconnect UE' : ueStatus === 'connecting' ? 'Connecting…' : 'Connect UE'}
        </button>
        <div style={{ flex: 1 }} />
        <button onClick={handleScan} disabled={scanning} style={S.btn('violet')}>
          {scanning ? scanProgress || 'Scanning…' : '⟳ Scan Content'}
        </button>
      </div>

      {/* Tabs */}
      <div style={S.tabBar}>
        {TABS.map(function(tb) {
          return (
            <button key={tb.id} style={S.tab(tab === tb.id)} onClick={function() { setTab(tb.id); }}>
              {tb.label}
            </button>
          );
        })}
      </div>

      {/* Error banner */}
      {scanError && (
        <div style={{ padding: '8px 16px', background: '#450a0a', color: '#f87171', fontSize: 13, borderBottom: '1px solid #7f1d1d', display: 'flex', alignItems: 'center', gap: 8 }}>
          ⚠ {scanError}
          <button onClick={function() { setScanError(null); }} style={{ background: 'none', border: 'none', color: '#f87171', cursor: 'pointer', marginLeft: 'auto' }}>×</button>
        </div>
      )}

      {/* Tab: Settings */}
      {tab === 'settings' && (
        <div style={{ flex: 1, overflowY: 'auto' }}>
          <SettingsPanel config={config} onChange={updateConfig} />
        </div>
      )}

      {/* Tab: Catalog */}
      {tab === 'catalog' && (
        <div style={S.body}>
          {/* Sidebar: catalog list */}
          <div style={S.sidebar}>
            {/* Filters */}
            <div style={{ ...S.filterRow, flexDirection: 'column', gap: 6 }}>
              <input
                placeholder={t('Search animations…')}
                value={searchText}
                onChange={function(e) { setSearchText(e.target.value); }}
                style={{ padding: '5px 8px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 12, width: '100%', boxSizing: 'border-box' }}
              />
              <div style={{ display: 'flex', gap: 6 }}>
                <select value={filterSitType} onChange={function(e) { setFilterSitType(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Sit Types</option>
                  {sitTypes.map(function(s) { return <option key={s} value={s}>{s}</option>; })}
                </select>
                <select value={filterSlot} onChange={function(e) { setFilterSlot(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Slots</option>
                  {slotConfigs.map(function(s) { return <option key={s} value={s}>{s}</option>; })}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select value={filterProp} onChange={function(e) { setFilterProp(e.target.value); }}
                  style={{ flex: 1, padding: '4px 6px', borderRadius: 5, border: '1px solid #334155', background: '#0f172a', color: '#e2e8f0', fontSize: 11 }}>
                  <option value="">All Props</option>
                  {propTypes.map(function(p) { return <option key={p} value={p}>{p}</option>; })}
                </select>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#94a3b8', whiteSpace: 'nowrap', cursor: 'pointer' }}>
                  <input type="checkbox" checked={filterStaging} onChange={function(e) { setFilterStaging(e.target.checked); }} />
                  +Staging
                </label>
              </div>
            </div>

            {/* No scan state */}
            {!scanResult && !scanning && (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: 13, textAlign: 'center', padding: 24 }}>
                Configure the UE Content Root in Settings,<br />then click "Scan Content" to discover animations.
              </div>
            )}

            {/* Scanning state */}
            {scanning && (
              <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#60a5fa', gap: 10 }}>
                <div style={{ fontSize: 13 }}>{scanProgress}</div>
              </div>
            )}

            {/* Catalog list */}
            {scanResult && !scanning && (
              <div style={S.scrollList}>
                {filteredArks.length === 0 && (
                  <div style={{ padding: 20, color: '#475569', fontSize: 13, textAlign: 'center' }}>No animations match the current filters.</div>
                )}
                {filteredArks.map(function(ark) {
                  return (
                    <div
                      key={ark.id}
                      data-clip-index={ark.id}
                      onClick={function(e) {
                        if (e.ctrlKey || e.metaKey) {
                          setSelectedArkIds(function(prev) {
                            var next = new Set(prev);
                            if (next.has(ark.id)) next.delete(ark.id); else next.add(ark.id);
                            return next;
                          });
                        } else {
                          setSelectedArk(ark);
                          setSelectedArkIds(new Set([ark.id]));
                        }
                      }}
                    >
                      <CatalogRow
                        ark={ark}
                        selected={selectedArkIds.has(ark.id)}
                        hasVideo={!!videoMap[ark.id]}
                        ueConnected={ueStatus === 'connected'}
                        onSelect={function(a) { setSelectedArk(a); }}
                        onPreview={handlePreview}
                        onPlayInUE={handlePlayInUE}
                        onExport={handleExportSingle}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Main: preview + detail */}
          <div style={{ ...S.main, padding: 16, gap: 12, overflow: 'hidden' }}>
            {/* Video preview */}
            <div style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 0 }}>
              <VideoPreviewPanel
                src={previewVideoSrc}
                title={previewTitle}
                onClose={function() { setPreviewVideoSrc(null); setPreviewTitle(''); }}
              />
            </div>

            {/* Selected ARK detail */}
            {selectedArk && (
              <div style={{ background: '#1e293b', borderRadius: 8, padding: 14, border: '1px solid #334155', flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 10 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0', marginBottom: 2 }}>{selectedArk.name}</div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>{selectedArk.filePath || 'Path unknown — scan with UE connected for full paths'}</div>
                  </div>
                  <ScoreBadge score={selectedArk.score} />
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
                  <Pill label={'Sit: ' + (selectedArk.sitType || '?')} color="#60a5fa" />
                  <Pill label={'Slot: ' + (selectedArk.slotConfig || '?')} color="#94a3b8" />
                  <Pill label={'Prop: ' + (selectedArk.propType || '?')} color="#a78bfa" />
                  {selectedArk.gender && <Pill label={selectedArk.gender === 'M' ? 'Male' : 'Female'} color="#fb923c" />}
                  {selectedArk.characterTag && <Pill label={selectedArk.characterTag} color="#fbbf24" />}
                  {selectedArk.isStaging && <Pill label="Staging" color="#fbbf24" />}
                  {selectedArk.score && <Pill label={'Trans: ' + (selectedArk.score.hasTransition ? 'Yes' : 'No')} color={selectedArk.score.hasTransition ? '#4ade80' : '#64748b'} />}
                  {selectedArk.score && <Pill label={'Idles: ' + selectedArk.score.idleCount} color="#38bdf8" />}
                  {selectedArk.score && <Pill label={selectedArk.score.hasAttentive && selectedArk.score.hasOneShot ? 'Both ER' : selectedArk.score.hasAttentive ? 'Attentive' : selectedArk.score.hasOneShot ? 'OneShot' : 'No ER'} color="#c084fc" />}
                </div>

                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={function() { handleAddToSequence(selectedArk); setTab('sequence'); }} style={S.btn('primary')}>
                    + Add to Sequence
                  </button>
                  {videoMap[selectedArk.id] && (
                    <button onClick={function() { handlePreview(selectedArk); }} style={S.btn('ghost')}>Preview Video</button>
                  )}
                  {ueStatus === 'connected' && (
                    <button onClick={function() { handlePlayInUE(selectedArk); }} style={S.btn('ghost')}>Play in UE</button>
                  )}
                  <button
                    onClick={function() { handleExportSingle(selectedArk); }}
                    disabled={ueStatus !== 'connected'}
                    title={ueStatus !== 'connected' ? 'Requires UE connection' : 'Export to MP4'}
                    style={{ ...S.btn('violet'), opacity: ueStatus !== 'connected' ? 0.4 : 1, cursor: ueStatus !== 'connected' ? 'not-allowed' : 'pointer' }}>
                    Export MP4
                  </button>
                </div>
              </div>
            )}

            {/* Multi-select actions */}
            {selectedArkIds.size > 1 && (
              <div style={{ background: '#1e1b4b', borderRadius: 8, padding: '10px 14px', border: '1px solid #4f46e5', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                <span style={{ fontSize: 12, color: '#a5b4fc', fontWeight: 600 }}>{selectedArkIds.size} selected</span>
                <button onClick={function() {
                  var toAdd = filteredArks.filter(function(a) { return selectedArkIds.has(a.id); });
                  setSequence(function(prev) { return [...prev, ...toAdd.map(function(a) { return { ...a, clipId: Date.now() + Math.random() }; })]; });
                  setTab('sequence');
                }} style={S.btn('primary')}>+ Add All to Sequence</button>
                <button onClick={handleExportSelected} disabled={ueStatus !== 'connected'}
                  style={{ ...S.btn('violet'), opacity: ueStatus !== 'connected' ? 0.4 : 1, cursor: ueStatus !== 'connected' ? 'not-allowed' : 'pointer' }}>
                  Export Selected MP4s
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab: Sequence Builder */}
      {tab === 'sequence' && (
        <div style={{ ...S.body, flexDirection: 'column', overflow: 'hidden' }}>
          {/* Toolbar */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0' }}><W k="Sequence Builder" /></span>
            <span style={{ fontSize: 12, color: '#64748b' }}>{sequence.length} clip{sequence.length !== 1 ? 's' : ''}</span>
            <div style={{ flex: 1 }} />
            {sequence.length > 0 && (
              <>
                <button onClick={handlePlaySequence} style={S.btn('primary')}>▶ Preview (Video)</button>
                {ueStatus === 'connected' && (
                  <button onClick={handlePlaySequenceInUE} style={S.btn('ghost')}>▶ Play in UE</button>
                )}
                <button onClick={handleExportSequenceJson} style={S.btn('ghost')}>↓ Export JSON</button>
                <button onClick={function() { setSequence([]); }} style={S.btn('danger')}>Clear</button>
              </>
            )}
          </div>

          {/* Video preview for sequence playback */}
          {(seqPlaying || previewVideoSrc) && (
            <div style={{ height: 220, padding: '0 16px 10px', flexShrink: 0 }}>
              <VideoPreviewPanel src={previewVideoSrc} title={previewTitle} onClose={function() { setPreviewVideoSrc(null); setSeqPlaying(false); }} />
            </div>
          )}

          {/* Timeline */}
          <div style={{ flex: 1, overflowX: 'auto', overflowY: 'hidden', padding: 16 }}>
            {sequence.length === 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#475569', fontSize: 14, textAlign: 'center' }}>
                Add animations from the Catalog tab to build a sequence.<br />
                <span style={{ fontSize: 12, marginTop: 6, display: 'block' }}>Drag clips to reorder. Click × to remove.</span>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 20, padding: '8px 4px', minHeight: 90 }}>
                {sequence.map(function(clip, idx) {
                  return (
                    <div key={clip.clipId || idx} data-clip-index={idx}>
                      <SequenceClip
                        clip={clip}
                        index={idx}
                        total={sequence.length}
                        onRemove={handleRemoveFromSequence}
                        onDragStart={handleSeqDragStart}
                        dragging={dragFrom === idx}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sequence catalog quick-add sidebar */}
          {scanResult && (
            <div style={{ height: 220, borderTop: '1px solid #1e293b', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              <div style={{ padding: '6px 12px', background: '#1e293b', fontSize: 12, fontWeight: 600, color: '#94a3b8', borderBottom: '1px solid #0f172a' }}>
                Quick Add — click an animation to append to sequence
              </div>
              <div style={{ overflowY: 'auto', flex: 1 }}>
                {filteredArks.map(function(ark) {
                  return (
                    <div
                      key={ark.id}
                      onClick={function() { handleAddToSequence(ark); }}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px', borderBottom: '1px solid #0f172a', cursor: 'pointer', fontSize: 12, color: '#94a3b8' }}
                    >
                      <Pill label={ark.sitType || '?'} color="#60a5fa" />
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#cbd5e1' }}>{ark.behaviorName || ark.name}</span>
                      <span style={{ fontSize: 10, color: '#475569' }}>{ark.slotConfig}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab: Export */}
      {tab === 'export' && (
        <div style={{ ...S.body, flexDirection: 'column', overflow: 'hidden' }}>
          {/* Toolbar */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#1e293b', borderBottom: '1px solid #334155', flexShrink: 0 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#e2e8f0' }}><W k="MP4 Export Queue" /></span>
            <ConnectionBadge status={ueStatus} />
            <div style={{ flex: 1 }} />
            {scanResult && ueStatus === 'connected' && (
              <button onClick={handleExportAllMissing} style={S.btn('violet')}>Export All Missing</button>
            )}
            {exportQueue.length > 0 && (
              <>
                {!exportRunning && (
                  <button onClick={function() { exportMgrRef.current?.startQueue(); }} style={S.btn('primary')}>▶ Start Queue</button>
                )}
                <button onClick={function() { exportMgrRef.current?.cancelAll(); }} style={S.btn('danger')}>Cancel All</button>
                <button onClick={function() { exportMgrRef.current?.clearCompleted(); }} style={S.btn('ghost')}>Clear Done</button>
              </>
            )}
          </div>

          {/* Stats bar */}
          {exportQueue.length > 0 && (
            <div style={{ padding: '8px 16px', background: '#0f172a', borderBottom: '1px solid #1e293b', display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
              <span style={{ fontSize: 12, color: '#94a3b8' }}>
                {exportStats.done} done · {exportStats.running} running · {exportStats.queued} queued · {exportStats.failed} failed
              </span>
              <div style={{ flex: 1, height: 4, borderRadius: 2, background: '#1e293b', overflow: 'hidden' }}>
                <div style={{ width: exportStats.pct + '%', height: '100%', background: '#3b82f6', transition: 'width 0.3s' }} />
              </div>
              <span style={{ fontSize: 12, color: '#64748b' }}>{exportStats.pct}%</span>
            </div>
          )}

          {/* Queue list */}
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {exportQueue.length === 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#475569', fontSize: 14, gap: 10, textAlign: 'center', padding: 32 }}>
                No export jobs queued.
                <span style={{ fontSize: 12 }}>
                  {ueStatus !== 'connected'
                    ? 'Connect UE to enable MP4 export, then click "Export MP4" on any animation.'
                    : 'Click "Export MP4" on an animation in the Catalog, or use "Export All Missing".'}
                </span>
              </div>
            )}
            {exportQueue.map(function(job) {
              return (
                <ExportJobRow
                  key={job.id}
                  job={job}
                  onCancel={function(id) { exportMgrRef.current?.cancelJob(id); }}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* Status bar */}
      <div style={S.statusBar}>
        {scanResult ? (
          <>
            <span>{scanResult.arks.length} ARKs · {scanResult.behaviors.length} Behaviors · {Object.keys(videoMap).length} videos matched</span>
            <span style={{ color: '#475569' }}>Scanned {new Date(scanResult.scannedAt).toLocaleTimeString()}</span>
          </>
        ) : (
          <span>No scan yet</span>
        )}
        <div style={{ flex: 1 }} />
        {ueAssets.length > 0 && <span style={{ color: '#4ade80' }}>{ueAssets.length} UE assets</span>}
        {exportRunning && <span style={{ color: '#60a5fa' }}>Exporting…</span>}
      </div>
    </div>
  );
}
