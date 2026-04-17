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
   * Export a list of UE assets (SkeletalMesh, AnimSequence, StaticMesh) to GLB files.
   * Requires the GLTF Exporter plugin to be enabled in the UE project.
   * @param {string[]} assetPaths  UE package paths
   * @param {string}   outDir      Local directory to write .glb files into
   */
  exportGlb: (assetPaths, outDir, skinnedFirst) => {
    // Build the output dir path as a raw Python string so backslashes are literal
    const safeOutDir = (outDir || 'C:\\Temp\\LedgerGlbCache').replace(/\\/g, '\\\\');
    return `
import unreal, json, os
ASSET_PATHS = ${JSON.stringify(assetPaths || [])}
OUT_DIR = '${safeOutDir}'
PREFER_SKINNED = ${skinnedFirst ? 'True' : 'False'}
os.makedirs(OUT_DIR, exist_ok=True)
results = []

def _make_opts():
    """
    Build GLTFExportOptions tuned for MetaHuman / Sundance characters.

    Disabling skin-weight export (export_vertex_skin_weights = False) bakes
    the mesh to its bind / reference pose.  The GLB loads as a static mesh
    in Three.js — no -1 / 65535 bone index issues.

    Material baking (USE_MESH_DATA = 2) renders all UE materials to textures
    and embeds them in the GLB, giving the model proper skin, clothing, and
    eye textures instead of a white clay appearance.
    """
    try:
        from unreal import GLTFExportOptions, GLTFMaterialBakeMode
        opts = GLTFExportOptions()
        try: opts.export_vertex_skin_weights = False
        except: pass
        try: opts.bake_mesh_ref_pose = True
        except: pass
        try: opts.default_level_of_detail = 0
        except: pass
        try: opts.export_vertex_colors = False
        except: pass
        try: opts.export_cameras = False
        except: pass
        try: opts.export_lights = False
        except: pass
        try: opts.export_level_sequences = False
        except: pass
        # Bake all materials to textures embedded in the GLB
        try: opts.bake_material_inputs = GLTFMaterialBakeMode.USE_MESH_DATA
        except:
            try: opts.bake_material_inputs = 2  # USE_MESH_DATA enum value
            except: pass
        try: opts.default_material_bake_size = 10  # GLTFMaterialBakeSize enum — 10 = 1024x1024
        except: pass
        try: opts.adjust_normalmaps = True
        except: pass
        try: opts.export_texture_transforms = True
        except: pass
        return opts
    except Exception:
        return None

def _make_safe_opts():
    """
    Skinned export: keeps vertex skin weights (for animation) but still
    bakes materials to textures for visual fidelity.
    """
    try:
        from unreal import GLTFExportOptions, GLTFMaterialBakeMode
        opts = GLTFExportOptions()
        try: opts.export_vertex_skin_weights = True
        except: pass
        try: opts.export_cameras = False
        except: pass
        try: opts.export_lights = False
        except: pass
        try: opts.export_level_sequences = False
        except: pass
        try: opts.default_level_of_detail = 0
        except: pass
        try: opts.export_vertex_colors = False
        except: pass
        try: opts.bake_material_inputs = GLTFMaterialBakeMode.USE_MESH_DATA
        except:
            try: opts.bake_material_inputs = 2
            except: pass
        try: opts.default_material_bake_size = 10  # 1024x1024
        except: pass
        try: opts.adjust_normalmaps = True
        except: pass
        try: opts.export_texture_transforms = True
        except: pass
        return opts
    except Exception:
        return None

def _export_one(obj, out_path):
    """
    Try all known UE GLTF export APIs.
    When PREFER_SKINNED is True, tries skinned (safe opts) first so the output
    GLB retains the skeleton hierarchy — needed for AnimationMixer playback.
    When False (default), tries baked first to avoid MetaHuman spike artefacts.
    Returns (ok: bool, error: str|None).
    """
    errors = []

    def _try_gltf(opts_obj):
        try:
            from unreal import GLTFExporter
            if hasattr(GLTFExporter, 'export_to_gltf'):
                ok = GLTFExporter.export_to_gltf(obj, out_path, opts_obj, []) \
                     if opts_obj else GLTFExporter.export_to_gltf(obj, out_path)
                if ok: return True
                errors.append('export_to_gltf returned False (opts=' + str(type(opts_obj).__name__) + ')')
        except AttributeError:
            errors.append('export_to_gltf method not found')
        except Exception as ex:
            errors.append('export_to_gltf: ' + str(ex)[:120])
        return False

    if PREFER_SKINNED:
        # Skinned first — preserves skeleton + bone weights for animation.
        # Clothing meshes export cleanly; only MetaHuman head/body has -1 indices.
        if _try_gltf(_make_safe_opts()): return True, None
        if _try_gltf(_make_opts()): return True, None
    else:
        # Baked first — strips skin weights, produces static T-pose geometry.
        # Safe for MetaHuman body meshes that have corrupt bone data.
        if _try_gltf(_make_opts()): return True, None
        if _try_gltf(_make_safe_opts()): return True, None

    # Attempt 3: no opts
    if _try_gltf(None): return True, None

    # Attempt 4: AssetExportTask (older UE API)
    try:
        from unreal import GLTFExporter, AssetExportTask
        task = AssetExportTask()
        task.object    = obj
        task.filename  = out_path
        task.exporter  = GLTFExporter()
        task.automated = True
        task.prompt    = False
        if unreal.Exporter.run_asset_export_task(task):
            return True, None
        errors.append('AssetExportTask returned False')
    except Exception as ex:
        errors.append('AssetExportTask: ' + str(ex)[:120])

    return False, ' | '.join(errors)

for asset_path in ASSET_PATHS:
    entry = {'path': asset_path, 'out': None, 'ok': False, 'error': None}
    try:
        obj = unreal.load_asset(asset_path)
        if obj is None:
            entry['error'] = 'Asset not found: ' + asset_path
            results.append(entry)
            continue
        fname = asset_path.split('/')[-1].split('.')[0] + '.glb'
        out_path = os.path.join(OUT_DIR, fname)
        ok, err = _export_one(obj, out_path)
        entry['out'] = out_path
        entry['ok'] = ok
        if err:
            entry['error'] = err
        elif not ok:
            entry['error'] = 'Export returned False -- check UE output log'
    except Exception as e:
        entry['error'] = str(e)
    results.append(entry)

_result = json.dumps({'exports': results})
`;
  },

  /**
   * Resolve a UE asset path to its SkeletalMesh(es).
   *
   * Resolution strategy (four cases, each isolated in its own try-except):
   *
   * Case 1  Direct SK_ path → record immediately.
   * Case 2  AvaCharacterDataAsset property chain (from AvaCharacterDataAsset.h):
   *           AC.smi_collections (TMap)
   *             → USMICollectionReferencedProvider.smart_mesh_instance_collection_data_asset
   *               → SMIC.smi_collection_provider
   *                 → USMICollectionEmbeddedProvider.smart_mesh_instance_collection
   *                   → FSmartMeshInstanceCollection.smart_mesh_instances (TMap)
   *                     → USMIEmbeddedProvider.smart_mesh_instance
   *                       → FSmartMeshInstance.smart_mesh_provider
   *                         → USmartMeshProvider.smart_mesh
   *                           → FSmartMesh.mesh_provider
   *                             → USkeletalMeshProvider.skeletal_mesh  ← target
   * Case 3  Asset registry dependency walk (AC → SMIC → SK, max 2 hops).
   * Case 4  Name-match scan of surrounding folders (guaranteed fallback).
   */
  resolveCharacterAsset: (uePath) => `
import unreal, json

ASSET_PATH = '${uePath.replace(/'/g, "\\'")}'
meshes  = []   # list of {path, name, class, label, layer}
warning = None

# ─────────────────────────────────────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────────────────────────────────────
ar = unreal.AssetRegistryHelpers.get_asset_registry()

def clean_path(p):
    return p.split('.')[0] if '.' in p else p

def is_lod_or_phys(name):
    n = name.lower()
    return (any(pat in n for pat in
        ['_lod1','_lod2','_lod3','_lod4','_lod5',
         '_phys','_physics','_phy_','_ragdoll','_cloth_sim',
         '_phat','_collis','_proxy','_simple_']) or
        n.endswith('_lod'))

def record_path(p, name, label, layer):
    p = clean_path(p)
    if not p or any(m['path'] == p for m in meshes): return
    if is_lod_or_phys(name): return
    meshes.append({'path': p, 'name': name or p.split('/')[-1],
                   'class': 'SkeletalMesh', 'label': label, 'layer': layer})

def layer_from_name(name):
    n = name.lower()
    if 'head' in n or 'face' in n: return 'head'
    if 'hair' in n or 'brow' in n or 'lash' in n or 'beard' in n: return 'hair'
    if 'arms' in n or 'hand' in n or 'glove' in n: return 'arms'
    if ('upper' in n or 'vest' in n or 'shirt' in n or 'bodice' in n
            or 'blouse' in n or 'jersey' in n or 'tunic' in n): return 'upper'
    if ('lower' in n or 'pant' in n or 'knicker' in n
            or 'trouser' in n or 'skirt' in n): return 'lower'
    if 'goggle' in n or 'facewear' in n or 'glasses' in n or 'spectacles' in n: return 'accessory'
    if 'boot' in n or 'shoe' in n: return 'shoes'
    if 'sock' in n: return 'socks'
    if 'scarf' in n or 'neck' in n or 'collar' in n: return 'neck'
    if 'hat' in n or 'helm' in n or ('cap' in n and 'cape' not in n): return 'hat'
    if 'back' in n or 'cape' in n or 'robe' in n or 'cloak' in n: return 'back'
    if any(w in n for w in ['cloth', 'uniform', 'outfit', 'jacket', 'dress']): return 'clothing'
    return 'body'

def try_prop(obj, name):
    try: return obj.get_editor_property(name)
    except: return None

def soft_path_str(v):
    """
    Convert a TSoftObjectPtr / FSoftObjectPath to a plain /Game/... package path.

    UE Python may return the path in several formats:
      • '/Game/Path/Foo.Foo'                        (clean)
      • "<Object '/Game/Path/Foo.Foo'>"             (str(SoftObjectPtr))
      • "SoftObjectPath '/Game/Path/Foo.Foo'"       (struct repr)
    We extract the /Game/ portion via regex to handle all variants, then
    strip the .ClassName suffix so the result is a bare package path.
    """
    import re as _re_sp
    if v is None: return None
    for _getter in (
        lambda: str(v.asset_path),
        lambda: str(v.get_asset_path_string()),
        lambda: str(v),
    ):
        try:
            _s = _getter()
            if not _s or _s in ('None', 'none', '', 'null'): continue
            _m = _re_sp.search(r'/Game/[A-Za-z0-9_/.-]+', _s)
            if _m:
                return _m.group(0).split('.')[0]
        except: pass
    return None

def get_deps(pkg):
    results = set()
    for soft in [False, True]:
        try:
            opts = unreal.AssetRegistryDependencyOptions(
                include_soft_package_references=soft,
                include_hard_package_references=not soft,
                include_searchable_names=False,
                include_soft_management_references=False,
                include_hard_management_references=False)
            for dep in ar.get_dependencies(pkg, opts):
                results.add(str(dep))
        except: pass
    return results

def assets_in_pkg(pkg):
    try: return list(ar.get_assets_by_package_name(pkg))
    except: return []

def walk_deps_for_sk(root_pkg, label_prefix, layer, max_hops=2):
    visited = set()
    queue   = [(root_pkg, 0)]
    while queue:
        pkg, hop = queue.pop(0)
        if pkg in visited or hop > max_hops: continue
        visited.add(pkg)
        for ad in assets_in_pkg(pkg):
            cls  = str(ad.asset_class_path.asset_name)
            name = str(ad.asset_name)
            if 'SkeletalMesh' in cls and 'Component' not in cls:
                record_path(str(ad.package_name), name,
                            label_prefix + ':' + name, layer)
        if hop < max_hops:
            for dep in get_deps(pkg):
                queue.append((dep, hop + 1))

# ─────────────────────────────────────────────────────────────────────────────
# Case 2 helpers: walk the AvaCharacterDataAsset property chain
# Property names are the exact Python snake_case equivalents of the C++ names
# declared in AvaCharacterDataAsset.h / SmartMeshInstanceCollectionDataAsset.h
# ─────────────────────────────────────────────────────────────────────────────
def walk_mesh_provider(mp, layer, label):
    """USkeletalMeshProvider.skeletal_mesh → record."""
    if mp is None: return
    sk = try_prop(mp, 'skeletal_mesh')
    if sk:
        p = soft_path_str(sk)
        if p:
            record_path(p.split('.')[0],
                        p.split('/')[-1].split('.')[0], label, layer)

def walk_smart_mesh(sm, layer, label):
    """FSmartMesh.mesh_provider → USkeletalMeshProvider."""
    if sm is None: return
    mp = try_prop(sm, 'mesh_provider')
    walk_mesh_provider(mp, layer, label)

def walk_smart_mesh_provider(smp, layer, label):
    """USmartMeshProvider.smart_mesh → FSmartMesh."""
    if smp is None: return
    sm = try_prop(smp, 'smart_mesh')
    walk_smart_mesh(sm, layer, label)

def walk_smart_mesh_instance(smi_struct, layer, label):
    """FSmartMeshInstance.smart_mesh_provider → USmartMeshProvider."""
    if smi_struct is None: return
    smp = try_prop(smi_struct, 'smart_mesh_provider')
    walk_smart_mesh_provider(smp, layer, label)

def walk_smi_provider(smi_prov, layer, label):
    """
    USMIProvider subclass — two concrete variants:
    • USMIEmbeddedProvider  → smart_mesh_instance (FSmartMeshInstance struct)
    • USMIReferencedProvider → smart_mesh_instance_data_asset (walks that DA)
    """
    if smi_prov is None: return
    # Embedded path
    smi_struct = try_prop(smi_prov, 'smart_mesh_instance')
    if smi_struct is not None:
        walk_smart_mesh_instance(smi_struct, layer, label + ':emb')
    # Referenced path
    smi_da = try_prop(smi_prov, 'smart_mesh_instance_data_asset')
    if smi_da is not None:
        walk_smi_provider_inner(smi_da, layer, label + ':ref')

def walk_smi_provider_inner(da, layer, label):
    """USmartMeshInstanceDataAsset — walk its embedded/referenced provider."""
    if da is None: return
    prov = try_prop(da, 'smart_mesh_provider')
    walk_smart_mesh_provider(prov, layer, label)

def walk_smi_collection(coll_struct, layer, label):
    """
    FSmartMeshInstanceCollection.smart_mesh_instances
      TMap<FMeshComponentName, USMIProvider*>
    Iterate the TMap; each value is a USMIProvider.
    """
    if coll_struct is None: return
    instances = try_prop(coll_struct, 'smart_mesh_instances')
    if instances is None: return
    try:
        for comp_key in instances:
            smi_prov = instances[comp_key]
            k_layer  = layer_from_name(str(comp_key).lower())
            walk_smi_provider(smi_prov, k_layer,
                              label + ':' + str(comp_key)[:20])
    except Exception as ex:
        pass  # TMap iteration failed; dep walker (Case 3) will cover it

def walk_smi_collection_provider(provider, layer, label):
    """
    USMICollectionProvider subclass — two concrete variants:
    • USMICollectionReferencedProvider
        → smart_mesh_instance_collection_data_asset (SMIC DA)
          → smi_collection_provider (recurse)
    • USMICollectionEmbeddedProvider
        → smart_mesh_instance_collection (FSmartMeshInstanceCollection)
    """
    if provider is None: return
    # Referenced path: provider → SMIC data asset → inner provider
    smic_da = try_prop(provider, 'smart_mesh_instance_collection_data_asset')
    if smic_da is not None:
        inner = try_prop(smic_da, 'smi_collection_provider')
        walk_smi_collection_provider(inner, layer, label + ':smic')
    # Embedded path: provider → FSmartMeshInstanceCollection struct
    coll_struct = try_prop(provider, 'smart_mesh_instance_collection')
    walk_smi_collection(coll_struct, layer, label + ':emb')

# ─────────────────────────────────────────────────────────────────────────────
# Main resolution pipeline
# ─────────────────────────────────────────────────────────────────────────────
debug_steps = []
base_name   = ASSET_PATH.split('/')[-1]

# ── Case 1: direct SkeletalMesh path ─────────────────────────────────────────
if base_name.upper().startswith('SK_'):
    try:
        record_path(ASSET_PATH, base_name, 'direct', 'body')
        debug_steps.append('Case1:direct-sk')
    except Exception as e1:
        debug_steps.append('Case1-err:' + str(e1)[:60])

# ── Case 2: Binary-scan AC→SMIC→SMART_/SMI_, then Python provider walk ────────
# Why binary scan instead of TMap iteration:
#   AC_PoppySweeting.SMICollections is a TMap<FSmartMeshInstanceCollectionType,
#   USMICollectionProvider*> with a struct key.  UE Python cannot iterate TMaps
#   with non-trivial struct keys, so we binary-scan the .uasset file to read
#   /Game/ paths directly from the serialized string table — completely reliable.
#
# Why Python provider walk instead of dep-walking SMART_ assets:
#   SMART_F_MED_NRW_Young_Arms contains 12 sleeve/glove variants via
#   USmartMeshRulesProvider.  Dep-walking finds ALL 12 → "7 arms".
#   Walking .DefaultSmartMeshProvider gives the ONE canonical default arm.
#
# Chain for SMART_ (USmartMeshDataAsset):
#   smart_mesh_provider (USmartMeshRulesProvider)
#     → default_smart_mesh_provider (USmartMeshEmbeddedProvider)
#       → smart_mesh (FSmartMesh struct)
#         → mesh_provider (USkeletalMeshProvider)
#           → skeletal_mesh  ← target
#
# Chain for SMI_ (USmartMeshInstanceDataAsset):
#   smi_provider (USMIEmbeddedProvider)
#     → smart_mesh_instance (FSmartMeshInstance struct)
#       → smart_mesh_provider  →  same chain as above
if not meshes:
    try:
        import re as _re, os as _os

        _content = str(unreal.Paths.project_content_dir()).rstrip('/\\\\').replace('/', _os.sep)

        def _ue_to_fs(uepath):
            return uepath.replace('/Game', _content).replace('/', _os.sep) + '.uasset'

        def _bin_scan(fspath):
            """Return set of /Game/ paths found in a uasset binary."""
            try:
                with open(fspath, 'rb') as _f: _d = _f.read()
                _txt = _d.decode('latin-1')
                _seen = set()
                for _m in _re.finditer(r'/Game/[A-Za-z0-9_/.-]+', _txt):
                    _p = _m.group(0).split('.')[0]
                    if _p.count('/') >= 3: _seen.add(_p)
                return _seen
            except: return set()

        def _walk_smp(smp, depth=0):
            """Walk USmartMeshProvider to default SK path.
            Returns the ONE canonical path, ignoring rule-based variants."""
            if smp is None or depth > 6: return None
            _cls = ''
            try: _cls = smp.get_class().get_name()
            except: pass

            if 'Rules' in _cls:
                # USmartMeshRulesProvider → DefaultSmartMeshProvider (the default)
                return _walk_smp(try_prop(smp, 'default_smart_mesh_provider'), depth+1)

            if 'Embedded' in _cls:
                # USmartMeshEmbeddedProvider → SmartMesh (FSmartMesh struct)
                _sm  = try_prop(smp, 'smart_mesh')
                _mp  = try_prop(_sm,  'mesh_provider')   if _sm else None
                _sk  = try_prop(_mp,  'skeletal_mesh')   if _mp else None
                return soft_path_str(_sk)

            if 'Referenced' in _cls:
                # USmartMeshReferencedProvider → SmartMeshDataAsset → recurse
                _da = try_prop(smp, 'smart_mesh_data_asset')
                if _da: return _walk_smp(try_prop(_da, 'smart_mesh_provider'), depth+1)

            return None

        def _resolve_to_sk(asset_path):
            """Load a SMART_/SMI_ asset and walk its provider chain to ONE SK path."""
            try:
                _obj = unreal.load_asset(asset_path)
                if _obj is None: return None
                _cls = _obj.get_class().get_name()

                # Direct SkeletalMesh
                if 'SkeletalMesh' in _cls and 'Component' not in _cls:
                    _p = str(_obj.get_path_name()).split('.')[0]
                    return _p if '/Game/' in _p else None

                # USmartMeshDataAsset (SMART_ prefix)
                if 'SmartMeshDataAsset' in _cls and 'Instance' not in _cls:
                    return _walk_smp(try_prop(_obj, 'smart_mesh_provider'))

                # USmartMeshInstanceDataAsset (SMI_ prefix)
                if 'SmartMeshInstanceDataAsset' in _cls:
                    _prov = try_prop(_obj, 'smi_provider')
                    if _prov is None: return None
                    _pc = ''
                    try: _pc = _prov.get_class().get_name()
                    except: pass
                    if 'Embedded' in _pc:
                        _smi_struct = try_prop(_prov, 'smart_mesh_instance')
                        if _smi_struct:
                            return _walk_smp(try_prop(_smi_struct, 'smart_mesh_provider'))
                    elif 'Referenced' in _pc or 'Ref' in _pc:
                        _da = try_prop(_prov, 'smart_mesh_instance_data_asset')
                        if _da: return _resolve_to_sk(str(_da.get_path_name()).split('.')[0])
            except: pass
            return None

        # Assets to skip: Quidditch/sport-specific variants not used in school uniform
        _SPORT_SKIP = ('quid', 'flightpant', 'flight_pant', 'shinguard',
                       'shinguardboot', 'quidrobe')

        # Assets to skip: hood-raised variants and cosmetic accessories.
        # We load the base robe/cloak but not the separate hood-up attachment mesh.
        # Goggle / glasses meshes are also excluded from the default uniform.
        _STYLE_SKIP = ('hoodup', 'hood_up', 'hood_hi', 'hood_raise', 'hood_open',
                       'hoodopen', 'hoodraised', '_hoodhi',
                       'goggle', 'goggles', 'glasses', 'mask_face')

        def _is_sport_variant(name):
            _n = name.lower()
            return any(_x in _n for _x in _SPORT_SKIP) or \
                   any(_x in _n for _x in _STYLE_SKIP)

        # Step 1: binary-scan AC to find SMIC collection paths
        _ac_refs  = _bin_scan(_ue_to_fs(ASSET_PATH))
        _smic_set = {_p for _p in _ac_refs
                     if _p.split('/')[-1].startswith('SMIC_')
                        or '/Collections/' in _p}
        debug_steps.append('Case2:smics=' + str(len(_smic_set)))

        for _smic_path in _smic_set:
            # Step 2: binary-scan each SMIC to find SMART_ and SMI_ refs
            _smic_refs = _bin_scan(_ue_to_fs(_smic_path))
            _smart_smi = {_p for _p in _smic_refs
                          if _p.split('/')[-1].startswith('SMART_')
                          or _p.split('/')[-1].startswith('SMI_')}

            for _ref in _smart_smi:
                _rname = _ref.split('/')[-1]
                if _is_sport_variant(_rname): continue   # skip Quidditch variants

                _layer = layer_from_name(_rname)

                # Step 3: Python provider walk → ONE default SK
                _sk = _resolve_to_sk(_ref)
                if _sk:
                    record_path(_sk.split('.')[0],
                                _sk.split('/')[-1].split('.')[0],
                                'smic:' + _rname[:24], _layer)
                else:
                    # Fallback: 1-hop dep walk from this SMART_/SMI_
                    # (still finds multiple variants for rules-based assets,
                    #  but at least gets something if Python walk failed)
                    walk_deps_for_sk(_ref.split('.')[0],
                                     'smi-dep:' + _rname[:20], _layer, max_hops=1)

        debug_steps.append('Case2:meshes_after=' + str(len(meshes)))
    except Exception as _e2:
        debug_steps.append('Case2-err:' + str(_e2)[:120])

# ── Case 3: asset registry dependency walk (AC → SMIC → SK, max 2 hops) ──────
if not meshes:
    try:
        root_pkg   = clean_path(ASSET_PATH)
        smic_pkgs  = []
        direct_sks = []
        ac_deps    = list(get_deps(root_pkg))
        debug_steps.append('Case3:ac_deps=' + str(len(ac_deps)))
        for dep_pkg in ac_deps:
            for ad in assets_in_pkg(dep_pkg):
                cls  = str(ad.asset_class_path.asset_name)
                name = str(ad.asset_name)
                if 'SkeletalMesh' in cls and 'Component' not in cls:
                    direct_sks.append((dep_pkg, name))
                elif ('SmartMesh' in cls or 'MeshInstance' in cls or
                      'MeshCollection' in cls or 'SMIC' in name.upper()):
                    smic_pkgs.append((dep_pkg, name, layer_from_name(name)))
        debug_steps.append('Case3:smics=' + str(len(smic_pkgs))
                           + ',sk=' + str(len(direct_sks)))
        for (smic_pkg, smic_name, layer) in smic_pkgs:
            # max_hops=3: clothing SKs are 3 hops from SMIC (SMIC→SMI→SMART→SK)
            walk_deps_for_sk(smic_pkg, 'SMIC:' + smic_name, layer, max_hops=3)
        for (sk_pkg, sk_name) in direct_sks:
            record_path(sk_pkg, sk_name, 'direct', layer_from_name(sk_name))
        debug_steps.append('Case3:meshes_after=' + str(len(meshes)))
    except Exception as e3:
        debug_steps.append('Case3-err:' + str(e3)[:80])

# ── Case 4: name-match folder scan (guaranteed fallback) ─────────────────────
if not meshes:
    try:
        name_hint  = base_name
        for pfx in ['AC_','DA_','BP_','SMIC_']:
            if name_hint.upper().startswith(pfx):
                name_hint = name_hint[len(pfx):]
                break
        hint_words = [w for w in name_hint.lower().replace('_',' ').split()
                      if len(w) > 3]
        folder     = '/'.join(ASSET_PATH.split('/')[:-1])
        scan_roots = [folder]
        for _ in range(4):
            folder = '/'.join(folder.split('/')[:-1])
            if folder: scan_roots.append(folder)
        debug_steps.append('Case4:hint=' + str(hint_words))
        for scan_path in scan_roots:
            try:
                for a in ar.get_assets_by_path(scan_path, True):
                    if 'SkeletalMesh' not in str(a.asset_class_path.asset_name):
                        continue
                    aname = str(a.asset_name)
                    if not hint_words or any(w in aname.lower() for w in hint_words):
                        record_path(str(a.package_name), aname,
                                    'sibling', layer_from_name(aname))
                if meshes: break
            except: pass
        debug_steps.append('Case4:meshes_after=' + str(len(meshes)))
    except Exception as e4:
        debug_steps.append('Case4-err:' + str(e4)[:80])

if not meshes:
    warning = ('No SkeletalMesh found for ' + ASSET_PATH +
               ' | steps: ' + ' -> '.join(debug_steps))

_result = json.dumps({'meshes': meshes, 'warning': warning, 'debug': debug_steps})
`.trim(),

  /**
   * Export a list of UE SkeletalMesh assets to FBX files using UE's built-in
   * FBX exporter (no plugin required).  FBX uses cluster-based skinning so
   * MetaHuman -1 bone-index sentinels are not present — no Three.js bone-repair
   * passes are needed.
   * @param {string[]} assetPaths  UE package paths
   * @param {string}   outDir      Local directory to write .fbx files into
   */
  exportFbx: (assetPaths, outDir) => {
    const safeOutDir = (outDir || 'C:\\Temp\\LedgerFbxCache').replace(/\\/g, '\\\\');
    return `
import unreal, json, os
ASSET_PATHS = ${JSON.stringify(assetPaths || [])}
OUT_DIR = '${safeOutDir}'
os.makedirs(OUT_DIR, exist_ok=True)
results = []

for raw_path in ASSET_PATHS:
    path = raw_path.split('.')[0]  # strip .ClassName suffix
    base = path.split('/')[-1]
    out_path = os.path.join(OUT_DIR, base + '.fbx')
    ok = False
    error = None
    try:
        obj = unreal.load_asset(path)
        if obj is None:
            raise RuntimeError('Asset not found: ' + path)
        task = unreal.AssetExportTask()
        task.object = obj
        task.filename = out_path
        task.automated = True
        task.prompt = False
        task.replace_identical = True
        try:
            opts = unreal.FbxExportOption()
            try: opts.collision = False
            except: pass
            try: opts.level_of_detail = False
            except: pass
            try: opts.map_skeletal_motion_to_root = False
            except: pass
            task.options = opts
        except Exception as e:
            pass  # proceed without options if FbxExportOption unavailable
        ok = bool(unreal.Exporter.run_asset_export_task(task))
        if not ok:
            error = 'run_asset_export_task returned False'
    except Exception as e:
        error = str(e)
    results.append({'path': path, 'out': out_path, 'ok': ok, 'error': error})

_result = json.dumps({'exports': results})
`;
  },

  /**
   * Export a Blueprint Class actor as GLB by spawning it temporarily in the level,
   * selecting it, running the GLTF Exporter in selected-actors mode, then removing the actor.
   */
  exportBlueprintGlb: (blueprintPath, outDir) => {
    const safePath = (blueprintPath || '').replace(/'/g, "\\'").split('.')[0]; // strip .ClassName suffix
    const safeOut  = (outDir || 'C:\\\\Temp\\\\LedgerGlbCache').replace(/\\/g, '\\\\');
    const baseName = blueprintPath.split('/').pop().split('.')[0];
    return `
import unreal, json, os

BLUEPRINT_PATH = '${safePath}'
OUT_DIR        = '${safeOut}'
BASE_NAME      = '${baseName}'

os.makedirs(OUT_DIR, exist_ok=True)
out_path = os.path.join(OUT_DIR, BASE_NAME + '.glb').replace('\\\\', '/')

result = {'exports': [{'path': BLUEPRINT_PATH, 'out': out_path, 'ok': False, 'error': None}]}

try:
    # Load the Blueprint class
    bp_class = unreal.load_asset(BLUEPRINT_PATH)
    if bp_class is None:
        raise Exception('Blueprint not found: ' + BLUEPRINT_PATH)

    # Spawn actor at origin in the current editor world
    world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    actor = unreal.EditorLevelLibrary.spawn_actor_from_class(
        bp_class, unreal.Vector(0.0, 0.0, 0.0), unreal.Rotator(0.0, 0.0, 0.0))
    if actor is None:
        raise Exception('Failed to spawn actor from ' + BLUEPRINT_PATH)

    try:
        # Select only this actor
        unreal.EditorLevelLibrary.set_selected_level_actors([actor])

        # Export using GLTF Exporter
        from unreal import GLTFExporter, GLTFExportOptions
        opts = GLTFExportOptions()
        try: opts.export_mesh_LODs       = False
        except: pass
        try: opts.export_vertex_colors   = False
        except: pass
        try: opts.export_uniform_scale   = True
        except: pass

        ok = GLTFExporter.export_to_gltf(actor, out_path, opts, [])
        result['exports'][0]['ok'] = bool(ok)
        if not ok:
            result['exports'][0]['error'] = 'export_to_gltf returned False'
    finally:
        # Always clean up the spawned actor
        try:
            unreal.EditorLevelLibrary.destroy_actor(actor)
        except:
            pass

except Exception as e:
    result['exports'][0]['error'] = str(e)

_result = json.dumps(result)
`.trim();
  },

  /**
   * List StaticMesh, SkeletalMesh, AND Blueprint Class assets under the given paths.
   * Blueprint entries are marked with isBlueprint:true and carry a blueprintPath so
   * the viewer knows to use the spawn-and-export path instead of direct asset export.
   * @param {string[]} searchPaths  UE content paths, e.g. ['/Game/Gameplay/Stations']
   */
  listStationProps: (searchPaths) => `
import unreal, json

PATHS = ${JSON.stringify(searchPaths || ['/Game/Gameplay/Stations', '/Game/Art/Props/Stations'])}
MESH_CLASSES = {'StaticMesh', 'SkeletalMesh'}
BP_CLASSES   = {'Blueprint', 'BlueprintGeneratedClass'}

ar = unreal.AssetRegistryHelpers.get_asset_registry()
result = []
seen   = set()

for sp in PATHS:
    try:
        assets = ar.get_assets_by_path(sp, True)
        for a in assets:
            cls  = str(a.asset_class_path.asset_name)
            pkg  = str(a.package_name)
            name = str(a.asset_name)
            key  = pkg + '.' + name
            if key in seen:
                continue
            seen.add(key)

            if cls in MESH_CLASSES:
                result.append({'name': name, 'path': key, 'type': cls,
                                'isBlueprint': False, 'blueprintPath': None})

            elif cls in BP_CLASSES:
                # Try to find the first StaticMesh used by this Blueprint
                sm_path = None
                try:
                    deps = ar.get_dependencies(pkg,
                        unreal.AssetRegistryDependencyOptions(
                            include_soft_package_references=False,
                            include_hard_package_references=True,
                            include_searchable_names=False,
                            include_soft_management_references=False,
                            include_hard_management_references=False))
                    for dep in deps:
                        dep_s = str(dep)
                        dep_assets = ar.get_assets_by_package_name(dep_s)
                        for da in dep_assets:
                            if str(da.asset_class_path.asset_name) == 'StaticMesh':
                                sm_path = str(da.package_name) + '.' + str(da.asset_name)
                                break
                        if sm_path:
                            break
                except:
                    pass

                # Use the resolved StaticMesh path for export if found, else keep blueprint path
                result.append({
                    'name': name,
                    'path': sm_path or (pkg + '.' + name),
                    'type': 'Blueprint',
                    'isBlueprint': True,
                    'blueprintPath': pkg + '.' + name,
                    'hasMesh': sm_path is not None,
                })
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

  /**
   * Query all DA_Station_*_Behavior assets under searchPath and return their
   * tagged animation data: phase, actor count, gender, anim paths.
   * Filters out TEMPLATE, _TEMP, Preview, Test, Default_Behavior.
   */
  getBehaviorTaggedAnims: (searchPath) => `
import unreal, json, re

SEARCH_PATH = '${searchPath}'
JUNK = ('TEMPLATE', '_TEMP', 'Preview', 'Test', 'Default_Behavior')
ar = unreal.AssetRegistryHelpers.get_asset_registry()
all_da = ar.get_assets_by_path(SEARCH_PATH, recursive=True)
out = []
for ad in all_da:
    name = str(ad.asset_name)
    if not name.startswith('DA_Station_') or '_Behavior' not in name:
        continue
    if any(j in name for j in JUNK):
        continue
    try:
        da = unreal.load_asset(str(ad.package_name))
        if da is None:
            continue
    except:
        continue
    entry = {'name': name, 'path': str(ad.package_name), 'phases': []}
    # Try common phase array property names
    for prop_name in ('phases', 'Phases', 'animation_phases', 'AnimPhases', 'anim_phases'):
        try:
            phases = getattr(da, prop_name, None)
            if phases is not None and hasattr(phases, '__len__') and len(phases) > 0:
                for pi, ph in enumerate(phases):
                    phase_entry = {'index': pi}
                    for attr in ('actor_count', 'ActorCount', 'num_actors', 'gender', 'Gender'):
                        v = getattr(ph, attr, None)
                        if v is not None:
                            phase_entry[attr] = str(v)
                    # Gather anim refs
                    anim_paths = []
                    for anim_attr in ('animations', 'Animations', 'anim_sequences', 'AnimSequences', 'tagged_anims', 'TaggedAnims'):
                        arr = getattr(ph, anim_attr, None)
                        if arr is not None and hasattr(arr, '__len__'):
                            for a in arr:
                                p = None
                                if hasattr(a, 'get_path_name'):
                                    p = str(a.get_path_name())
                                elif hasattr(a, 'animation') and a.animation:
                                    p = str(a.animation.get_path_name())
                                elif hasattr(a, 'anim_sequence') and a.anim_sequence:
                                    p = str(a.anim_sequence.get_path_name())
                                if p:
                                    anim_paths.append(p)
                    phase_entry['anims'] = anim_paths
                    entry['phases'].append(phase_entry)
                break
        except:
            pass
    out.append(entry)
_result = json.dumps(out)
`.trim(),

  /**
   * List SM_Station_* socket layout meshes across the project and extract
   * Station_Connections (slotConfig), Station_Interaction_Set (sitType),
   * and Station_PropType from their asset tag values.
   */
  listSocketLayouts: (searchPath) => `
import unreal, json, re

ar = unreal.AssetRegistryHelpers.get_asset_registry()
SEARCH_PATHS = [
    '${searchPath}' if '${searchPath}' else '',
    '/Game/Gameplay/Stations',
    '/Game/Levels/Overland/Hogwarts/Shared/StaticMesh/Furniture',
    '/Game/Assets/Animation/_Layouts/Props',
]
SEARCH_PATHS = [p for p in SEARCH_PATHS if p]

seen = set()
out = []

for sp in SEARCH_PATHS:
    try:
        assets = ar.get_assets_by_path(sp, recursive=True)
    except:
        continue
    if not assets:
        continue
    for ad in assets:
        name = str(ad.asset_name)
        pkg = str(ad.package_name)
        if pkg in seen:
            continue
        seen.add(pkg)
        if 'TEMPLATE' in name or '_TEMP' in name:
            continue
        is_station_mesh = name.startswith('SM_Station_') or name.startswith('SM_station_')
        is_socket_layout = 'socket' in name.lower() or 'layout' in name.lower()
        if not is_station_mesh and not is_socket_layout:
            continue
        entry = {'name': name, 'path': pkg, 'sitType': '', 'slotConfig': '', 'propType': ''}
        try:
            obj = unreal.load_asset(pkg)
            if obj is None:
                continue
            for attr in ('Station_Connections', 'station_connections'):
                v = getattr(obj, attr, None)
                if v is not None:
                    s = str(v).strip()
                    m = re.search(r'(\d+)\s*[Pp]', s)
                    entry['slotConfig'] = m.group(1) + 'p' if m else s.lower()
                    break
            for attr in ('Station_Interaction_Set', 'station_interaction_set'):
                v = getattr(obj, attr, None)
                if v is not None:
                    s = str(v).strip().lower()
                    if '::' in s:
                        s = s.split('::')[-1]
                    entry['sitType'] = s
                    break
            for attr in ('Station_PropType', 'station_prop_type', 'Station_Prop_Type'):
                v = getattr(obj, attr, None)
                if v is not None:
                    entry['propType'] = str(v).strip().lower()
                    break
        except:
            pass
        if not entry['sitType'] and not entry['slotConfig']:
            toks = name.replace('SM_Station_', '').replace('SM_station_', '').split('_')
            for t in toks:
                tl = t.lower()
                if re.match(r'^\d+p$', tl) and not entry['slotConfig']:
                    entry['slotConfig'] = tl
                elif tl in ('stand','sit','sitnormal','sithigh','sitlow','sitmed','freestand') and not entry['sitType']:
                    entry['sitType'] = tl
                elif tl in ('fs','bench','chair','stairs','desk','couch','bed','stool','armchair','table','log','wall','rock','throne','barrel','swing','crate','windowbench') and not entry['propType']:
                    entry['propType'] = tl
        out.append(entry)

out.sort(key=lambda x: x['name'])
_result = json.dumps(out)
`.trim(),

  /**
   * Read socket transform data from a station layout asset.
   * Tries UE mesh socket API, then component scan, then generic struct scan.
   * Returns metadata (slotConfig, sitType, propType) even if no explicit sockets found
   * so the client can generate smart fallback positions.
   */
  readSocketLayout: (assetPath) => `
import unreal, json, math, re

asset = unreal.load_asset('${assetPath}')
aname = str(asset.get_name()) if asset else ''
aclass = type(asset).__name__ if asset else 'None'
out = {'name': aname, 'sockets': [], 'metadata': {}, 'assetType': aclass, 'debug': []}
out['debug'].append('Asset: ' + aname + ' (' + aclass + ')')
out['debug'].append('Path: ${assetPath}')

if asset:
    # ── Metadata extraction (always) ──
    for attr in ('Station_Connections', 'station_connections'):
        v = getattr(asset, attr, None)
        if v is not None:
            s = str(v).strip()
            out['metadata']['connections'] = s
            m = re.search(r'(\\d+)\\s*[Pp]', s)
            if m:
                out['metadata']['slotCount'] = int(m.group(1))
            out['debug'].append('Tag ' + attr + '=' + s)
            break
    for attr in ('Station_Interaction_Set', 'station_interaction_set'):
        v = getattr(asset, attr, None)
        if v is not None:
            s = str(v).strip()
            if '::' in s:
                s = s.split('::')[-1]
            out['metadata']['sitType'] = s.lower()
            out['debug'].append('Tag ' + attr + '=' + s)
            break
    for attr in ('Station_PropType', 'station_prop_type', 'Station_Prop_Type'):
        v = getattr(asset, attr, None)
        if v is not None:
            out['metadata']['propType'] = str(v).strip().lower()
            out['debug'].append('Tag ' + attr + '=' + str(v))
            break

    # Parse slot count from name — handles 2P, 2p, 2s, 2S patterns
    if 'slotCount' not in out['metadata']:
        m = re.search(r'[_\\.]?(\\d+)[PpSs][_\\.]', aname)
        if m:
            out['metadata']['slotCount'] = int(m.group(1))
            out['debug'].append('Parsed slotCount=' + m.group(1) + ' from name pattern')
    if 'sitType' not in out['metadata']:
        for st in ['SitNormal','SitHigh','SitLow','SitMed','SitSlide','SitStepOver','SitLedge','Stand','Sit','Lean','Kneel','Sleep','Prone']:
            if st.lower() in aname.lower():
                out['metadata']['sitType'] = st.lower()
                out['debug'].append('Parsed sitType=' + st.lower() + ' from name')
                break
    if 'propType' not in out['metadata']:
        for pt in ['FS','Bench','ArmChair','Couch','Chair','Bed','Stairs','WindowBench','Desk','Log','Stool','Table','Rock','Throne','Barrel','Wall','Swing','Crate','Bar','Townbar','Counter','Seat','Campfire','Tent','Cart','Shelf','Cauldron']:
            if '_' + pt + '_' in aname or aname.endswith('_' + pt) or '_' + pt.lower() + '_' in aname.lower():
                out['metadata']['propType'] = pt.lower()
                out['debug'].append('Parsed propType=' + pt.lower() + ' from name')
                break

    out['debug'].append('Metadata: ' + json.dumps(out['metadata']))

    # ── Method 1: UE StaticMesh socket API ──
    sm = None
    if aclass == 'StaticMesh':
        sm = asset
        out['debug'].append('Method1: asset IS StaticMesh')
    elif hasattr(asset, 'static_mesh'):
        sm = asset.static_mesh
        out['debug'].append('Method1: using asset.static_mesh (' + str(type(sm).__name__) + ')')
    elif hasattr(asset, 'get_static_mesh'):
        try:
            sm = asset.get_static_mesh()
            out['debug'].append('Method1: using asset.get_static_mesh() (' + str(type(sm).__name__) + ')')
        except Exception as e:
            out['debug'].append('Method1: get_static_mesh() failed: ' + str(e))
    else:
        out['debug'].append('Method1: no StaticMesh found on asset')

    if sm is not None:
        out['debug'].append('StaticMesh class: ' + type(sm).__name__)

        # Helper: read transform from a UStaticMeshSocket object
        def _read_socket_transform(sock_obj, sname):
            entry = {'slotId': 0, 'socketName': sname}
            for pos_attr in ('relative_location', 'RelativeLocation'):
                rl = getattr(sock_obj, pos_attr, None)
                if rl and hasattr(rl, 'x'):
                    entry['position'] = {'x': float(rl.x), 'y': float(rl.y), 'z': float(rl.z)}
                    out['debug'].append('    pos=(' + str(rl.x) + ',' + str(rl.y) + ',' + str(rl.z) + ')')
                    break
            for rot_attr in ('relative_rotation', 'RelativeRotation'):
                rr = getattr(sock_obj, rot_attr, None)
                if rr and hasattr(rr, 'pitch'):
                    entry['rotation'] = {'pitch': float(rr.pitch), 'yaw': float(rr.yaw), 'roll': float(rr.roll)}
                    out['debug'].append('    rot=(p=' + str(rr.pitch) + ',y=' + str(rr.yaw) + ',r=' + str(rr.roll) + ')')
                    break
            for sc_attr in ('relative_scale', 'RelativeScale3D'):
                rs = getattr(sock_obj, sc_attr, None)
                if rs and hasattr(rs, 'x'):
                    entry['scale'] = {'x': float(rs.x), 'y': float(rs.y), 'z': float(rs.z)}
                    break
            return entry

        socket_names_found = []

        # ── Approach A: get_all_socket_names() — call directly, no hasattr guard ──
        out['debug'].append('--- Approach A: get_all_socket_names() ---')
        try:
            names = sm.get_all_socket_names()
            names = list(names) if names else []
            out['debug'].append('  returned ' + str(len(names)) + ' names: ' + str([str(n) for n in names][:20]))
            socket_names_found = [str(n) for n in names]
        except Exception as e:
            out['debug'].append('  FAILED: ' + str(e))

        # ── Approach B: get_sockets_by_tag('') — returns all sockets ──
        if not socket_names_found:
            out['debug'].append('--- Approach B: get_sockets_by_tag(\\'\\') ---')
            try:
                tag_socks = sm.get_sockets_by_tag('')
                tag_socks = list(tag_socks) if tag_socks else []
                out['debug'].append('  returned ' + str(len(tag_socks)) + ' sockets')
                for ts in tag_socks:
                    sn = str(getattr(ts, 'socket_name', getattr(ts, 'SocketName', '')))
                    out['debug'].append('  tag socket: ' + sn + ' type=' + type(ts).__name__)
                    if sn and sn not in socket_names_found:
                        socket_names_found.append(sn)
            except Exception as e:
                out['debug'].append('  FAILED: ' + str(e))

        # ── Approach C: sm.sockets array ──
        if not socket_names_found:
            out['debug'].append('--- Approach C: sm.sockets array ---')
            try:
                sarr = sm.sockets
                sarr = list(sarr) if sarr else []
                out['debug'].append('  sm.sockets has ' + str(len(sarr)) + ' entries')
                for s in sarr:
                    sn = str(getattr(s, 'socket_name', getattr(s, 'SocketName', '')))
                    out['debug'].append('  array socket: ' + sn + ' type=' + type(s).__name__)
                    if sn and sn not in socket_names_found:
                        socket_names_found.append(sn)
            except Exception as e:
                out['debug'].append('  FAILED: ' + str(e))

        # ── Approach D: find_socket with generated names ──
        if not socket_names_found:
            out['debug'].append('--- Approach D: find_socket with common names ---')
            slot_count = out['metadata'].get('slotCount', 4)
            candidate_names = []
            for i in range(slot_count):
                candidate_names.extend([
                    'Socket_' + str(i),
                    'Station_Socket_' + str(i),
                    'Slot_' + str(i),
                    'Seat_' + str(i),
                    'socket_' + str(i),
                    'Socket' + str(i),
                    'Slot' + str(i),
                    'S' + str(i),
                ])
            candidate_names.extend(['Socket', 'Root', 'Seat', 'Station_Socket', 'AttachPoint', 'InteractionPoint'])
            for cn in candidate_names:
                try:
                    result = sm.find_socket(cn)
                    if result is not None:
                        out['debug'].append('  FOUND: find_socket("' + cn + '") = ' + type(result).__name__)
                        socket_names_found.append(cn)
                except:
                    pass
            if not socket_names_found:
                out['debug'].append('  No matches from ' + str(len(candidate_names)) + ' candidates')

        # ── Approach E: get_sockets_by_tag with common tags ──
        if not socket_names_found:
            out['debug'].append('--- Approach E: get_sockets_by_tag with tags ---')
            for tag in ['Station', 'Socket', 'Seat', 'Slot', 'Interaction', '']:
                try:
                    tagged = sm.get_sockets_by_tag(tag)
                    tagged = list(tagged) if tagged else []
                    if tagged:
                        out['debug'].append('  tag="' + tag + '" returned ' + str(len(tagged)) + ' sockets')
                        for ts in tagged:
                            sn = str(getattr(ts, 'socket_name', getattr(ts, 'SocketName', str(ts))))
                            if sn not in socket_names_found:
                                socket_names_found.append(sn)
                except Exception as e:
                    out['debug'].append('  tag="' + tag + '" error: ' + str(e))

        out['debug'].append('=== Total socket names found: ' + str(len(socket_names_found)) + ' ' + str(socket_names_found[:20]))

        # ── Read transforms for each found socket ──
        if socket_names_found:
            idx = 0
            for sname in socket_names_found:
                out['debug'].append('Reading socket: ' + sname)
                # Try find_socket first (returns UStaticMeshSocket with full transform)
                try:
                    sock_obj = sm.find_socket(sname)
                    if sock_obj is not None:
                        out['debug'].append('  find_socket OK: ' + type(sock_obj).__name__)
                        entry = _read_socket_transform(sock_obj, sname)
                        entry['slotId'] = idx
                        out['sockets'].append(entry)
                        idx += 1
                        continue
                    else:
                        out['debug'].append('  find_socket returned None')
                except Exception as e:
                    out['debug'].append('  find_socket error: ' + str(e))

                # Try get_socket_by_name (might exist on StaticMesh or StaticMeshComponent)
                try:
                    sock_obj = sm.get_socket_by_name(sname)
                    if sock_obj is not None:
                        out['debug'].append('  get_socket_by_name OK: ' + type(sock_obj).__name__)
                        entry = _read_socket_transform(sock_obj, sname)
                        entry['slotId'] = idx
                        out['sockets'].append(entry)
                        idx += 1
                        continue
                except Exception as e:
                    out['debug'].append('  get_socket_by_name error: ' + str(e))

                # Last resort: name-only entry
                out['debug'].append('  Could not read transform for: ' + sname)
                out['sockets'].append({'slotId': idx, 'socketName': sname, 'position': {'x': 0, 'y': 0, 'z': 0}})
                idx += 1

        # ── Diagnostic dump if still no sockets ──
        if not out['sockets']:
            out['debug'].append('--- No sockets found, dumping all SM attributes ---')
            try:
                attrs = sorted([a for a in dir(sm) if not a.startswith('__')])
                out['debug'].append('Total attrs: ' + str(len(attrs)))
                socket_related = [a for a in attrs if any(k in a.lower() for k in ['socket','slot','seat','connect','station','transform','location','offset','point','position','attach','bone','joint','num','count'])]
                out['debug'].append('Socket-related: ' + ', '.join(socket_related))
                for ia in socket_related[:15]:
                    try:
                        v = getattr(sm, ia)
                        vstr = str(v)[:300]
                        out['debug'].append('  ' + ia + ' (' + type(v).__name__ + ') = ' + vstr)
                    except Exception as e:
                        out['debug'].append('  ' + ia + ' = ERROR: ' + str(e))
            except: pass

    # ── Method 2: SceneComponent scan (Blueprints) ──
    if not out['sockets'] and hasattr(asset, 'get_components_by_class'):
        try:
            comps = asset.get_components_by_class(unreal.SceneComponent) or []
            out['debug'].append('Method2: SceneComponents: ' + str(len(comps)))
            idx = 0
            for comp in comps:
                cname = str(getattr(comp, 'get_name', lambda: '')())
                out['debug'].append('  Component: ' + cname)
                if any(k in cname.lower() for k in ['socket','slot','seat','station','attach','point','marker','position']):
                    entry = {'slotId': idx, 'socketName': cname}
                    try:
                        rt = comp.get_relative_transform()
                        loc = rt.translation
                        if hasattr(loc, 'x'):
                            entry['position'] = {'x': float(loc.x), 'y': float(loc.y), 'z': float(loc.z)}
                            out['debug'].append('    pos=(' + str(loc.x) + ',' + str(loc.y) + ',' + str(loc.z) + ')')
                        rot = rt.rotation.rotator()
                        entry['rotation'] = {'pitch': float(rot.pitch), 'yaw': float(rot.yaw), 'roll': float(rot.roll)}
                        out['debug'].append('    rot=(p=' + str(rot.pitch) + ',y=' + str(rot.yaw) + ',r=' + str(rot.roll) + ')')
                    except Exception as e:
                        out['debug'].append('    transform error: ' + str(e))
                    out['sockets'].append(entry)
                    idx += 1
        except Exception as e:
            out['debug'].append('Method2 error: ' + str(e))

    # ── Method 3: Generic attribute scan for any transform-like sub-objects ──
    if not out['sockets']:
        out['debug'].append('Method3: scanning all asset attributes for socket/transform data')
        try:
            for attr in dir(asset):
                if attr.startswith('__'): continue
                if any(k in attr.lower() for k in ['socket','slot','seat','point','marker','attach']):
                    try:
                        v = getattr(asset, attr)
                        out['debug'].append('  asset.' + attr + ' = ' + str(type(v).__name__) + ': ' + str(v)[:200])
                    except: pass
        except: pass

    out['debug'].append('Final: ' + str(len(out['sockets'])) + ' sockets found')
else:
    out['debug'].append('FAILED: unreal.load_asset returned None for: ${assetPath}')

_result = json.dumps(out)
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
      `    import os as _os, json as _json`,
      `    _os.makedirs(_os.path.dirname('${escapedPath}'), exist_ok=True)`,
      `    with open('${escapedPath}', 'w', encoding='utf-8') as _f:`,
      `        _f.write(_result if isinstance(_result, str) else _json.dumps(_result))`,
      `except Exception as _e:`,
      `    try:`,
      `        import os as _os`,
      `        _os.makedirs(_os.path.dirname('${escapedPath}'), exist_ok=True)`,
      `    except: pass`,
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

  /**
   * Export one or more UE assets (SkeletalMesh, AnimSequence, StaticMesh) to GLB files.
   * Requires the GLTF Exporter plugin to be enabled in the UE project.
   * @param {string[]} assetPaths  UE package paths e.g. ['/Game/Art/Char/SK_Poppy']
   * @param {string}   outDir      Local output directory e.g. 'C:\\Temp\\LedgerGlbCache'
   * @param {object}   [opts]      Options: { skinned: true } to prefer skinned export
   * @returns Promise<{ exports: Array<{path,out,ok,error}> }>
   */
  async exportGlb(assetPaths, outDir, opts) {
    var skinned = opts && opts.skinned;
    return this.executePythonJson(PY.exportGlb(assetPaths, outDir, !!skinned), this._defaultOutPath());
  }

  /**
   * Export one or more UE SkeletalMesh assets as FBX files using UE's built-in
   * FBX exporter (no plugin required, no MetaHuman bone-sentinel issues).
   * @param {string[]} assetPaths  UE content paths
   * @param {string}   outDir      Local output directory
   * @returns Promise<{ exports: Array<{path,out,ok,error}> }>
   */
  async exportFbx(assetPaths, outDir) {
    return this.executePythonJson(PY.exportFbx(assetPaths, outDir), this._defaultOutPath());
  }

  /**
   * Resolve any UE asset path (SkeletalMesh, AvaCharacterDataAsset, Blueprint, etc.)
   * to the set of SkeletalMesh content paths that represent the character's renderable body.
   *
   * For AvaCharacterDataAsset: inspects mesh_collections, actor_references, and sibling
   * SkeletalMesh assets in the same folder.
   * For SkeletalMesh: returns it directly.
   *
   * @param {string} uePath  UE content path e.g. '/Game/RiggedObjects/Characters/Human/AC/Student/AC_PoppySweeting'
   * @returns Promise<{ meshes: Array<{path,name,class}>, warning?: string }>
   */
  async resolveCharacterAsset(uePath) {
    return this.executePythonJson(PY.resolveCharacterAsset(uePath), this._defaultOutPath());
  }

  /**
   * Export a Blueprint Class prop as GLB by spawning it temporarily in the level,
   * exporting via GLTF Exporter (selected-actors mode), then destroying the actor.
   * This is the only reliable way to export BP_ prop actors that don't have a
   * directly accessible StaticMesh asset path.
   *
   * @param {string} blueprintPath  UE content path e.g. '/Game/Gameplay/Stations/Bench/BP_CI_Bench_A'
   * @param {string} outDir         Local output directory
   * @returns Promise<{ exports: Array<{path,out,ok,error}> }>
   */
  async exportBlueprintGlb(blueprintPath, outDir) {
    return this.executePythonJson(PY.exportBlueprintGlb(blueprintPath, outDir), this._defaultOutPath());
  }

  /**
   * Query all DA_Station behaviors and return their tagged animation data.
   */
  async getBehaviorTaggedAnims(searchPath) {
    return this.executePythonJson(PY.getBehaviorTaggedAnims(searchPath), this._defaultOutPath());
  }

  /**
   * List socket layout assets under the given path.
   */
  async listSocketLayouts(searchPath) {
    return this.executePythonJson(PY.listSocketLayouts(searchPath || ''), this._defaultOutPath());
  }

  /**
   * Read socket transform data from a specific socket layout asset.
   */
  async readSocketLayout(assetPath) {
    return this.executePythonJson(PY.readSocketLayout(assetPath), this._defaultOutPath());
  }
}

UERemoteBridge.PY = PY;

export { UERemoteBridge, PY };
