/**
 * ueRemoteBridge.js
 * HTTP + WebSocket bridge to Unreal Engine Remote Control API.
 *
 * UE Remote Control endpoints:
 *   HTTP  → localhost:30010  (GET /remote/info, PUT /remote/object/call, etc.)
 *   WS    → localhost:30020  (real-time events, playback commands)
 *
 * All HTTP requests go through window.appAPI.httpRequestJson so CORS is bypassed
 * via the Tauri Rust backend.
 *
 * WebSocket is opened directly in the browser (same host, no CORS issue).
 */

// ---------------------------------------------------------------------------
// Python script templates for UE Python execution via Remote Control
// ---------------------------------------------------------------------------

const PY = {
  /** List all AnimSequence assets in the project */
  listAnimSequences: () => `
import unreal, json
ar = unreal.AssetRegistryHelpers.get_asset_registry()
assets = ar.get_assets_by_class(unreal.TopLevelAssetPath('/Script/Engine', 'AnimSequence'), True)
result = []
for a in assets:
    # object_path removed in UE5.1 — reconstruct from package_name + asset_name
    pkg = str(a.package_name)
    name = str(a.asset_name)
    path = pkg + '.' + name
    result.append({
        'name': name,
        'path': path,
        'package': str(a.package_path),
    })
_result = json.dumps(result)
`.trim(),

  /** Get animation metadata (duration, frame count, skeleton) */
  getAnimMeta: (assetPath) => `
import unreal, json
anim = unreal.load_asset('${assetPath}')
if anim:
    sk = anim.get_editor_property('skeleton')
    result = {
        'name': str(anim.get_fname()),
        'path': '${assetPath}',
        'frameCount': int(anim.get_editor_property('number_of_frames') or 0),
        'rateScale': float(anim.get_editor_property('rate_scale') or 1.0),
        'skeleton': str(sk.get_path_name()) if sk else None,
    }
    _result = json.dumps(result)
else:
    _result = json.dumps({'error': 'Asset not found'})
`.trim(),

  /**
   * List StaticMesh and SkeletalMesh assets under the given UE content paths.
   * Used for the prop browser.
   * @param {string[]} searchPaths  UE content paths, e.g. ['/Game/Gameplay/Stations']
   */
  listStationProps: (searchPaths) => `
import unreal, json
PATHS = ${JSON.stringify(searchPaths || ['/Game/Gameplay/Stations', '/Game/Art/Props/Stations'])}
MESH_CLASSES = {'StaticMesh', 'SkeletalMesh'}
ar = unreal.AssetRegistryHelpers.get_asset_registry()
result = []
seen = set()
for sp in PATHS:
    try:
        assets = ar.get_assets_by_path(sp, True)
        for a in assets:
            cls = str(a.asset_class_path.asset_name)
            if cls not in MESH_CLASSES:
                continue
            pkg = str(a.package_name)
            name = str(a.asset_name)
            key = pkg + '.' + name
            if key in seen:
                continue
            seen.add(key)
            result.append({'name': name, 'path': key, 'type': cls})
    except:
        pass
result.sort(key=lambda x: x['name'])
_result = json.dumps(result)
`.trim(),

  /** List all SkeletalMesh assets for skeleton selection */
  listSkeletons: () => `
import unreal, json
ar = unreal.AssetRegistryHelpers.get_asset_registry()
assets = ar.get_assets_by_class(unreal.TopLevelAssetPath('/Script/Engine', 'Skeleton'), True)
result = [{'name': str(a.asset_name), 'path': str(a.package_name) + '.' + str(a.asset_name)} for a in assets]
_result = json.dumps(result)
`.trim(),

  /** Spawn a preview SkeletalMeshActor and play an animation */
  spawnAndPlay: (skeletonPath, animPath, label) => `
import unreal
world = unreal.EditorLevelLibrary.get_editor_world()
loc = unreal.Vector(0, 0, 0)
rot = unreal.Rotator(0, 0, 0)
actor = unreal.EditorLevelLibrary.spawn_actor_from_class(
    unreal.SkeletalMeshActor, loc, rot
)
actor.set_actor_label('${label || 'AnimPreview'}')
smc = actor.get_component_by_class(unreal.SkeletalMeshComponent)
if smc:
    anim = unreal.load_asset('${animPath}')
    smc.play_animation(anim, False)
print('ok')
`.trim(),

  /**
   * Query a single ARK Data Asset and return all its animation entries
   * with real parent_asset information.
   * Returns array of { name, path, isParented, parentName }
   */
  getArkAnimations: (arkAssetPath) => `
import unreal, json
result = []
ark = unreal.load_asset('${arkAssetPath}')
if not ark:
    _result = json.dumps({'error': 'ARK not found: ${arkAssetPath}'})
else:
    # Try common property names for animation collections in Data Assets
    anim_entries = []
    for prop in ['animations', 'animation_entries', 'anim_list', 'entries', 'anims']:
        try:
            val = ark.get_editor_property(prop)
            if val:
                anim_entries = list(val)
                break
        except:
            pass
    for entry in anim_entries:
        anim = None
        for aprop in ['animation', 'anim_sequence', 'anim', 'sequence']:
            try:
                anim = entry.get_editor_property(aprop)
                if anim:
                    break
            except:
                pass
        if not anim:
            continue
        parent = None
        try:
            parent = anim.get_editor_property('parent_asset')
        except:
            pass
        result.append({
            'name': str(anim.get_fname()),
            'path': str(anim.get_path_name()),
            'isParented': parent is not None,
            'parentName': str(parent.get_fname()) if parent else None,
        })
    _result = json.dumps(result)
`.trim(),

  /**
   * Query all ARK Data Assets found in a given path and return their
   * animation entries with parentage info. Used for bulk offline->UE enrichment.
   */
  getAllArkAnimations: (contentPath) => `
import unreal, json
ar = unreal.AssetRegistryHelpers.get_asset_registry()
results = {}
# Find all assets under the Stations/ARK_Files path
all_assets = ar.get_assets_by_path('${contentPath.replace(/\\/g, '/')}', True)
for asset_data in all_assets:
    name = str(asset_data.asset_name)
    if not name.startswith('ARK_Station'):
        continue
    ark = unreal.load_asset(str(asset_data.package_name) + '.' + str(asset_data.asset_name))
    if not ark:
        continue
    anim_entries = []
    for prop in ['animations', 'animation_entries', 'anim_list', 'entries', 'anims']:
        try:
            val = ark.get_editor_property(prop)
            if val:
                anim_entries = list(val)
                break
        except:
            pass
    ark_anims = []
    for entry in anim_entries:
        anim = None
        for aprop in ['animation', 'anim_sequence', 'anim', 'sequence']:
            try:
                anim = entry.get_editor_property(aprop)
                if anim: break
            except:
                pass
        if not anim:
            continue
        parent = None
        try:
            parent = anim.get_editor_property('parent_asset')
        except:
            pass
        ark_anims.append({
            'name': str(anim.get_fname()),
            'path': str(anim.get_path_name()),
            'isParented': parent is not None,
            'parentName': str(parent.get_fname()) if parent else None,
        })
    results[name] = ark_anims
_result = json.dumps(results)
`.trim(),

  /**
   * Query all ARK_Station_ data assets under arkFilesPath, filter to those
   * whose Category property references categoryPath, and return each ARK's
   * connection slots (Entry, Exit, Idle 1–N) with the actual anim paths.
   *
   * Returns array of:
   *   { name, package, connections: [{ slot, name, path }] }
   *
   * 'slot' will be a string like "Entry", "Exit", "Idle", or a slot-type enum
   * value — exact value depends on the project's Data Asset class.
   */
  getArksByCategory: (categoryPath, arkFilesPath) => `
import unreal, json, re

CATEGORY_PATH = '${categoryPath}'
ARK_FILES_PATH = '${arkFilesPath}'
JUNK = ('ARK_Category', 'ARK_Schema', 'TEMPLATE', '_TEMP')

ar = unreal.AssetRegistryHelpers.get_asset_registry()
all_assets = ar.get_assets_by_path(ARK_FILES_PATH, True)
ark_assets = [a for a in all_assets
              if str(a.asset_name).startswith('ARK_Station_')
              and not any(j in str(a.asset_name) for j in JUNK)]

cat_asset = None
try:
    cat_asset = unreal.load_asset(CATEGORY_PATH) if CATEGORY_PATH else None
except:
    pass

# ── Parse an ArkEditorConnection using export_text() ─────────────────────────
# dir() on UE Python structs only returns methods (export_text, to_tuple, etc.)
# not data fields.  export_text() serialises the struct to a string like:
#   (ConnectionType=EArkConnectionType::TrIn,AnimSequence=AnimSequence'/Game/...')
# which we can parse without knowing field names.
# ─────────────────────────────────────────────────────────────────────────────
def _parse_conn(conn):
    """Return (slot_str, anim_name, anim_path) from a connection export_text."""
    slot = 'Idle'
    anim_name = None
    anim_path = None
    try:
        raw = conn.export_text().strip()
        # Strip outer parens
        if raw.startswith('(') and raw.endswith(')'):
            raw = raw[1:-1]

        # Split into Key=Value pairs respecting nested parens and quotes
        pairs = {}
        depth = 0
        in_quote = False
        key_buf, val_buf, in_key = '', '', True
        for ch in raw + ',':
            if ch == "'" and not in_key:
                in_quote = not in_quote
                val_buf += ch
            elif in_quote:
                val_buf += ch
            elif ch == '(' and not in_key:
                depth += 1; val_buf += ch
            elif ch == ')' and not in_key:
                depth -= 1; val_buf += ch
            elif ch == '=' and in_key:
                in_key = False; val_buf = ''
            elif ch == ',' and depth == 0 and not in_quote and not in_key:
                pairs[key_buf.strip()] = val_buf.strip()
                key_buf, val_buf, in_key = '', '', True
            else:
                if in_key: key_buf += ch
                else: val_buf += ch

        for k, v in pairs.items():
            kl = k.lower()
            # ── Slot / connection type ──────────────────────────────────────
            # Values look like 'EArkConnectionType::TrIn' or just 'TrIn' or '1'
            if any(kw in kl for kw in ('type', 'slot', 'connection')):
                sv = (v.split('::')[-1] if '::' in v else v).strip().strip("'")
                if sv and '/' not in sv and len(sv) < 60:
                    slot = sv
            # ── Animation asset path ────────────────────────────────────────
            # Values look like: AnimSequence'/Game/.../Name.Name'
            # or just '/Game/.../Name.Name'
            pm = re.search(r"'(/Game/[^']+)'", v)
            if not pm:
                pm = re.search(r'"(/Game/[^"]+)"', v)
            if pm:
                anim_path = pm.group(1)
                # Path is often /Folder/Name.Name — asset name is after last '/'
                last_seg = anim_path.split('/')[-1]
                anim_name = last_seg.split('.')[0] if '.' in last_seg else last_seg
    except:
        pass
    return slot, anim_name, anim_path

# ── Process all ARKs ─────────────────────────────────────────────────────────
result = []
for asset_data in ark_assets:
    name = str(asset_data.asset_name)
    pkg  = str(asset_data.package_name)
    ark  = unreal.load_asset(pkg + '.' + name)
    if not ark:
        continue

    if cat_asset is not None:
        try:
            if ark.get_editor_property('category') != cat_asset:
                continue
        except:
            pass

    conns_raw = None
    for cp in ('connections', 'Connections'):
        try:
            v = ark.get_editor_property(cp)
            if v is not None:
                conns_raw = list(v)
                break
        except:
            pass

    connections = []
    for conn in (conns_raw or []):
        slot, anim_name, anim_path = _parse_conn(conn)
        if anim_path:
            connections.append({'slot': slot, 'name': anim_name or '', 'path': anim_path})

    result.append({'name': name, 'package': pkg, 'connections': connections})

_result = json.dumps(result)
`.trim(),

  /**
   * Probe every plausible connection property name on the first ARK_Station_ asset
   * found at arkFilesPath and return what types / lengths are found.
   * Use this when getArksByCategory returns 0 connections to discover the real name.
   */
  inspectArkProperties: (arkFilesPath) => `
import unreal, json
JUNK = ('Category', 'Schema', 'TEMPLATE', '_TEMP', 'Preview', 'Test')
ar = unreal.AssetRegistryHelpers.get_asset_registry()
assets = ar.get_assets_by_path('${arkFilesPath}', True)
ark_data = next((a for a in assets if str(a.asset_name).startswith('ARK_Station_') and not any(j in str(a.asset_name) for j in JUNK)), None)
result = {}
if not ark_data:
    result = {'error': 'No ARK_Station_ assets found in ${arkFilesPath}'}
else:
    name = str(ark_data.asset_name)
    ark = unreal.load_asset(str(ark_data.package_name) + '.' + name)
    if not ark:
        result = {'error': 'load_asset returned None for ' + name}
    else:
        result['ark_name'] = name
        result['ark_class'] = str(type(ark).__name__)
        PROP_NAMES = [
            'connections','Connections','anim_connections','animation_connections',
            'entries','Entries','animConnections','AnimConnections',
            'slots','Slots','slot_configs','SlotConfigs',
            'ark_connections','ArkConnections','station_connections','StationConnections',
            'animation_slots','AnimationSlots','AnimSlots',
            'anims','Anims','animations','Animations','anim_list','AnimList',
            'interaction_connections','InteractionConnections',
            'data','config','category','Category','schema','Schema',
            'anim_data','AnimData','slot_data','SlotData',
            'ark_data','ArkData','station_data','StationData',
            'anim_entries','AnimEntries',
        ]
        props = {}
        for pname in PROP_NAMES:
            try:
                v = ark.get_editor_property(pname)
                if v is None:
                    continue
                t = type(v).__name__
                try:
                    items = list(v)
                    l = len(items)
                    first_type = str(type(items[0]).__name__) if items else ''
                    props[pname] = {'type': t, 'len': l, 'item_type': first_type, 'preview': str(v)[:200]}
                except:
                    props[pname] = {'type': t, 'len': -1, 'preview': str(v)[:200]}
            except Exception as ex:
                err = str(ex)
                if 'not find' not in err.lower() and 'not found' not in err.lower() and 'no property' not in err.lower():
                    props[pname] = {'err': err[:80]}
        result['props'] = props
_result = json.dumps(result)
`.trim(),

  /**
   * Inspect the actual properties of the first ArkEditorConnection struct using
   * dir() so we can identify the correct slot-type and animation property names.
   */
  inspectConnectionProperties: (arkFilesPath) => `
import unreal, json
JUNK = ('Category', 'Schema', 'TEMPLATE', '_TEMP')
ar = unreal.AssetRegistryHelpers.get_asset_registry()
assets = ar.get_assets_by_path('${arkFilesPath}', True)
ark_data = next((a for a in assets if str(a.asset_name).startswith('ARK_Station_') and not any(j in str(a.asset_name) for j in JUNK)), None)
result = {}
if not ark_data:
    result = {'error': 'No ARK_Station_ found'}
else:
    ark = unreal.load_asset(str(ark_data.package_name) + '.' + str(ark_data.asset_name))
    if not ark:
        result = {'error': 'load_asset failed'}
    else:
        try:
            conns = list(ark.get_editor_property('connections'))
            result['ark_name'] = str(ark_data.asset_name)
            result['conn_count'] = len(conns)
            if conns:
                conn = conns[0]
                result['conn_class'] = str(type(conn).__name__)
                # export_text() is the reliable way to read UE struct fields.
                # dir() only returns methods (assign, cast, export_text, etc.)
                # not the actual data properties, so get_editor_property on
                # dir() results always returns nothing.
                try:
                    result['export_text'] = conn.export_text()
                except Exception as ete:
                    result['export_text_error'] = str(ete)
                try:
                    result['to_tuple'] = str(conn.to_tuple())[:500]
                except Exception as te:
                    result['to_tuple_error'] = str(te)
                # Still show dir() for reference
                try:
                    result['dir_attrs'] = [a for a in dir(conn) if not a.startswith('_')]
                except Exception as de:
                    result['dir_error'] = str(de)
        except Exception as e:
            result['error'] = str(e)
_result = json.dumps(result)
`.trim(),

  /** Stop playback by destroying preview actor */
  destroyPreviewActor: (label) => `
import unreal
actors = unreal.EditorLevelLibrary.get_all_level_actors()
for a in actors:
    if a.get_actor_label() == '${label || 'AnimPreview'}':
        unreal.EditorLevelLibrary.destroy_actor(a)
        break
print('ok')
`.trim(),

  /** Set up Movie Render Queue job and start export */
  exportToMp4: ({ animPath, skeletonPath, outputPath, width, height, bgColor, cameraPreset, label }) => `
import unreal, os, json

world = unreal.EditorLevelLibrary.get_editor_world()

# Spawn preview actor
loc = unreal.Vector(0, 0, 0)
rot = unreal.Rotator(0, 0, 0)
actor = unreal.EditorLevelLibrary.spawn_actor_from_class(
    unreal.SkeletalMeshActor, loc, rot
)
actor.set_actor_label('${label || 'MRQ_Export'}')
smc = actor.get_component_by_class(unreal.SkeletalMeshComponent)

anim_asset = unreal.load_asset('${animPath}')
if not anim_asset:
    print(json.dumps({'error': 'Animation asset not found: ${animPath}'}))
    exit()

frame_count = int(anim_asset.get_editor_property('number_of_frames') or 1)
fps = 30

# Create level sequence
seq = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
    '${label || 'MRQ_TempSeq'}', '/Game/_MRQ_Temp',
    unreal.LevelSequence, unreal.LevelSequenceFactoryNew()
)
seq.set_display_rate(unreal.FrameRate(fps, 1))
seq.set_playback_end_seconds(frame_count / fps)

# Bind actor + add animation track
binding = seq.add_possessable(actor)
anim_track = binding.add_track(unreal.MovieSceneSkeletalAnimationTrack)
anim_section = anim_track.add_section()
anim_section.params.animation = anim_asset
anim_section.set_range(0, frame_count)

# Save sequence
unreal.EditorAssetLibrary.save_asset(seq.get_path_name())

# MRQ setup
subsystem = unreal.get_editor_subsystem(unreal.MoviePipelineQueueSubsystem)
queue = subsystem.get_queue()
job = queue.allocate_new_job(unreal.MoviePipelineExecutorJob)
job.map = world.get_outer()
job.sequence = unreal.SoftObjectPath(seq.get_path_name())

settings = job.get_configuration()

# Output settings
output_setting = settings.find_or_add_setting_by_class(unreal.MoviePipelineOutputSetting)
output_setting.output_directory = unreal.DirectoryPath('${outputPath.replace(/\\/g, '\\\\')}')
output_setting.file_name_format = '${label || '{sequence_name}'}'
output_setting.output_frame_rate = unreal.FrameRate(fps, 1)
output_setting.custom_start_frame = 0
output_setting.custom_end_frame = frame_count - 1
output_setting.output_resolution = unreal.IntPoint(${width || 1920}, ${height || 1080})

# Video output
video_output = settings.find_or_add_setting_by_class(unreal.MoviePipelineImageSequenceOutput_PNG)
# Remove PNG, add MP4 via Apple ProRes or fallback
settings.remove_setting(video_output)
try:
    mov_output = settings.find_or_add_setting_by_class(unreal.MoviePipelineAppleProResOutput)
except:
    pass  # Will use image sequence if ProRes not available

# Render
executor = subsystem.render_queue_with_executor(unreal.MoviePipelinePIEExecutor)
print(json.dumps({'status': 'started', 'sequence': seq.get_path_name(), 'frames': frame_count}))
`.trim(),

  /** Clean up temp MRQ sequence */
  cleanupTempSequence: (label) => `
import unreal
path = '/Game/_MRQ_Temp/${label || 'MRQ_TempSeq'}'
if unreal.EditorAssetLibrary.does_asset_exist(path):
    unreal.EditorAssetLibrary.delete_asset(path)
# Also destroy preview actor
actors = unreal.EditorLevelLibrary.get_all_level_actors()
for a in actors:
    if a.get_actor_label() == '${label || 'MRQ_Export'}':
        unreal.EditorLevelLibrary.destroy_actor(a)
        break
print('ok')
`.trim(),
};

// ---------------------------------------------------------------------------
// Bridge class
// ---------------------------------------------------------------------------

class UERemoteBridge {
  constructor(config) {
    this._host = config.host || 'localhost';
    this._httpPort = config.httpPort || 30010;
    this._wsPort = config.wsPort || 30020;
    this._status = 'disconnected'; // disconnected | connecting | connected | error
    this._ws = null;
    this._wsListeners = new Map();
    this._onStatusChange = null;
    this._reconnectTimer = null;
    this._msgIdCounter = 1;
    this._pendingRequests = new Map(); // msgId -> { resolve, reject }
    this._pythonObjectPath = null;    // resolved lazily by _resolvePythonPath()
  }

  get status() { return this._status; }
  get isConnected() { return this._status === 'connected'; }

  onStatusChange(cb) { this._onStatusChange = cb; }

  _setStatus(s) {
    this._status = s;
    if (this._onStatusChange) this._onStatusChange(s);
  }

  // -------------------------------------------------------------------------
  // HTTP helpers (via Tauri backend, CORS-free)
  // -------------------------------------------------------------------------

  _httpBase() {
    return `http://${this._host}:${this._httpPort}`;
  }

  async _httpGet(path) {
    const api = window.appAPI;
    if (!api || !api.httpRequestJson) throw new Error('appAPI.httpRequestJson not available');
    return api.httpRequestJson({ url: this._httpBase() + path, method: 'GET' });
  }

  async _httpPut(path, body) {
    const api = window.appAPI;
    if (!api || !api.httpRequestJson) throw new Error('appAPI.httpRequestJson not available');
    return api.httpRequestJson({
      url: this._httpBase() + path,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  // -------------------------------------------------------------------------
  // Connection / health check
  // -------------------------------------------------------------------------

  async checkHealth() {
    try {
      const resp = await this._httpGet('/remote/info');
      return resp && resp.status === 200;
    } catch {
      return false;
    }
  }

  async connect() {
    this._setStatus('connecting');
    const alive = await this.checkHealth();
    if (!alive) {
      this._setStatus('error');
      return false;
    }
    this._setStatus('connected');
    this._connectWebSocket();
    return true;
  }

  disconnect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._ws) {
      try { this._ws.close(); } catch {}
      this._ws = null;
    }
    this._pythonObjectPath = null; // re-probe on next connect
    this._setStatus('disconnected');
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  _connectWebSocket() {
    if (this._ws && (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)) return;
    try {
      const url = `ws://${this._host}:${this._wsPort}`;
      this._ws = new WebSocket(url);
      this._ws.onopen = () => {};
      this._ws.onmessage = (evt) => this._handleWsMessage(evt);
      this._ws.onerror = () => { this._ws = null; };
      this._ws.onclose = () => {
        this._ws = null;
        if (this._status === 'connected') {
          this._reconnectTimer = setTimeout(() => this._connectWebSocket(), 5000);
        }
      };
    } catch {}
  }

  _handleWsMessage(evt) {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }

    // Resolve pending request
    if (msg.RequestId && this._pendingRequests.has(msg.RequestId)) {
      const { resolve } = this._pendingRequests.get(msg.RequestId);
      this._pendingRequests.delete(msg.RequestId);
      resolve(msg);
    }

    // Broadcast to channel listeners
    const channel = msg.Channel || msg.Type || '';
    if (this._wsListeners.has(channel)) {
      this._wsListeners.get(channel).forEach(cb => cb(msg));
    }
    // Wildcard listeners
    if (this._wsListeners.has('*')) {
      this._wsListeners.get('*').forEach(cb => cb(msg));
    }
  }

  onWsMessage(channel, cb) {
    if (!this._wsListeners.has(channel)) this._wsListeners.set(channel, new Set());
    this._wsListeners.get(channel).add(cb);
    return () => this._wsListeners.get(channel).delete(cb);
  }

  _wsSend(payload) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Remote Control API calls
  // -------------------------------------------------------------------------

  /** Call a function on a UObject */
  async callObject(objectPath, functionName, parameters = {}) {
    return this._httpPut('/remote/object/call', {
      objectPath,
      functionName,
      parameters,
      generateTransaction: true,
    });
  }

  /** Read/write a property on a UObject */
  async getProperty(objectPath, propertyName) {
    return this._httpPut('/remote/object/property', {
      objectPath,
      propertyName,
      access: 'READ_ACCESS',
    });
  }

  async setProperty(objectPath, propertyName, propertyValue) {
    return this._httpPut('/remote/object/property', {
      objectPath,
      propertyName,
      propertyValue,
      access: 'WRITE_TRANSACTION_ACCESS',
    });
  }

  /**
   * Probe for the correct Python library object path and verify it is
   * accessible (not blocked by RC project settings).
   *
   * Two distinct failure modes:
   *   "does not exist"          → wrong path / Python plugin not installed
   *   "cannot be accessed remotely" → path is correct but RC blocks Default__ objects
   *
   * When access is blocked we surface a clear fix instruction rather than
   * silently trying more paths (they all fail the same way).
   */
  async _resolvePythonPath() {
    if (this._pythonObjectPath) return this._pythonObjectPath;

    const candidates = [
      '/Script/PythonScriptPlugin.Default__PythonScriptLibrary',   // UE5 standard
      '/Engine/PythonScriptPlugin.Default__PythonScriptLibrary',   // UE4 / early UE5
      '/Script/Python.Default__PythonScriptLibrary',               // some UE5 alternates
    ];

    let accessBlocked = false;

    for (const path of candidates) {
      try {
        const resp = await this._httpPut('/remote/object/call', {
          objectPath: path,
          functionName: 'ExecutePythonScript',
          parameters: { PythonScript: 'print("ping")' },
          generateTransaction: false,
        });

        const errText = String(
          resp?.data?.error || resp?.data?.message || resp?.error || ''
        ).toLowerCase();

        if (errText.includes('cannot be accessed remotely') ||
            errText.includes('check remote control project settings') ||
            errText.includes('not allowed')) {
          // Path exists but RC security is blocking it — same for all candidates,
          // no point trying more paths.
          accessBlocked = true;
          break;
        }

        if (errText.includes('does not exist')) {
          continue; // try next candidate
        }

        // No blocking error — path works
        this._pythonObjectPath = path;
        console.log('[UEBridge] Resolved Python path:', path);
        return path;

      } catch {
        // network / parse error — try next
      }
    }

    if (accessBlocked) {
      throw new Error(
        'UE Remote Control is blocking Python calls (Default__ object access denied).\n\n' +
        'Fix in UE (one-time, ~30 seconds):\n' +
        '  1. Edit → Project Settings\n' +
        '  2. Search "Remote Control" in the left panel\n' +
        '  3. Under "Remote Control API Plugin" enable:\n' +
        '       ✓ Allow Default Object Remote Access\n' +
        '  4. In the UE console (backtick `) run:\n' +
        '       WebControl.RestartServer\n\n' +
        'If "Allow Default Object Remote Access" is not visible, also enable:\n' +
        '  Edit → Plugins → search "Python Editor Script Plugin" → tick Enabled\n' +
        '  then restart UE.'
      );
    }

    throw new Error(
      'UE Python plugin not found.\n\n' +
      'Fix:\n' +
      '  Edit → Plugins → search "Python Editor Script Plugin" → Enable → restart UE'
    );
  }

  /** Execute a Python script in the UE editor */
  async executePython(script) {
    const objectPath = await this._resolvePythonPath();
    // Send only PythonScript — passing PythonOutputs with any struct causes a
    // UE Remote Control crash across multiple UE5 versions. Never send it.
    const resp = await this._httpPut('/remote/object/call', {
      objectPath,
      functionName: 'ExecutePythonScript',
      parameters: { PythonScript: script },
      generateTransaction: false,
    });

    // Surface access-blocked errors even after the path was cached
    const errText = String(
      resp?.data?.error || resp?.data?.message || resp?.error || ''
    ).toLowerCase();
    if (errText.includes('cannot be accessed remotely') ||
        errText.includes('check remote control project settings')) {
      this._pythonObjectPath = null; // invalidate so next call re-probes
      throw new Error(
        'UE Remote Control blocked the Python call.\n' +
        'Enable "Allow Default Object Remote Access" in\n' +
        'Edit → Project Settings → Remote Control API Plugin,\n' +
        'then run WebControl.RestartServer in the UE console.'
      );
    }

    return resp;
  }

  /**
   * Execute a Python script that writes its result to a temp file, then
   * read the file back via Tauri and parse the JSON.
   *
   * This is the only crash-safe mechanism for getting data out of UE RC:
   *   - print() stdout is NOT returned in the HTTP response
   *   - PythonOutputs / FPythonCommandEx crashes UE across UE5 versions
   *   - File I/O is reliable and version-independent
   *
   * Scripts use:  _result = json.dumps(data)
   * This method wraps the script to append:
   *   with open(OUT_PATH, 'w', encoding='utf-8') as _f: _f.write(_result)
   *
   * @param {string} script    - Python script that sets `_result = json.dumps(...)`
   * @param {string} outPath   - Absolute Windows path for the temp output file
   */
  async executePythonJson(script, outPath) {
    if (!outPath) throw new Error('executePythonJson requires an outPath');

    // Wrap the script to write _result to disk
    const escapedPath = outPath.replace(/\\/g, '\\\\');
    const wrapped = [
      script,
      `try:`,
      `    with open('${escapedPath}', 'w', encoding='utf-8') as _f:`,
      `        _f.write(_result if isinstance(_result, str) else str(_result))`,
      `except Exception as _e:`,
      `    with open('${escapedPath}', 'w', encoding='utf-8') as _f:`,
      `        import json as _json`,
      `        _f.write(_json.dumps({'__write_error': str(_e)}))`,
    ].join('\n');

    await this.executePython(wrapped);

    // Read the file back.
    // window.appAPI.tauriInvoke calls Rust commands registered in main.rs.
    // 'read_text_file' is registered there.
    const api = window.appAPI;
    if (!api) throw new Error('appAPI not available');

    let text = '';
    if (api.tauriInvoke) {
      text = await api.tauriInvoke('marketplace_read_text_file', { path: outPath });
    } else if (api.readLocalFileBase64) {
      // Fallback: read as base64 and decode
      const b64 = await api.readLocalFileBase64(outPath);
      if (b64) text = atob(b64);
    } else {
      throw new Error('No file-read API available (need appAPI.tauriInvoke or readLocalFileBase64)');
    }

    if (!text || !text.trim()) return null;
    return JSON.parse(text.trim());
  }

  /** Derive the temp output file path from the UE content root */
  static tempFilePath(contentRoot) {
    // contentRoot = D:\sun-dev\Sundance\Content
    // → D:\sun-dev\Sundance\Saved\LedgerAnimViewer.json
    const projectRoot = contentRoot.replace(/[\\/]Content[\\/]?$/, '');
    return projectRoot + '\\Saved\\LedgerAnimViewer.json';
  }

  /** Reset the cached Python path (call if the plugin was just enabled) */
  resetPythonPath() {
    this._pythonObjectPath = null;
  }

  // -------------------------------------------------------------------------
  // High-level animation commands
  // -------------------------------------------------------------------------

  _defaultOutPath() {
    // Fall back to a known-writable Windows temp path if no contentRoot is set
    return this._outPath || 'C:\\Temp\\LedgerAnimViewer.json';
  }

  /** Set the temp file path derived from the UE project root */
  setContentRoot(contentRoot) {
    this._outPath = UERemoteBridge.tempFilePath(contentRoot);
  }

  async listAnimationsFromUE() {
    return this.executePythonJson(PY.listAnimSequences(), this._defaultOutPath());
  }

  /**
   * Get real parentage data for all animations in a single ARK asset.
   * Returns array of { name, path, isParented, parentName }
   */
  async getArkAnimations(arkAssetPath) {
    return this.executePythonJson(PY.getArkAnimations(arkAssetPath), this._defaultOutPath());
  }

  /**
   * Bulk-fetch parentage data for all ARK assets under a content path.
   * Returns { arkName: [ { name, path, isParented, parentName } ] }
   */
  async getAllArkAnimations(contentPath) {
    const ueContentPath = (contentPath || '')
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:\//, '/Game/');
    return this.executePythonJson(PY.getAllArkAnimations(ueContentPath), this._defaultOutPath());
  }

  /**
   * Get all ARK_Station_ data assets filtered by the given category asset path.
   * For each ARK, returns its connection slots (Entry, Exit, Idle 1–N).
   */
  async getArksByCategory(categoryPath, arkFilesPath) {
    return this.executePythonJson(PY.getArksByCategory(categoryPath, arkFilesPath), this._defaultOutPath());
  }

  async getAnimMetadata(assetPath) {
    return this.executePythonJson(PY.getAnimMeta(assetPath), this._defaultOutPath());
  }

  async listSkeletons() {
    return this.executePythonJson(PY.listSkeletons(), this._defaultOutPath());
  }

  /**
   * List static and skeletal mesh prop assets from UE content paths.
   * @param {string[]} searchPaths  e.g. ['/Game/Gameplay/Stations']
   */
  async listStationProps(searchPaths) {
    return this.executePythonJson(PY.listStationProps(searchPaths), this._defaultOutPath());
  }

  async playAnimationInUE(animAssetPath, skeletonPath) {
    const label = 'LedgerPreview';
    // Destroy any existing preview actor first
    try { await this.executePython(PY.destroyPreviewActor(label)); } catch {}
    return this.executePython(PY.spawnAndPlay(skeletonPath, animAssetPath, label));
  }

  async stopAnimationInUE() {
    return this.executePython(PY.destroyPreviewActor('LedgerPreview'));
  }

  /** Start an MP4 export job via Movie Render Queue */
  async exportToMp4(opts) {
    const result = await this.executePythonJson(PY.exportToMp4(opts), this._defaultOutPath());
    return result;
  }

  /** Clean up temp MRQ assets after export */
  async cleanupExport(label) {
    return this.executePython(PY.cleanupTempSequence(label));
  }
}

// ---------------------------------------------------------------------------
// Python script templates object (exported for testing)
// ---------------------------------------------------------------------------

export { UERemoteBridge, PY };
