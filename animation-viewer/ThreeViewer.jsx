import React, { useState, useEffect, useRef, useCallback, memo } from 'react';

// ---------------------------------------------------------------------------
// ThreeViewer — React wrapper around a Three.js WebGL scene rendered inside
// an <iframe srcdoc> to avoid module-registry / CSP constraints.
//
// Communication is entirely via postMessage (parent ↔ iframe).
//
// Parent → iframe message types:
//   LOAD_LIBS      { three, gltfLoader, orbitControls, transformControls }  blob URLs
//   LOAD_CHARACTER { name, arrayBuffer, format? }   ArrayBuffer of a character GLB or FBX (format: 'fbx'|'glb', default 'glb')
//   LOAD_ANIMATION { id, name, arrayBuffer, slot }  ArrayBuffer of an anim GLB
//   REMOVE_ANIMATION { id }
//   LOAD_PROP      { id, name, arrayBuffer }  ArrayBuffer of a prop GLB
//   REMOVE_PROP    { id }
//   PLAY / PAUSE / SEEK { time } / STOP
//   SET_TRANSFORM_MODE  { mode }  'translate'|'rotate'|'scale'
//   SELECT_PROP    { id }  focus TransformControls on a prop
//   SELECT_SLOT    { slotId }  focus TransformControls on a character slot
//   SET_CAMERA     { preset }  'front'|'side'|'top'|'iso'
//   SET_BG_COLOR   { color }  hex string
//   LOAD_CHARACTER_SLOT { slotId, name, arrayBuffer, format? }  multi-character slot
//   CLEAR_SLOT     { slotId }
//   LOAD_ANIMATION_SLOT { slotId, id, name, arrayBuffer }
//   PLAY_ALL_SLOTS { }
//   SET_HOLODECK   { enabled }  boolean — holodeck stage environment
//   START_RECORDING { }  — MediaRecorder on canvas; then plays sequence; stops at PLAYBACK_ENDED
//   STOP_RECORDING  { }  — stop capture early (partial WebM)
//
// iframe → Parent message types:
//   READY          scene is initialised and libs loaded
//   DURATION       { seconds }
//   TIME_UPDATE    { time }
//   SLOT_SELECTED  { slotId }
//   SLOT_DESELECTED
//   RECORDING_COMPLETE { blob, mimeType }  — WebM from canvas.captureStream
//   RECORDING_ERROR    { message }
// ---------------------------------------------------------------------------

var SHARE_BASE = '';

async function _resolveShareBase() {
  if (SHARE_BASE) return SHARE_BASE;
  try {
    var discovered = JSON.parse(localStorage.getItem('producerTrackerDiscoveredExtensions') || '{}');
    var entry = discovered['animation-viewer'];
    if (entry && entry.dirPath) { SHARE_BASE = entry.dirPath.replace(/[/\\]+$/, '') + '\\three'; return SHARE_BASE; }
  } catch (_) {}
  try {
    var settings = JSON.parse(localStorage.getItem('marketplace_settings') || '{}');
    var root = (settings.sharePath || '').replace(/[/\\]+$/, '');
    if (root) { SHARE_BASE = root + '\\animation-viewer\\three'; return SHARE_BASE; }
  } catch (_) {}
  return SHARE_BASE;
}

async function readShareFile(filename) {
  await _resolveShareBase();
  var path = SHARE_BASE + '\\' + filename;
  return window.appAPI.tauriInvoke('marketplace_read_text_file', { path });
}

// ---------------------------------------------------------------------------
// Build the complete srcdoc HTML string for the iframe viewer
// libTexts: { three, gltfLoader, fbxLoader, fflate, orbitControls, transformControls } — raw JS text
// Libraries are inlined directly as <script> tags to avoid blob URL restrictions
// in Tauri's WebView2 iframe context.
// ---------------------------------------------------------------------------
function buildSrcdoc(libTexts) {
  var sceneCode = getSceneCode();
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"/>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: 100%; height: 100%; overflow: hidden; background: #0d1117; }
canvas { display: block; }
#overlay {
  position: fixed; bottom: 0; left: 0; right: 0;
  display: flex; align-items: center; gap: 8px;
  padding: 6px 10px;
  background: rgba(0,0,0,0.65);
  font: 12px/1 system-ui, sans-serif;
  color: #94a3b8;
  pointer-events: none;
}
#overlay span { pointer-events: none; }
#loading {
  position: fixed; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  background: #0d1117; color: #60a5fa; font: 14px system-ui;
  gap: 10px;
}
#loading .bar-wrap { width: 200px; height: 4px; background: #1e293b; border-radius: 2px; }
#loading .bar { height: 100%; background: #3b82f6; border-radius: 2px; transition: width 0.2s; width: 0%; }
#empty {
  position: fixed; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  background: #0d1117; color: #475569; font: 14px system-ui;
  gap: 8px; text-align: center; padding: 32px;
}
</style>
</head>
<body>
<div id="loading">
  <div>Initialising 3D viewer…</div>
  <div class="bar-wrap"><div class="bar" id="loadbar"></div></div>
</div>
<div id="empty" style="display:none">
  <div style="font-size:32px;opacity:.25">◻</div>
  <div>No character loaded yet.</div>
  <div style="font-size:12px">Use <b>Export GLB from UE</b> in the left panel, then Load.</div>
</div>
<div id="overlay">
  <span id="ov-time">0.00</span>
  <span>/</span>
  <span id="ov-dur">0.00</span>
  <span style="margin-left:auto" id="ov-mode"></span>
  <span id="ov-status"></span>
</div>

<!-- Three.js core — inlined to avoid blob URL restrictions in WebView2 iframes -->
<script>${libTexts.three}</script>
<!-- GLTFLoader — depends on THREE global -->
<script>${libTexts.gltfLoader}</script>
<!-- fflate — required by FBXLoader for compressed binary FBX decompression -->
<script>${libTexts.fflate}</script>
<!-- FBXLoader — depends on THREE + fflate globals -->
<script>${libTexts.fbxLoader}</script>
<!-- OrbitControls -->
<script>${libTexts.orbitControls}</script>
<!-- TransformControls -->
<script>${libTexts.transformControls}</script>
<!-- Scene initialisation -->
<script>
(function(){
  function setBar(pct) {
    var b = document.getElementById('loadbar');
    if (b) b.style.width = pct + '%';
  }
  ${sceneCode}
  initScene();
})();
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// The Three.js scene code (runs inside the iframe IIFE after libs load)
// ---------------------------------------------------------------------------
function getSceneCode() {
  return `
function initScene() {
  setBar(25);
  var THREE = window.THREE;
  if (!THREE) { console.error('THREE not loaded'); return; }

  // ── Renderer ──────────────────────────────────────────────────────────────
  var renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.3;
  renderer.setClearColor(0x0d1117);
  document.body.appendChild(renderer.domElement);
  renderer.domElement.style.position = 'fixed';
  renderer.domElement.style.inset = '0';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';

  // ── Scene & Camera ────────────────────────────────────────────────────────
  var scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x0d1117, 0.010);

  var camera = new THREE.PerspectiveCamera(48, 1, 0.01, 500);
  camera.position.set(0, 1.6, 3.8);
  camera.lookAt(0, 0.9, 0);

  // ── Lights ────────────────────────────────────────────────────────────────
  // Hemisphere gives rich sky/ground gradient — much more life than a flat ambient
  var hemiLight = new THREE.HemisphereLight(0x8ab4e8, 0x4a3520, 1.4);
  hemiLight.position.set(0, 20, 0);
  scene.add(hemiLight);

  // Key light: warm front-right, primary shaping light
  var keyLight = new THREE.DirectionalLight(0xfff6e8, 4.0);
  keyLight.position.set(2.5, 5, 3.5);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 0.1;
  keyLight.shadow.camera.far = 40;
  keyLight.shadow.camera.left = -4;
  keyLight.shadow.camera.right = 4;
  keyLight.shadow.camera.top = 5;
  keyLight.shadow.camera.bottom = -2;
  scene.add(keyLight);

  // Fill light: cool left-side, softens shadow side
  var fillLight = new THREE.DirectionalLight(0x7090d0, 1.1);
  fillLight.position.set(-4, 3, 1);
  scene.add(fillLight);

  // Rim light: strong back-top edge definition — makes the silhouette "pop"
  var rimLight = new THREE.DirectionalLight(0xffe8bb, 2.8);
  rimLight.position.set(0.3, 4, -4.5);
  scene.add(rimLight);

  // ── Grid floor ────────────────────────────────────────────────────────────
  var gridHelper = new THREE.GridHelper(20, 40, 0x1e293b, 0x1e293b);
  gridHelper.material.opacity = 0.4;
  gridHelper.material.transparent = true;
  scene.add(gridHelper);

  var floorGeo = new THREE.PlaneGeometry(20, 20);
  var floorMat = new THREE.ShadowMaterial({ opacity: 0.35 });
  var floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  // Holodeck stage (optional) — built lazily, toggled via SET_HOLODECK
  var holodeckGroup = null;
  var holodeckEnabled = false;
  var savedFogExp2 = { color: scene.fog.color.getHex(), density: scene.fog.density };
  var savedHemiIntensity = hemiLight.intensity;
  var savedKeyShadowMap = keyLight.shadow.mapSize.x;
  var savedKeyShadowBias = keyLight.shadow.bias;

  function _makeCanvasTex(w, h, draw) {
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    var t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    return t;
  }

  function buildHolodeck() {
    var g = new THREE.Group();
    var R = 7, NCOL = 12, COLH = 6.2;
    var ironMat = new THREE.MeshStandardMaterial({ color: 0x1a1210, roughness: 0.45, metalness: 0.7 });
    var stoneMat = new THREE.MeshStandardMaterial({ color: 0x5c5040, roughness: 0.88, metalness: 0.03 });
    var darkStoneMat = new THREE.MeshStandardMaterial({ color: 0x3a3228, roughness: 0.92 });
    var woodMat = new THREE.MeshStandardMaterial({ color: 0x3a2510, roughness: 0.75, metalness: 0.02 });

    // ═══════════════════════════════════════════════════════════════════════
    // FLOOR — large flagstones with worn edges, mortar channels, weathering
    // ═══════════════════════════════════════════════════════════════════════
    var floorTex = _makeCanvasTex(1024, 1024, function(fx, W, H) {
      fx.fillStyle = '#1c1710'; fx.fillRect(0, 0, W, H);
      var cols = ['#4d4234','#574c3c','#413829','#4a4030','#5e523e','#48402c','#3d3424','#524838'];
      for (var sy = 0; sy < H; sy += 96) {
        var off = (Math.floor(sy / 96) % 2) * 48;
        for (var sx = 0; sx < W; sx += 96) {
          var sw = 82 + (Math.random() * 10 | 0), sh = 82 + (Math.random() * 10 | 0);
          fx.fillStyle = cols[Math.random() * cols.length | 0];
          fx.fillRect(sx + off + 4, sy + 4, sw, sh);
          fx.fillStyle = 'rgba(255,240,200,0.05)'; fx.fillRect(sx + off + 4, sy + 4, sw, 2);
          fx.fillStyle = 'rgba(0,0,0,0.08)'; fx.fillRect(sx + off + 4, sy + sh, sw, 2);
          fx.fillStyle = 'rgba(0,0,0,0.05)'; fx.fillRect(sx + off + sw + 2, sy + 4, 2, sh);
          for (var sp = 0; sp < 6; sp++) {
            fx.fillStyle = 'rgba(0,0,0,' + (0.02 + Math.random() * 0.04) + ')';
            fx.beginPath(); fx.arc(sx + off + 4 + Math.random() * sw, sy + 4 + Math.random() * sh, 2 + Math.random() * 4, 0, Math.PI * 2);
            fx.fill();
          }
        }
      }
      for (var ni = 0; ni < 8000; ni++) {
        fx.fillStyle = 'rgba(' + (Math.random() > 0.6 ? '200,190,170' : '15,10,5') + ',' + (Math.random() * 0.03) + ')';
        fx.fillRect(Math.random() * W, Math.random() * H, 1, 1);
      }
    });
    floorTex.repeat.set(4, 4);
    var stoneFloor = new THREE.Mesh(
      new THREE.CircleGeometry(R + 2.5, 64),
      new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.88, metalness: 0.02, color: 0x8a7a62 })
    );
    stoneFloor.rotation.x = -Math.PI / 2; stoneFloor.position.y = 0.01;
    stoneFloor.receiveShadow = true; g.add(stoneFloor);

    var rimMat = new THREE.MeshStandardMaterial({ color: 0x2a2018, roughness: 0.95 });
    var floorRim = new THREE.Mesh(new THREE.RingGeometry(R + 1.8, R + 2.5, 64), rimMat);
    floorRim.rotation.x = -Math.PI / 2; floorRim.position.y = 0.02; g.add(floorRim);

    // ═══════════════════════════════════════════════════════════════════════
    // WAINSCOTING — dark wood paneling on the lower 1.2m of the wall
    // ═══════════════════════════════════════════════════════════════════════
    var wainTex = _makeCanvasTex(512, 256, function(wx, W, H) {
      wx.fillStyle = '#1e1408'; wx.fillRect(0, 0, W, H);
      var panelW = 64;
      for (var px = 0; px < W; px += panelW) {
        wx.fillStyle = '#2a1c0e'; wx.fillRect(px + 3, 8, panelW - 6, H - 16);
        wx.fillStyle = '#351f0a'; wx.fillRect(px + 6, 12, panelW - 12, H - 24);
        wx.fillStyle = 'rgba(90,60,30,0.08)'; wx.fillRect(px + 6, 12, panelW - 12, 2);
        wx.fillStyle = 'rgba(0,0,0,0.1)'; wx.fillRect(px + 6, H - 14, panelW - 12, 2);
        for (var gn = 0; gn < 20; gn++) {
          wx.fillStyle = 'rgba(0,0,0,' + (0.01 + Math.random() * 0.03) + ')';
          wx.fillRect(px + 6 + Math.random() * (panelW - 12), 12, 1, H - 24);
        }
      }
      wx.fillStyle = '#1a0f04'; wx.fillRect(0, 0, W, 6); wx.fillRect(0, H - 6, W, 6);
    });
    wainTex.repeat.set(6, 1);
    var wainH = 1.2;
    var wain = new THREE.Mesh(
      new THREE.CylinderGeometry(R + 0.72, R + 0.72, wainH, 48, 1, true),
      new THREE.MeshStandardMaterial({ map: wainTex, roughness: 0.7, metalness: 0.04, color: 0x4a3520, side: THREE.BackSide })
    );
    wain.position.y = wainH / 2; g.add(wain);
    var wainRail = new THREE.Mesh(
      new THREE.CylinderGeometry(R + 0.68, R + 0.68, 0.04, 48, 1, true),
      new THREE.MeshStandardMaterial({ color: 0x2a1808, roughness: 0.6, metalness: 0.1, side: THREE.BackSide })
    );
    wainRail.position.y = wainH + 0.02; g.add(wainRail);

    // ═══════════════════════════════════════════════════════════════════════
    // COLUMNS — Gothic clustered piers with capital detail
    // ═══════════════════════════════════════════════════════════════════════
    for (var ci = 0; ci < NCOL; ci++) {
      var ca = (ci / NCOL) * Math.PI * 2;
      var cx = Math.cos(ca) * R, cz = Math.sin(ca) * R;
      var plinth = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.25, 0.52), stoneMat);
      plinth.position.set(cx, 0.125, cz); g.add(plinth);
      var torus = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.27, 0.12, 16), stoneMat);
      torus.position.set(cx, 0.31, cz); g.add(torus);
      var mainShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.17, COLH - 1.0, 12), stoneMat);
      mainShaft.position.set(cx, COLH / 2 + 0.15, cz); mainShaft.castShadow = true; g.add(mainShaft);
      for (var fl = 0; fl < 4; fl++) {
        var fa = fl * Math.PI / 2;
        var flute = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, COLH - 1.2, 6), stoneMat);
        flute.position.set(cx + Math.cos(ca + fa) * 0.12, COLH / 2 + 0.2, cz + Math.sin(ca + fa) * 0.12);
        g.add(flute);
      }
      var capTorus = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.16, 0.1, 16), stoneMat);
      capTorus.position.set(cx, COLH - 0.05, cz); g.add(capTorus);
      var capBlock = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.12, 0.5), stoneMat);
      capBlock.position.set(cx, COLH + 0.04, cz); g.add(capBlock);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // POINTED ARCHES between columns (Gothic trefoil profile)
    // ═══════════════════════════════════════════════════════════════════════
    var archMat = new THREE.MeshStandardMaterial({ color: 0x5a4e3c, roughness: 0.82, metalness: 0.04 });
    for (var ai = 0; ai < NCOL; ai++) {
      var a1 = (ai / NCOL) * Math.PI * 2, a2 = ((ai + 1) / NCOL) * Math.PI * 2;
      var x1 = Math.cos(a1) * R, z1 = Math.sin(a1) * R;
      var x2 = Math.cos(a2) * R, z2 = Math.sin(a2) * R;
      var dist = Math.sqrt((x2 - x1) * (x2 - x1) + (z2 - z1) * (z2 - z1));
      var ang = -Math.atan2(z2 - z1, x2 - x1);
      var beam = new THREE.Mesh(new THREE.BoxGeometry(dist, 0.14, 0.16), archMat);
      beam.position.set((x1 + x2) / 2, COLH + 0.1, (z1 + z2) / 2);
      beam.rotation.y = ang; g.add(beam);
      var mould = new THREE.Mesh(new THREE.BoxGeometry(dist, 0.03, 0.22), archMat);
      mould.position.set((x1 + x2) / 2, COLH + 0.19, (z1 + z2) / 2);
      mould.rotation.y = ang; g.add(mould);
      var dentil = new THREE.Mesh(new THREE.BoxGeometry(dist, 0.03, 0.24), darkStoneMat);
      dentil.position.set((x1 + x2) / 2, COLH + 0.22, (z1 + z2) / 2);
      dentil.rotation.y = ang; g.add(dentil);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // UPPER STONE WALL — above wainscoting, below windows
    // ═══════════════════════════════════════════════════════════════════════
    var wallTex = _makeCanvasTex(1024, 512, function(wx, W, H) {
      wx.fillStyle = '#15120c'; wx.fillRect(0, 0, W, H);
      var bcs = ['#2e2720','#372e24','#28221a','#332b20','#3d342a','#221c14','#2a241c','#403628'];
      for (var by = 0; by < H; by += 32) {
        var boff = (Math.floor(by / 32) % 2) * 44;
        for (var bx = 0; bx < W; bx += 88) {
          wx.fillStyle = bcs[Math.random() * bcs.length | 0];
          wx.fillRect(bx + boff + 1, by + 1, 84 + (Math.random() * 4 | 0), 28 + (Math.random() * 3 | 0));
          wx.fillStyle = 'rgba(160,140,110,0.025)'; wx.fillRect(bx + boff + 1, by + 1, 84, 1);
        }
      }
      for (var wni = 0; wni < 5000; wni++) {
        wx.fillStyle = 'rgba(0,0,0,' + (Math.random() * 0.025) + ')';
        wx.fillRect(Math.random() * W, Math.random() * H, 1, 1);
      }
    });
    wallTex.repeat.set(5, 2);
    var wallH = COLH + 1.5 - wainH;
    var wall = new THREE.Mesh(
      new THREE.CylinderGeometry(R + 0.82, R + 0.82, wallH, 48, 1, true),
      new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.93, metalness: 0.01, color: 0x584f40, side: THREE.BackSide })
    );
    wall.position.y = wainH + wallH / 2; g.add(wall);

    // ═══════════════════════════════════════════════════════════════════════
    // STAINED GLASS WINDOWS — painted canvas with leadwork and colour panels
    // ═══════════════════════════════════════════════════════════════════════
    var glassColors = [
      ['#8b1a1a','#d4a030','#701010','#e8c040','#4a0808'], // Gryffindor reds/golds
      ['#0a3a20','#888888','#0e4f2e','#aaaaaa','#062814'], // Slytherin greens/silvers
      ['#0a1a45','#a08038','#0e2260','#c0983a','#061040'], // Ravenclaw blues/bronze
      ['#b08820','#1a1a1a','#d4a830','#2a2a2a','#907010'], // Hufflepuff yellows/black
    ];
    for (var wi = 0; wi < 5; wi++) {
      var wAngle = ((wi * 2.4 + 0.6) / NCOL) * Math.PI * 2;
      var wwx = Math.cos(wAngle) * (R + 0.78), wwz = Math.sin(wAngle) * (R + 0.78);
      var palette = glassColors[wi % 4];

      var glassTex = _makeCanvasTex(128, 256, function(gx, W, H) {
        gx.fillStyle = '#080810'; gx.fillRect(0, 0, W, H);
        gx.fillStyle = '#10101a'; gx.fillRect(6, 6, W - 12, H - 12);
        var cellH = 36, cellW = 28;
        for (var gy = 10; gy < H - 10; gy += cellH) {
          for (var gxx = 8; gxx < W - 8; gxx += cellW) {
            gx.fillStyle = palette[Math.random() * palette.length | 0];
            gx.globalAlpha = 0.5 + Math.random() * 0.3;
            gx.fillRect(gxx + 2, gy + 2, cellW - 4, cellH - 4);
          }
        }
        gx.globalAlpha = 1;
        gx.strokeStyle = '#0a0a0a'; gx.lineWidth = 3;
        for (var ly = 10; ly < H - 10; ly += cellH) { gx.beginPath(); gx.moveTo(6, ly); gx.lineTo(W - 6, ly); gx.stroke(); }
        for (var lx = 8; lx < W - 8; lx += cellW) { gx.beginPath(); gx.moveTo(lx, 6); gx.lineTo(lx, H - 6); gx.stroke(); }
        gx.beginPath(); gx.arc(W / 2, 24, 16, 0, Math.PI * 2);
        gx.fillStyle = palette[0]; gx.globalAlpha = 0.6; gx.fill();
        gx.globalAlpha = 1; gx.strokeStyle = '#0a0a0a'; gx.lineWidth = 2; gx.stroke();
        gx.fillStyle = '#0a0a0a'; gx.fillRect(0, 0, 6, H); gx.fillRect(W - 6, 0, 6, H);
        gx.fillRect(0, 0, W, 6); gx.fillRect(0, H - 6, W, 6);
      });
      var winMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(0.75, 2.6),
        new THREE.MeshBasicMaterial({ map: glassTex, transparent: true, opacity: 0.7, side: THREE.DoubleSide })
      );
      winMesh.position.set(wwx, 3.2, wwz); winMesh.lookAt(0, 3.2, 0); g.add(winMesh);

      var stoneSill = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.06, 0.12), stoneMat);
      stoneSill.position.set(wwx * 0.99, 1.88, wwz * 0.99);
      stoneSill.lookAt(0, 1.88, 0); g.add(stoneSill);
      var stoneTop = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.06, 0.12), stoneMat);
      stoneTop.position.set(wwx * 0.99, 4.52, wwz * 0.99);
      stoneTop.lookAt(0, 4.52, 0); g.add(stoneTop);

      var glowPlane = new THREE.Mesh(
        new THREE.PlaneGeometry(1.4, 3.2),
        new THREE.MeshBasicMaterial({ color: palette[0], transparent: true, opacity: 0.04, side: THREE.DoubleSide })
      );
      glowPlane.position.set(wwx * 0.96, 3.2, wwz * 0.96); glowPlane.lookAt(0, 3.2, 0); g.add(glowPlane);

      var moonBeam = new THREE.PointLight(
        parseInt(palette[0].replace('#', '0x'), 16), 0.12, 5, 2
      );
      moonBeam.position.set(wwx * 0.88, 3.0, wwz * 0.88); g.add(moonBeam);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ENCHANTED CEILING — painted night sky dome with stars and nebula
    // ═══════════════════════════════════════════════════════════════════════
    var skyTex = _makeCanvasTex(1024, 512, function(sx, W, H) {
      var grad = sx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, '#020210'); grad.addColorStop(0.3, '#060820');
      grad.addColorStop(0.6, '#0a0c28'); grad.addColorStop(1, '#12102a');
      sx.fillStyle = grad; sx.fillRect(0, 0, W, H);
      for (var ni = 0; ni < 8; ni++) {
        sx.beginPath();
        sx.arc(Math.random() * W, Math.random() * H * 0.7, 40 + Math.random() * 80, 0, Math.PI * 2);
        sx.fillStyle = 'rgba(' + (20 + Math.random() * 30 | 0) + ',' + (10 + Math.random() * 20 | 0) + ',' + (40 + Math.random() * 40 | 0) + ',0.06)';
        sx.fill();
      }
      for (var si = 0; si < 600; si++) {
        var bright = 0.3 + Math.random() * 0.7;
        var sz = Math.random() < 0.1 ? 2 : 1;
        sx.fillStyle = 'rgba(255,255,' + (220 + Math.random() * 35 | 0) + ',' + bright + ')';
        sx.fillRect(Math.random() * W, Math.random() * H, sz, sz);
      }
      for (var bi = 0; bi < 3; bi++) {
        sx.globalAlpha = 0.1 + Math.random() * 0.08;
        sx.beginPath();
        sx.arc(Math.random() * W, Math.random() * H * 0.4, 3 + Math.random() * 5, 0, Math.PI * 2);
        sx.fillStyle = '#aabbff'; sx.fill();
      }
      sx.globalAlpha = 1;
    });
    var ceiling = new THREE.Mesh(
      new THREE.SphereGeometry(R + 1, 48, 24, 0, Math.PI * 2, 0, Math.PI * 0.42),
      new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide })
    );
    ceiling.position.y = COLH + 0.4; g.add(ceiling);

    for (var ri = 0; ri < NCOL / 2; ri++) {
      var ribAngle = (ri / (NCOL / 2)) * Math.PI * 2;
      var ribLen = (R + 0.9) * 2;
      var rib = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, ribLen), darkStoneMat);
      rib.position.set(0, COLH + 0.7, 0); rib.rotation.y = ribAngle; g.add(rib);
    }
    var keyStoneMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.1, 8), stoneMat);
    keyStoneMesh.position.set(0, COLH + 0.75, 0); g.add(keyStoneMesh);

    // ═══════════════════════════════════════════════════════════════════════
    // FLOATING CANDLES — the Great Hall signature
    // ═══════════════════════════════════════════════════════════════════════
    var candleGeo = new THREE.CylinderGeometry(0.016, 0.013, 0.24, 6);
    var candleMat = new THREE.MeshStandardMaterial({ color: 0xf5e6c8, emissive: 0xffa040, emissiveIntensity: 0.5 });
    var dripGeo = new THREE.SphereGeometry(0.012, 4, 3);
    var dripMat = new THREE.MeshStandardMaterial({ color: 0xf0dab0, roughness: 0.6 });
    var flameGeo = new THREE.ConeGeometry(0.018, 0.05, 5);
    var flameMat = new THREE.MeshBasicMaterial({ color: 0xffcc44, transparent: true, opacity: 0.9 });
    var flameOuterGeo = new THREE.ConeGeometry(0.03, 0.07, 5);
    var flameOuterMat = new THREE.MeshBasicMaterial({ color: 0xff8800, transparent: true, opacity: 0.3 });
    var candleData = [];
    for (var fi = 0; fi < 45; fi++) {
      var cr = 0.4 + Math.random() * (R - 1.2);
      var fAngle = Math.random() * Math.PI * 2;
      var fxp = Math.cos(fAngle) * cr, fzp = Math.sin(fAngle) * cr;
      var fyp = 2.2 + Math.random() * 2.4;
      var c = new THREE.Mesh(candleGeo, candleMat); c.position.set(fxp, fyp, fzp); g.add(c);
      for (var dr = 0; dr < 2; dr++) {
        var drip = new THREE.Mesh(dripGeo, dripMat);
        drip.position.set(fxp + (Math.random() - 0.5) * 0.02, fyp - 0.06 - Math.random() * 0.08, fzp + (Math.random() - 0.5) * 0.02);
        g.add(drip);
      }
      var fl = new THREE.Mesh(flameGeo, flameMat); fl.position.set(fxp, fyp + 0.145, fzp); g.add(fl);
      var flOuter = new THREE.Mesh(flameOuterGeo, flameOuterMat); flOuter.position.set(fxp, fyp + 0.14, fzp); g.add(flOuter);
      var entry = { mesh: c, flame: fl, flameOuter: flOuter, baseY: fyp, phase: Math.random() * Math.PI * 2, speed: 0.25 + Math.random() * 0.45 };
      if (fi < 14) {
        var pl = new THREE.PointLight(0xffa840, 0.18, 3.5, 2);
        pl.position.set(fxp, fyp + 0.2, fzp); g.add(pl);
        entry.light = pl; entry.lightBase = 0.18;
      }
      candleData.push(entry);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // TORCH SCONCES on every other column
    // ═══════════════════════════════════════════════════════════════════════
    var torchData = [];
    for (var ti = 0; ti < NCOL; ti += 2) {
      var ta = (ti / NCOL) * Math.PI * 2;
      var tRad = R - 0.04;
      var tx = Math.cos(ta) * tRad, tz = Math.sin(ta) * tRad, ty = 3.4;
      var bracket = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.04, 0.28), ironMat);
      bracket.position.set(tx, ty, tz); bracket.lookAt(0, ty, 0); g.add(bracket);
      var cup = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.035, 0.12, 8), ironMat);
      var cupX = Math.cos(ta) * (tRad - 0.18), cupZ = Math.sin(ta) * (tRad - 0.18);
      cup.position.set(cupX, ty + 0.02, cupZ); g.add(cup);
      var tfl = new THREE.Mesh(new THREE.ConeGeometry(0.04, 0.14, 6), new THREE.MeshBasicMaterial({ color: 0xff6622, transparent: true, opacity: 0.85 }));
      tfl.position.set(cupX, ty + 0.14, cupZ); g.add(tfl);
      var tflOuter = new THREE.Mesh(new THREE.ConeGeometry(0.065, 0.18, 6), new THREE.MeshBasicMaterial({ color: 0xff4400, transparent: true, opacity: 0.15 }));
      tflOuter.position.set(cupX, ty + 0.13, cupZ); g.add(tflOuter);
      var tl = new THREE.PointLight(0xff7730, 0.55, 5.5, 2);
      tl.position.set(cupX, ty + 0.18, cupZ); g.add(tl);
      torchData.push({ light: tl, flame: tfl, flameOuter: tflOuter, base: 0.55, phase: Math.random() * 100 });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // HOUSE BANNERS — full heraldic crests painted on canvas
    // ═══════════════════════════════════════════════════════════════════════
    var houses = [
      { bg: '#740001', acc: '#d4a340', name: 'GRYFFINDOR', sym: function(ctx, cx, cy) {
        ctx.fillStyle = '#d4a340'; ctx.font = 'bold 48px serif'; ctx.textAlign = 'center';
        ctx.fillText('\u265B', cx, cy + 16);
      }},
      { bg: '#1a472a', acc: '#aaaaaa', name: 'SLYTHERIN', sym: function(ctx, cx, cy) {
        ctx.fillStyle = '#aaaaaa'; ctx.font = 'bold 48px serif'; ctx.textAlign = 'center';
        ctx.fillText('\u2625', cx, cy + 16);
      }},
      { bg: '#0e1a40', acc: '#b08d57', name: 'RAVENCLAW', sym: function(ctx, cx, cy) {
        ctx.fillStyle = '#b08d57'; ctx.font = 'bold 48px serif'; ctx.textAlign = 'center';
        ctx.fillText('\u2726', cx, cy + 16);
      }},
      { bg: '#ecb939', acc: '#1a1a1a', name: 'HUFFLEPUFF', sym: function(ctx, cx, cy) {
        ctx.fillStyle = '#1a1a1a'; ctx.font = 'bold 48px serif'; ctx.textAlign = 'center';
        ctx.fillText('\u2698', cx, cy + 16);
      }},
    ];
    for (var bi = 0; bi < 4; bi++) {
      var ba = ((bi * 3 + 1.5) / NCOL) * Math.PI * 2;
      var bxp = Math.cos(ba) * (R + 0.12), bzp = Math.sin(ba) * (R + 0.12);
      var h = houses[bi];

      var banTex = _makeCanvasTex(160, 480, function(bx, W, H) {
        bx.fillStyle = h.bg; bx.fillRect(0, 0, W, H);
        bx.fillStyle = h.acc;
        bx.fillRect(0, 0, W, 5); bx.fillRect(0, H - 20, W, 20);
        bx.fillRect(0, 0, 5, H); bx.fillRect(W - 5, 0, 5, H);
        bx.fillRect(12, 10, W - 24, 3); bx.fillRect(12, H - 28, W - 24, 3);
        bx.beginPath(); bx.arc(W / 2, 180, 44, 0, Math.PI * 2);
        bx.fillStyle = h.acc; bx.fill();
        bx.beginPath(); bx.arc(W / 2, 180, 38, 0, Math.PI * 2);
        bx.fillStyle = h.bg; bx.fill();
        h.sym(bx, W / 2, 180);
        bx.fillStyle = h.acc; bx.font = 'bold 14px serif'; bx.textAlign = 'center';
        bx.fillText(h.name, W / 2, 280);
        bx.fillRect(30, 300, W - 60, 2);
        for (var fy = 10; fy < H; fy += 60) {
          bx.fillStyle = 'rgba(0,0,0,0.03)';
          bx.fillRect(0, fy, W, 1);
        }
        bx.beginPath(); bx.moveTo(W / 2 - 20, H);
        bx.lineTo(W / 2, H + 15); bx.lineTo(W / 2 + 20, H);
        bx.fillStyle = h.bg; bx.fill();
      });
      var ban = new THREE.Mesh(
        new THREE.PlaneGeometry(0.7, 2.4),
        new THREE.MeshStandardMaterial({ map: banTex, roughness: 0.65, side: THREE.DoubleSide, emissive: parseInt(h.bg.replace('#', '0x'), 16), emissiveIntensity: 0.05 })
      );
      ban.position.set(bxp, 3.5, bzp); ban.lookAt(0, 3.5, 0); g.add(ban);
      var rod = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.85, 8), ironMat);
      rod.rotation.z = Math.PI / 2;
      rod.position.set(bxp, 4.72, bzp);
      rod.lookAt(0, 4.72, 0); rod.rotateZ(Math.PI / 2); g.add(rod);
      for (var fe = -1; fe <= 1; fe += 2) {
        var finial = new THREE.Mesh(new THREE.SphereGeometry(0.03, 6, 4), ironMat);
        var fDir = ba + fe * 0.06;
        finial.position.set(Math.cos(fDir) * (R + 0.12), 4.72, Math.sin(fDir) * (R + 0.12)); g.add(finial);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // DUST PARTICLES — floating motes catching candlelight
    // ═══════════════════════════════════════════════════════════════════════
    var dustCount = 300;
    var dustGeo = new THREE.BufferGeometry();
    var dustVerts = [], dustVelocities = [];
    for (var di = 0; di < dustCount; di++) {
      var dr = Math.random() * (R - 0.5);
      var da = Math.random() * Math.PI * 2;
      dustVerts.push(Math.cos(da) * dr, 0.5 + Math.random() * (COLH - 1), Math.sin(da) * dr);
      dustVelocities.push((Math.random() - 0.5) * 0.002, (Math.random() - 0.5) * 0.001, (Math.random() - 0.5) * 0.002);
    }
    dustGeo.setAttribute('position', new THREE.Float32BufferAttribute(dustVerts, 3));
    var dustPts = new THREE.Points(dustGeo, new THREE.PointsMaterial({ color: 0xffd8a0, size: 0.02, transparent: true, opacity: 0.25 }));
    g.add(dustPts);

    // ═══════════════════════════════════════════════════════════════════════
    // WARM LIGHTING
    // ═══════════════════════════════════════════════════════════════════════
    var warmFill = new THREE.PointLight(0xffa050, 0.25, 12, 2);
    warmFill.position.set(0, 0.5, 0); g.add(warmFill);
    var ceilingGlow = new THREE.PointLight(0x334488, 0.08, 10, 2);
    ceilingGlow.position.set(0, COLH + 0.5, 0); g.add(ceilingGlow);

    g._hogwartsAnim = { candles: candleData, torches: torchData, dustGeo: dustGeo, dustVelocities: dustVelocities, dustCount: dustCount };
    return g;
  }

  var savedKeyColor = keyLight.color.getHex();
  var savedFillColor = fillLight.color.getHex();
  var savedBgColor = 0x0d1117;

  function enableHolodeck() {
    if (!holodeckGroup) holodeckGroup = buildHolodeck();
    gridHelper.visible = false;
    floor.visible = false;
    if (holodeckGroup.parent !== scene) scene.add(holodeckGroup);
    scene.fog = new THREE.FogExp2(0x0a0806, 0.026);
    scene.background = new THREE.Color(0x050404);
    hemiLight.color.set(0xd4a86c);
    hemiLight.groundColor.set(0x4a3518);
    hemiLight.intensity = 0.65;
    keyLight.color.set(0xffd090);
    keyLight.intensity = 1.3;
    keyLight.position.set(2, 6.5, 3);
    keyLight.shadow.mapSize.set(4096, 4096);
    keyLight.shadow.bias = -0.00005;
    keyLight.shadow.needsUpdate = true;
    fillLight.color.set(0x8a7050);
    fillLight.intensity = 0.35;
    holodeckEnabled = true;
  }

  function disableHolodeck() {
    if (holodeckGroup && holodeckGroup.parent) scene.remove(holodeckGroup);
    gridHelper.visible = true;
    floor.visible = true;
    scene.fog = new THREE.FogExp2(savedFogExp2.color, savedFogExp2.density);
    scene.background = null;
    hemiLight.color.set(0x8ab4e8);
    hemiLight.groundColor.set(0x4a3520);
    hemiLight.intensity = savedHemiIntensity;
    keyLight.color.set(savedKeyColor);
    keyLight.intensity = 2.0;
    keyLight.shadow.mapSize.set(savedKeyShadowMap, savedKeyShadowMap);
    keyLight.shadow.bias = savedKeyShadowBias;
    keyLight.shadow.needsUpdate = true;
    fillLight.color.set(savedFillColor);
    holodeckEnabled = false;
  }

  // ── OrbitControls ─────────────────────────────────────────────────────────
  var OrbitControls = window.OrbitControls || (window.THREE && window.THREE.OrbitControls);
  var controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.8, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.5;
  controls.maxDistance = 30;
  controls.maxPolarAngle = Math.PI * 0.9;
  controls.update();

  // ── TransformControls ─────────────────────────────────────────────────────
  var TransformControls = window.TransformControls || (window.THREE && window.THREE.TransformControls);
  var transformCtrl = new TransformControls(camera, renderer.domElement);
  transformCtrl.setMode('translate');
  transformCtrl.addEventListener('dragging-changed', function(e) {
    controls.enabled = !e.value;
  });
  scene.add(transformCtrl);

  // ── State ─────────────────────────────────────────────────────────────────
  var characterRoot = null;
  var mixer = null;
  var animations = {};       // id -> { clip, action }
  var animQueue = [];        // ordered list of anim ids to play
  var props = {};            // id -> THREE.Object3D
  var selectedPropId = null;
  var selectedSlotId = null;  // currently selected character slot for transform gizmo
  var clock = new THREE.Clock();
  var playing = false;
  var slotsPlaying = false;
  var currentTime = 0;
  var totalDuration = 0;
  var loaderId = 0;

  // Multi-character slots (independent roots / mixers; global LOAD_CHARACTER unchanged)
  var characters = {}; // characters[slotId] = { root, masterSkeleton, masterBoneMap, bindPoseStore, mixer, layers, animations, animQueue, transform, playing }
  var SLOT_OFFSETS = { 0: 0, 1: 1.5, 2: -1.5, 3: 3.0 };
  var _pendingSocketLayout = null; // stored when SET_SOCKET_LAYOUT arrives before characters are loaded
  var _socketLayoutApplied = false;

  var loader = new (window.GLTFLoader || (window.THREE && window.THREE.GLTFLoader))();

  // ── Resize ────────────────────────────────────────────────────────────────
  // Use ResizeObserver so we catch iframe layout changes (not just window resize).
  // window.resize alone misses the case where the iframe was laid out AFTER initScene ran.
  function resize() {
    var w = document.documentElement.clientWidth || window.innerWidth;
    var h = document.documentElement.clientHeight || window.innerHeight;
    if (w < 1 || h < 1) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false); // false = don't set canvas style (already 100%/100% via CSS)
  }
  resize();
  window.addEventListener('resize', resize);
  // ResizeObserver catches flex/grid layout changes within the host React component
  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(function() { resize(); });
    ro.observe(document.documentElement);
  }
  // Belt-and-suspenders: re-check after first paint in case iframe was initially 0-sized
  requestAnimationFrame(function() { resize(); });

  // ── HUD update ────────────────────────────────────────────────────────────
  function updateHUD() {
    var t = document.getElementById('ov-time');
    var d = document.getElementById('ov-dur');
    if (t) t.textContent = currentTime.toFixed(2);
    if (d) d.textContent = totalDuration.toFixed(2);
  }

  function setStatus(msg) {
    var el = document.getElementById('ov-status');
    if (el) el.textContent = msg;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function arrayBufferToGlb(buffer) {
    return new Promise(function(resolve, reject) {
      loader.parse(buffer, '', resolve, reject);
    });
  }

  function arrayBufferToFbx(buffer) {
    // FBXLoader.parse() is SYNCHRONOUS — it returns the Group directly,
    // unlike GLTFLoader which is async with callbacks.  Wrap in a Promise
    // for a consistent interface with arrayBufferToGlb.
    return new Promise(function(resolve, reject) {
      var FBXLoader = window.THREE && window.THREE.FBXLoader;
      if (!FBXLoader) { reject(new Error('FBXLoader not available')); return; }
      try {
        var fbxLoader = new FBXLoader();
        var group = fbxLoader.parse(buffer, '');
        var clips = (group.animations && group.animations.length > 0) ? group.animations : [];
        resolve({ scene: group, animations: clips });
      } catch(e) {
        reject(e);
      }
    });
  }

  function arrayBufferToModel(buffer, format) {
    if (format === 'fbx') return arrayBufferToFbx(buffer);
    return arrayBufferToGlb(buffer);
  }

  function calcTotalDuration() {
    var total = 0;
    animQueue.forEach(function(id) {
      if (animations[id]) total += animations[id].clip.duration;
    });
    totalDuration = total;
    parent.postMessage({ type: 'DURATION', seconds: total }, '*');
  }

  function rebuildMixer() {
    if (!characterRoot) return;
    if (mixer) { mixer.stopAllAction(); }
    mixer = new THREE.AnimationMixer(characterRoot);
    animQueue.forEach(function(id) {
      if (!animations[id]) return;
      var clip = animations[id].clip;
      var action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = false;
      animations[id].action = action;
    });
    calcTotalDuration();
  }

  // ── Material helpers ──────────────────────────────────────────────────────
  // MeshPhysicalMaterial with clearcoat produces direct specular highlights from
  // lights — unlike MeshStandardMaterial which needs an env map for visible shine.
  // The clearcoat layer adds the "pop" — a bright specular lobe on top of the clay.
  var CLAY_MAT = null;
  function getClayMaterial(THREE) {
    if (!CLAY_MAT) {
      CLAY_MAT = new THREE.MeshPhysicalMaterial({
        color: 0xd4b896,        // warm parchment clay
        roughness: 0.62,
        metalness: 0.0,
        clearcoat: 0.30,        // this is what creates the visible "pop" specular highlight
        clearcoatRoughness: 0.35,
        reflectivity: 0.25,
        sheen: 0.15,
        sheenColor: new THREE.Color(0xffe0cc),
      });
    }
    return CLAY_MAT;
  }

  // ── Character loading ─────────────────────────────────────────────────────
  var characterLayers = {}; // layerKey -> THREE.Group (body, clothing, etc.)

  // Stores the mathematical transform computed from the first (body) mesh so
  // all subsequent layers can receive the identical transformation.
  // { scaleFactor, cx, cy, cz, sizeY }  — all in post-scale scene units.
  var charTransform = null;

  // Master skeleton — the skeleton extracted from the FIRST loaded character
  // mesh (typically the head or body).  All subsequent layers are retargeted
  // to use the SAME bone objects so a single AnimationMixer can drive every
  // layer simultaneously.
  var masterSkeleton = null;  // THREE.Skeleton
  var masterBoneMap  = {};    // boneName -> THREE.Bone (fast lookup by name)
  var bindPoseStore  = {};    // boneName -> { pos: Vector3, quat: Quaternion, scl: Vector3 } at load time
  var skeletonHelper = null;  // THREE.SkeletonHelper (bone visualization)

  /** Clear all loaded character layers and reset state. */
  function clearCharacter() {
    if (transformCtrl && transformCtrl.object && characterLayers['body'] &&
        transformCtrl.object === characterLayers['body']) {
      transformCtrl.detach();
    }
    if (skeletonHelper) { scene.remove(skeletonHelper); skeletonHelper = null; }
    if (characterRoot) { scene.remove(characterRoot); characterRoot = null; }
    Object.values(characterLayers).forEach(function(g) { scene.remove(g); });
    characterLayers = {};
    charTransform   = null;
    masterSkeleton  = null;
    masterBoneMap   = {};
    bindPoseStore   = {};
    if (mixer) { mixer.stopAllAction(); mixer = null; }
  }

  /**
   * Walk the root looking for the first SkinnedMesh with a non-empty skeleton.
   * Record it as masterSkeleton and build a name→bone map for fast lookup.
   * Called once after the first character GLB is loaded.
   */
  function extractMasterSkeleton(root) {
    if (masterSkeleton) return;
    root.traverse(function(node) {
      if (masterSkeleton) return;
      if (!node.isSkinnedMesh || !node.skeleton) return;
      if (!node.skeleton.bones || node.skeleton.bones.length === 0) return;
      masterSkeleton = node.skeleton;
      masterBoneMap  = {};
      node.skeleton.bones.forEach(function(bone) {
        masterBoneMap[bone.name] = bone;
      });
    });
    if (masterSkeleton && characterRoot) {
      if (skeletonHelper) scene.remove(skeletonHelper);
      skeletonHelper = new THREE.SkeletonHelper(characterRoot);
      skeletonHelper.visible = false;
      skeletonHelper.material.linewidth = 2;
      scene.add(skeletonHelper);
      // Snapshot every bone's LOCAL transform at load time (bind pose).
      // Used for T-pose reset and position track retargeting.
      bindPoseStore = {};
      masterSkeleton.bones.forEach(function(bone) {
        bindPoseStore[bone.name] = {
          pos:  bone.position.clone(),
          quat: bone.quaternion.clone(),
          scl:  bone.scale.clone()
        };
      });
      parent.postMessage({ type: 'SKELETON_READY', boneCount: masterSkeleton.bones.length }, '*');
    }
  }

  /**
   * Re-bind a layer root's SkinnedMeshes to use masterSkeleton's bone objects.
   *
   * Each clothing GLB exported from UE contains a full copy of the skeleton
   * with the same bone names but DIFFERENT bone object instances.  If we just
   * add the layer to the scene, its bones are a separate subtree that the
   * AnimationMixer (which lives on characterRoot) never touches — the clothing
   * would stay frozen at bind pose while the body animates.
   *
   * Fix: replace each clothing SkinnedMesh's skeleton.bones with the matching
   * bone objects from masterSkeleton (matched by name).  The layer's own
   * boneInverses are preserved (they encode that mesh's skinning space).
   * Now when the mixer updates the master bones, ALL layers deform together.
   */
  function retargetLayerToMasterSkeleton(layerRoot) {
    if (!masterSkeleton) return;
    layerRoot.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var oldBones    = node.skeleton.bones;
      var oldInverses = node.skeleton.boneInverses;
      var newBones    = oldBones.map(function(b) {
        return masterBoneMap[b.name] || b;  // substitute master bone; keep own if no match
      });
      try {
        node.skeleton = new THREE.Skeleton(newBones, oldInverses);
        // DO NOT call skeleton.pose() here — the master bones must keep the
        // bind pose established by GLTFLoader.  pose() would override shared
        // bone transforms with this layer's boneInverses, which may be
        // dummy/identity for bones the layer doesn't cover (e.g. hand bones
        // on a vest mesh), resetting those bones to origin and causing the
        // body template's hand vertices to stretch there.
        // Each layer's own boneInverses are still stored on its Skeleton
        // instance and used by the GPU shader for correct per-mesh skinning.
      } catch(e) {}
    });
  }

  /**
   * Apply mesh passes to a loaded character root.
   * Minimal safe set — just enough to get the character rendering.
   * Spike suppression via bone-weight manipulation was removed because it
   * incorrectly zeroed too many weights, leaving all vertices at (0,0,0)
   * → invisible character.  The priority is: visible first, then refined.
   */
  /**
   * @param {THREE.Object3D} root
   * @param {string} [format] - 'fbx' | 'glb' | undefined
   *
   * Passes 1-3 are safe for any format (visual/collision cleanup).
   * Passes 4-6 are GLTF-specific skinning repairs.  FBX files exported by UE
   * already have valid bone indices and correct bind matrices (FBXLoader applies
   * the Z→Y axis conversion at the geometry/group level).  Running skeleton.pose()
   * (Pass 5) on an FBX mesh resets bones to UE's Z-up space while the geometry
   * has already been converted to Y-up → mismatch → flat/collapsed rest pose and
   * explosive deformation on animation.  Skip passes 4-6 for FBX entirely.
   */
  function applyCharacterPasses(root, format) {
    var clay = getClayMaterial(THREE);

    // Pass 1: shadow casting + material handling.
    // If the GLB has baked textures (from UE material baking), keep them.
    // Only apply clay material to meshes with no texture maps.
    root.traverse(function(node) {
      if (node.isMesh || node.isSkinnedMesh) {
        node.castShadow    = true;
        node.receiveShadow = true;
        node.frustumCulled = false;
        var mat = node.material;
        var hasTexture = mat && (mat.map || mat.normalMap || mat.emissiveMap ||
          mat.roughnessMap || mat.metalnessMap || mat.aoMap);
        if (!hasTexture) {
          node.material = clay;
        }
      }
    });

    // Pass 2: hide known non-visual mesh sections by node name.
    // NOTE: CLOTH_ / _CLOTH patterns were removed — they were hiding MetaHuman
    // clothing sections (the actual visual torso/outfit geometry), not just
    // cloth-simulation proxy meshes.  Cloth sim proxies are caught by the
    // explicit _CLOTH_SIM / _CLOTH_PROXY patterns below, or by Pass 3
    // (< 16 vertices for low-poly physics primitives).
    root.traverse(function(node) {
      var n = (node.name || '').toUpperCase();
      if (
        n.startsWith('UCX_')  || n.startsWith('UBX_') || n.startsWith('USP_') ||
        n.startsWith('MCDCX_') ||
        n.includes('_COLLISION') || n.includes('COLLISION_') ||
        n.includes('_PHYS')      || n.includes('_CAPSULE')   ||
        n.includes('_RAGDOLL')   || n.includes('RAGDOLL_')   ||
        n.includes('_CLOTH_SIM') || n.includes('CLOTH_SIM_') ||
        n.includes('_CLOTH_PROXY') ||
        n.includes('PHAT')   ||
        n.includes('LOD1')   || n.includes('LOD2') || n.includes('LOD3') ||
        n.includes('_SHADOW') ||
        n.includes('_SOCKET') || n.includes('SOCKET_') || n.startsWith('SOCKET') ||
        n.endsWith('_ROOT')   || n.endsWith('_PIVOT')  || n.endsWith('_ATTACH')
      ) { node.visible = false; }
    });

    // Pass 3: hide tiny physics-primitive geometries (< 16 vertices)
    root.traverse(function(node) {
      if (!node.visible) return;
      if (!(node.isMesh || node.isSkinnedMesh)) return;
      var geo = node.geometry;
      if (!geo || !geo.attributes || !geo.attributes.position) return;
      if (geo.attributes.position.count < 16) node.visible = false;
    });

    // Passes 4-6 fix GLTF-specific skinning artefacts (sentinel -1 bone indices,
    // corrupt inverseBindMatrices, zero-weight vertices).  FBX files from UE
    // have clean skinning data — running these passes (especially skeleton.pose()
    // in Pass 5) against FBX breaks the bind pose.  Skip for FBX.
    if (format === 'fbx') { root.updateMatrixWorld(true); return; }

    // Pre-pass census: count raw sentinel + zero-weight verts BEFORE any repair.
    // Stored on root.userData for the diagnostic handler to read.
    var preCensus = { sentinel: 0, zeroWeight: 0, total: 0 };
    root.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var geo = node.geometry;
      if (!geo || !geo.attributes || !geo.attributes.skinIndex) return;
      var idxArr = geo.attributes.skinIndex.array;
      var wtArr  = geo.attributes.skinWeight ? geo.attributes.skinWeight.array : null;
      var numBones = node.skeleton.bones.length;
      var numVerts = geo.attributes.skinIndex.count;
      preCensus.total += numVerts;
      for (var vi = 0; vi < numVerts; vi++) {
        var b = vi * 4;
        if (idxArr[b] < 0 || idxArr[b] >= numBones || idxArr[b+1] < 0 || idxArr[b+1] >= numBones ||
            idxArr[b+2] < 0 || idxArr[b+2] >= numBones || idxArr[b+3] < 0 || idxArr[b+3] >= numBones) {
          preCensus.sentinel++;
        } else if (wtArr) {
          var ws = wtArr[b] + wtArr[b+1] + wtArr[b+2] + wtArr[b+3];
          if (ws < 0.0001) preCensus.zeroWeight++;
        }
      }
    });
    root.userData = root.userData || {};
    root.userData._preCensus = preCensus;
    console.log('[ThreeViewer] Pre-pass census:', preCensus);

    // Pass 4: Classify vertices, zero sentinel vertices, build per-mesh metadata.
    //
    // MetaHuman GLTF from UE emits 65535 (uint16 max = -1 sentinel) for "no
    // influence" slots in LOD-blend / cloth-proxy sections.  For any vertex that
    // has even ONE sentinel index we zero ALL FOUR influences (index + weight).
    //
    // Simultaneously we build two per-mesh arrays stored in usedBoneMeta:
    //   sentinelVerts  — flags (1/0) for every vertex that was zeroed this pass
    //   usedBoneFlags  — flags (1/0) for every bone index that appears in a
    //                    VALID vertex with nonzero weight.
    //
    // Pass 6 uses usedBoneFlags so that the nearest-bone search only considers
    // bones the mesh ACTUALLY uses for deformation (not control-rig bones, twist
    // helpers, or corrective deformers whose world positions may be arbitrary).
    var usedBoneMeta = new Map(); // SkinnedMesh → {sentinelVerts, usedBoneFlags}
    root.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var geo      = node.geometry;
      if (!geo || !geo.attributes) return;
      var skinIdx  = geo.attributes.skinIndex;
      if (!skinIdx) return;
      var skinWt   = geo.attributes.skinWeight;
      var numBones = node.skeleton.bones.length;
      var idxArr   = skinIdx.array;
      var wtArr    = skinWt ? skinWt.array : null;
      var numVerts = skinIdx.count;  // one entry per vertex (itemSize=4)

      var sentinelVerts = new Uint8Array(numVerts);
      var usedBoneFlags = new Uint8Array(numBones);
      var changed = false;

      for (var vi = 0; vi < numVerts; vi++) {
        var b = vi * 4;
        var hasSentinel = (idxArr[b]   < 0 || idxArr[b]   >= numBones ||
                           idxArr[b+1] < 0 || idxArr[b+1] >= numBones ||
                           idxArr[b+2] < 0 || idxArr[b+2] >= numBones ||
                           idxArr[b+3] < 0 || idxArr[b+3] >= numBones);
        if (hasSentinel) {
          // Zero ALL four — prevents residual root-bone weight from being
          // renormalised to 100%.  Pass 6 will reassign via nearest-bone.
          idxArr[b] = idxArr[b+1] = idxArr[b+2] = idxArr[b+3] = 0;
          if (wtArr) wtArr[b] = wtArr[b+1] = wtArr[b+2] = wtArr[b+3] = 0;
          sentinelVerts[vi] = 1;
          changed = true;
        } else if (wtArr) {
          // Valid vertex: record which deformation bones it actually uses.
          for (var ch = 0; ch < 4; ch++) {
            var bi = idxArr[b + ch];
            if (bi >= 0 && bi < numBones && wtArr[b + ch] > 0.001) {
              usedBoneFlags[bi] = 1;
            }
          }
        }
      }

      if (changed) {
        skinIdx.needsUpdate = true;
        if (wtArr) skinWt.needsUpdate = true;
      }
      usedBoneMeta.set(node, { sentinelVerts: sentinelVerts, usedBoneFlags: usedBoneFlags });
    });

    // Pass 5 REMOVED: boneInverse sanitization was replacing IBMs with identity,
    // which corrupted the skinning pipeline.  GLTFLoader already loads correct
    // boneInverses from the GLB accessor.  AttachedBindMode handles the rest.

    // Pass 6: vertex-neighbor weight copy for ALL zero-weight vertices.
    //
    // Previous approaches (v2.9.4–v2.9.7) searched for nearest BONES and
    // assigned single-bone or 4-bone weights.  All failed because:
    //   - boneInverse^-1 math is unreliable for MetaHuman's 870+ bones
    //   - bone world positions cluster at joints, not at mesh surfaces
    //   - 4-bone blending pulled in wrong-region bones
    //   - single-bone caused rigidity AND still picked wrong bones
    //
    // New approach: find the nearest vertex WITH VALID WEIGHTS and copy its
    // bone indices + weights.  This uses UE's own hand-painted skinning as
    // the source of truth.  A vertex at the fingertip with zero weight gets
    // the weights of its nearest properly-skinned neighbor — which is
    // guaranteed to be on the same finger, assigned to the correct finger
    // bone by UE's auto-skin or the artist's manual painting.
    //
    // This eliminates the bone-search problem entirely.  The only assumption
    // is that zero-weight vertices are spatially near valid vertices on the
    // same body part — which is always true for MetaHuman sentinel LOD/cloth
    // sections (they share the same mesh surface topology).

    root.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;

      var geo     = node.geometry;
      if (!geo || !geo.attributes) return;
      var skinIdx = geo.attributes.skinIndex;
      var skinWt  = geo.attributes.skinWeight;
      var posAttr = geo.attributes.position;
      if (!skinIdx || !skinWt || !posAttr) return;

      var idxArr   = skinIdx.array;
      var wtArr    = skinWt.array;
      var posArr   = posAttr.array;
      var numVerts = posAttr.count;

      // Build list of valid donor vertices (wSum > 0) with their positions.
      // Use a flat array for performance — MetaHuman meshes can have 100k+ verts.
      var donors = [];  // [{vi, x, y, z}]
      var broken = [];  // vertex indices with zero weight
      for (var vi = 0; vi < numVerts; vi++) {
        var w4   = vi * 4;
        var wSum = wtArr[w4] + wtArr[w4+1] + wtArr[w4+2] + wtArr[w4+3];
        if (wSum > 0.0001) {
          donors.push({ vi: vi, x: posArr[vi*3], y: posArr[vi*3+1], z: posArr[vi*3+2] });
        } else {
          broken.push(vi);
        }
      }

      if (broken.length === 0 || donors.length === 0) {
        usedBoneMeta.delete(node);
        return;
      }

      // For each broken vertex, find the nearest donor and copy its weights.
      var fixed = 0;
      for (var bi = 0; bi < broken.length; bi++) {
        var bvi = broken[bi];
        var vx  = posArr[bvi * 3];
        var vy  = posArr[bvi * 3 + 1];
        var vz  = posArr[bvi * 3 + 2];
        var w4  = bvi * 4;

        var nearDonor = -1;
        var nearD2    = Infinity;
        for (var di = 0; di < donors.length; di++) {
          var d  = donors[di];
          var dx = vx - d.x, dy = vy - d.y, dz = vz - d.z;
          var d2 = dx*dx + dy*dy + dz*dz;
          if (d2 < nearD2) { nearD2 = d2; nearDonor = d.vi; }
        }

        if (nearDonor >= 0) {
          var dw4 = nearDonor * 4;
          idxArr[w4]   = idxArr[dw4];
          idxArr[w4+1] = idxArr[dw4+1];
          idxArr[w4+2] = idxArr[dw4+2];
          idxArr[w4+3] = idxArr[dw4+3];
          wtArr[w4]    = wtArr[dw4];
          wtArr[w4+1]  = wtArr[dw4+1];
          wtArr[w4+2]  = wtArr[dw4+2];
          wtArr[w4+3]  = wtArr[dw4+3];
          fixed++;
        }
      }

      if (fixed > 0) {
        skinIdx.needsUpdate = true;
        skinWt.needsUpdate  = true;
        console.log('[ThreeViewer] Pass 6: copied neighbor weights for ' + fixed +
          ' zero-weight verts (' + donors.length + ' donors) in ' + (node.name || 'mesh'));
      }
      usedBoneMeta.delete(node);
    });

    // Pass 7: Weight renormalization.
    // UE's GLTF exporter stores skin weights as UNSIGNED_BYTE with
    // normalized=true.  The uint8 values SHOULD sum to 255 per vertex so
    // the GPU-visible floats sum to 1.0.  However, sentinel repair (Pass 4)
    // + neighbor copy (Pass 6) can leave vertices with partial weight sums
    // (e.g. 223/255 = 0.875).  The GPU shader multiplies each bone's
    // contribution by the weight, so a sub-unity sum pulls the vertex
    // toward the origin — the exact pattern seen in the vertex verification.
    // Fix: scale each vertex's weights so they sum to 255 (uint8) or 1.0 (float).
    var renormCount = 0;
    root.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var geo = node.geometry;
      if (!geo || !geo.attributes || !geo.attributes.skinWeight) return;
      var wtAttr  = geo.attributes.skinWeight;
      var wtArr   = wtAttr.array;
      var numVerts = wtAttr.count;
      var isNormalized = !!wtAttr.normalized;
      var targetSum = isNormalized ? (wtArr.BYTES_PER_ELEMENT === 1 ? 255 : 65535) : 1.0;
      var tolerance = isNormalized ? 2 : 0.005;
      var changed = false;

      for (var vi = 0; vi < numVerts; vi++) {
        var b = vi * 4;
        var sum = wtArr[b] + wtArr[b+1] + wtArr[b+2] + wtArr[b+3];
        if (sum < 0.0001) continue;
        if (Math.abs(sum - targetSum) <= tolerance) continue;

        var scale = targetSum / sum;
        if (isNormalized) {
          var scaled0 = Math.round(wtArr[b]   * scale);
          var scaled1 = Math.round(wtArr[b+1] * scale);
          var scaled2 = Math.round(wtArr[b+2] * scale);
          var scaled3 = Math.round(wtArr[b+3] * scale);
          var rSum = scaled0 + scaled1 + scaled2 + scaled3;
          var diff = targetSum - rSum;
          if (diff !== 0) {
            var maxCh = 0, maxVal = scaled0;
            if (scaled1 > maxVal) { maxCh = 1; maxVal = scaled1; }
            if (scaled2 > maxVal) { maxCh = 2; maxVal = scaled2; }
            if (scaled3 > maxVal) { maxCh = 3; }
            if (maxCh === 0) scaled0 += diff;
            else if (maxCh === 1) scaled1 += diff;
            else if (maxCh === 2) scaled2 += diff;
            else scaled3 += diff;
          }
          wtArr[b]   = Math.max(0, Math.min(targetSum, scaled0));
          wtArr[b+1] = Math.max(0, Math.min(targetSum, scaled1));
          wtArr[b+2] = Math.max(0, Math.min(targetSum, scaled2));
          wtArr[b+3] = Math.max(0, Math.min(targetSum, scaled3));
        } else {
          wtArr[b]   *= scale;
          wtArr[b+1] *= scale;
          wtArr[b+2] *= scale;
          wtArr[b+3] *= scale;
        }
        renormCount++;
        changed = true;
      }
      if (changed) {
        wtAttr.needsUpdate = true;
      }
    });
    if (renormCount > 0) {
      console.log('[ThreeViewer] Pass 7: renormalized weights for ' + renormCount + ' vertices');
    }
    root.userData._renormCount = renormCount;

    root.updateMatrixWorld(true);
  }

  /**
   * Compute a bounding box from the RAW (un-skinned) geometry of visible meshes.
   *
   * Using expandByObject on a SkinnedMesh before the scene is added calls
   * SkinnedMesh.computeBoundingBox() which applies bone transforms.  But at
   * this point the skeleton has never been updated (no render frame yet), so
   * bone matrices are uninitialised → the bounding box is degenerate (all at
   * origin or infinity) → autoFrameRoot positions the camera wrong.
   *
   * Instead we use each geometry's static boundingBox (the bind/T-pose extent)
   * transformed by the node's local matrix.  This is reliable at any point.
   */
  function visibleBoundsOf(root) {
    // Force local matrices to be current before we read them
    root.updateMatrixWorld(true);
    var box = new THREE.Box3();
    var tmpBox = new THREE.Box3();
    root.traverse(function(node) {
      if (!node.visible) return;
      if (!(node.isMesh || node.isSkinnedMesh)) return;
      var geo = node.geometry;
      if (!geo) return;
      if (!geo.boundingBox) {
        try { geo.computeBoundingBox(); } catch (e) { return; }
      }
      if (!geo.boundingBox || geo.boundingBox.isEmpty()) return;
      tmpBox.copy(geo.boundingBox).applyMatrix4(node.matrixWorld);
      box.union(tmpBox);
    });
    if (box.isEmpty()) {
      // Ultimate fallback — should rarely trigger
      try { box.setFromObject(root); } catch (e) {}
    }
    return box;
  }

  /**
   * Scale + centre + camera-frame the body mesh and store the transform so
   * subsequent layers align without moving the camera.
   *
   * The UE GLTF exporter already converts to metres (1 UE unit = 1 cm, and
   * the exporter divides by 100), so a freshly-exported character is ~1.8 m
   * tall in Three.js units with no extra scaling needed.
   * The size.y > 10 guard handles edge cases where a mesh was exported at raw
   * cm scale (size.y ≈ 180) and normalises it to ~1.75 m.
   */
  function autoFrameRoot(root) {
    // GLTFLoader already set bindMatrix = identity and boneInverses from the
    // GLB accessor.  Three.js AttachedBindMode manages bindMatrixInverse each
    // frame (= inverse(mesh.matrixWorld)), and the shader cancels out the
    // mesh world transform:  projection * view * matrixWorld * inverse(matrixWorld) * skinned.
    // So moving the root for visual framing is safe -- do NOT touch
    // boneInverses, bindMatrix, or call skeleton.pose() / calculateInverses().
    var box  = visibleBoundsOf(root);
    var size = box.getSize(new THREE.Vector3());
    if (!(size.y > 0)) size.set(0.5, 1.75, 0.5);

    var sc = 1;
    if (size.y > 10) {
      sc = 1.75 / size.y;
      root.scale.setScalar(sc);
      root.updateMatrixWorld(true);
      box  = visibleBoundsOf(root);
      size = box.getSize(new THREE.Vector3());
      if (!(size.y > 0)) size.set(0.5, 1.75, 0.5);
    }

    var centre = box.getCenter(new THREE.Vector3());

    charTransform = {
      scaleFactor : sc,
      cx          : centre.x,
      cy          : centre.y,
      cz          : centre.z,
      sizeY       : size.y
    };

    root.position.set(-centre.x, -centre.y + size.y * 0.5, -centre.z);
    root.updateMatrixWorld(true);

    var halfH = size.y * 0.55;
    var dist  = halfH / Math.tan((camera.fov * 0.5 * Math.PI) / 180) * 1.15;
    dist = Math.max(1.5, Math.min(dist, 8));
    camera.position.set(0, size.y * 0.42, dist);
    controls.target.set(0, size.y * 0.21, 0);
    controls.update();
  }

  /**
   * Apply the stored body transform to an additional layer.
   * Only position + scale -- no skinning modifications.
   */
  function applyStoredTransform(root) {
    if (!charTransform) { autoFrameRoot(root); return; }
    if (charTransform.scaleFactor !== 1) {
      root.scale.setScalar(charTransform.scaleFactor);
    }
    root.position.set(-charTransform.cx, -charTransform.cy + charTransform.sizeY * 0.5, -charTransform.cz);
    root.updateMatrixWorld(true);
  }

  var vanillaMode = false;

  // Camera-only framing: computes bounds and adjusts camera WITHOUT touching
  // the model's transform, boneInverses, or bindMatrix at all.
  function cameraOnlyFrame(root) {
    root.updateMatrixWorld(true);
    var box = visibleBoundsOf(root);
    var size = box.getSize(new THREE.Vector3());
    if (!(size.y > 0)) size.set(0.5, 1.75, 0.5);
    var centre = box.getCenter(new THREE.Vector3());

    charTransform = { scaleFactor: 1, cx: 0, cy: 0, cz: 0, sizeY: size.y };

    var halfH = size.y * 0.55;
    var dist = halfH / Math.tan((camera.fov * 0.5 * Math.PI) / 180) * 1.15;
    dist = Math.max(1.5, Math.min(dist, 8));
    camera.position.set(centre.x, centre.y + size.y * 0.1, centre.z + dist);
    controls.target.set(centre.x, centre.y, centre.z);
    controls.update();
  }

  // ── Deep Skinning Debug ───────────────────────────────────────────────
  var _debugFirstAnimFrame = true; // fires once after first anim frame

  function _mat4Str(m) {
    var e = m.elements;
    return '[' +
      e[0].toFixed(4) + ',' + e[4].toFixed(4) + ',' + e[8].toFixed(4) + ',' + e[12].toFixed(4) + ' | ' +
      e[1].toFixed(4) + ',' + e[5].toFixed(4) + ',' + e[9].toFixed(4) + ',' + e[13].toFixed(4) + ' | ' +
      e[2].toFixed(4) + ',' + e[6].toFixed(4) + ',' + e[10].toFixed(4) + ',' + e[14].toFixed(4) + ' | ' +
      e[3].toFixed(4) + ',' + e[7].toFixed(4) + ',' + e[11].toFixed(4) + ',' + e[15].toFixed(4) + ']';
  }
  function _vec3Str(v) { return '(' + v.x.toFixed(4) + ', ' + v.y.toFixed(4) + ', ' + v.z.toFixed(4) + ')'; }

  function _resolveBindMode(mode) {
    if (mode === 0 || mode === 'attached') return 'AttachedBindMode';
    if (mode === 1 || mode === 'detached') return 'DetachedBindMode';
    return 'unknown(' + mode + ')';
  }

  function _identityErr(m) {
    var e = m.elements, err = 0;
    for (var k = 0; k < 16; k++) {
      err += Math.abs(e[k] - ((k === 0 || k === 5 || k === 10 || k === 15) ? 1 : 0));
    }
    return err;
  }

  function _getNormalizedWeight(attr, offset) {
    var raw = attr.array[offset];
    if (!attr.normalized) return raw;
    if (attr.array.BYTES_PER_ELEMENT === 1) return raw / 255;
    if (attr.array.BYTES_PER_ELEMENT === 2) return raw / 65535;
    return raw;
  }

  function dumpSkinningState(label) {
    if (!characterRoot) return;
    characterRoot.updateMatrixWorld(true);
    var report = { label: label, meshes: [], hierarchy: [] };

    // 1. Scene hierarchy: show path from root to mesh and bones
    var depth = 0;
    characterRoot.traverse(function(node) {
      if (report.hierarchy.length < 30) {
        var tag = '';
        if (node.isSkinnedMesh) tag = ' [SkinnedMesh]';
        else if (node.isMesh) tag = ' [Mesh]';
        else if (node.isBone) tag = ' [Bone]';
        else tag = ' [' + node.type + ']';
        report.hierarchy.push({
          name: node.name || '(unnamed)',
          type: tag,
          pos: _vec3Str(node.position),
          scale: _vec3Str(node.scale),
          worldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(node.matrixWorld)),
          parentName: node.parent ? (node.parent.name || node.parent.type) : 'NONE'
        });
      }
    });

    // 2. Per SkinnedMesh: bindMatrix, bindMode, bone data
    characterRoot.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var skel = node.skeleton;
      var resolvedBindMode = _resolveBindMode(node.bindMode);
      var meshInfo = {
        name: node.name || '(unnamed)',
        vertexCount: node.geometry ? node.geometry.attributes.position.count : 0,
        boneCount: skel.bones.length,
        bindMode: resolvedBindMode,
        bindMatrix: _mat4Str(node.bindMatrix),
        bindMatrixInverse: _mat4Str(node.bindMatrixInverse),
        meshMatrixWorld: _mat4Str(node.matrixWorld),
        meshWorldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(node.matrixWorld)),
        keyBones: [],
        ibmIdentityCheck: { bad: 0, total: 0, worst: null, worstErr: 0 },
        fullSkinCheck: { bad: 0, total: 0, worst: null, worstErr: 0 }
      };

      var keyBoneNames = ['root', 'pelvis', 'spine_01', 'spine_02', 'spine_03', 'spine_04',
                          'spine_05', 'neck_01', 'neck_02', 'head',
                          'clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l',
                          'thigh_l', 'calf_l', 'foot_l'];
      var _tmp = new THREE.Matrix4();
      var _full = new THREE.Matrix4();

      var refProduct = null;
      var uniformBad = 0, uniformWorst = 0, uniformWorstName = '';
      for (var bi = 0; bi < skel.bones.length; bi++) {
        var bone = skel.bones[bi];
        if (!bone) continue;
        var isKey = keyBoneNames.indexOf(bone.name) >= 0;

        // Intermediate product (what Skeleton.update uploads)
        _tmp.multiplyMatrices(bone.matrixWorld, skel.boneInverses[bi]);
        var err = _identityErr(_tmp);

        // FULL shader transform: bindMatrixInverse * (boneWorld * IBM) * bindMatrix
        // In T-pose this MUST be identity regardless of root position
        _full.multiplyMatrices(node.bindMatrixInverse, _tmp);
        _full.multiply(node.bindMatrix);
        var fullErr = _identityErr(_full);

        meshInfo.ibmIdentityCheck.total++;
        if (err > 0.01) meshInfo.ibmIdentityCheck.bad++;
        if (err > meshInfo.ibmIdentityCheck.worstErr) {
          meshInfo.ibmIdentityCheck.worstErr = err;
          meshInfo.ibmIdentityCheck.worst = bone.name + '(idx=' + bi + ')';
        }

        meshInfo.fullSkinCheck.total++;
        if (fullErr > 0.01) meshInfo.fullSkinCheck.bad++;
        if (fullErr > meshInfo.fullSkinCheck.worstErr) {
          meshInfo.fullSkinCheck.worstErr = fullErr;
          meshInfo.fullSkinCheck.worst = bone.name + '(idx=' + bi + ')';
        }

        if (!refProduct) {
          refProduct = _tmp.clone();
        } else {
          var re = refProduct.elements;
          var e = _tmp.elements;
          var uniErr = 0;
          for (var k = 0; k < 16; k++) {
            uniErr += Math.abs(e[k] - re[k]);
          }
          if (uniErr > 0.01) uniformBad++;
          if (uniErr > uniformWorst) {
            uniformWorst = uniErr;
            uniformWorstName = bone.name + '(idx=' + bi + ')';
          }
        }

        if (isKey || bi < 3) {
          var boneWorldPos = new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld);
          var ibmInverted = skel.boneInverses[bi].clone().invert();
          var ibmBindPos = new THREE.Vector3().setFromMatrixPosition(ibmInverted);
          var fullTx = new THREE.Vector3(_full.elements[12], _full.elements[13], _full.elements[14]);
          meshInfo.keyBones.push({
            idx: bi,
            name: bone.name,
            localPos: _vec3Str(bone.position),
            worldPos: _vec3Str(boneWorldPos),
            ibmBindPos: _vec3Str(ibmBindPos),
            boneTimesIBM_err: err.toFixed(4),
            fullShaderErr: fullErr.toFixed(4),
            fullShaderTx: _vec3Str(fullTx),
            parentName: bone.parent ? bone.parent.name : 'NONE'
          });
        }
      }
      meshInfo.uniformityCheck = {
        nonUniform: uniformBad,
        total: skel.bones.length - 1,
        worstDeviation: uniformWorst,
        worstBone: uniformWorstName,
        refBone: skel.bones[0] ? skel.bones[0].name : 'bone_0'
      };

      // 3. Sample vertex weights — normalize for display if uint8/uint16
      var skinIdx = node.geometry.attributes.skinIndex;
      var skinWt = node.geometry.attributes.skinWeight;
      if (skinIdx && skinWt) {
        meshInfo.sampleVerts = [];
        meshInfo.weightFormat = {
          type: skinWt.array.constructor.name,
          normalized: !!skinWt.normalized,
          bytesPerElement: skinWt.array.BYTES_PER_ELEMENT || 4
        };
        var numSamples = Math.min(5, skinIdx.count);
        for (var vi = 0; vi < numSamples; vi++) {
          var b = vi * 4;
          var w0 = _getNormalizedWeight(skinWt, b);
          var w1 = _getNormalizedWeight(skinWt, b + 1);
          var w2 = _getNormalizedWeight(skinWt, b + 2);
          var w3 = _getNormalizedWeight(skinWt, b + 3);
          meshInfo.sampleVerts.push({
            vi: vi,
            indices: [skinIdx.array[b], skinIdx.array[b+1], skinIdx.array[b+2], skinIdx.array[b+3]],
            weights: [w0.toFixed(4), w1.toFixed(4), w2.toFixed(4), w3.toFixed(4)],
            weightSum: (w0 + w1 + w2 + w3).toFixed(4),
            boneNames: [
              skel.bones[skinIdx.array[b]] ? skel.bones[skinIdx.array[b]].name : '??',
              skel.bones[skinIdx.array[b+1]] ? skel.bones[skinIdx.array[b+1]].name : '??',
              skel.bones[skinIdx.array[b+2]] ? skel.bones[skinIdx.array[b+2]].name : '??',
              skel.bones[skinIdx.array[b+3]] ? skel.bones[skinIdx.array[b+3]].name : '??'
            ]
          });
        }
      }

      report.meshes.push(meshInfo);
    });

    // 4. CPU-side vertex position verification — compute skinned positions
    // for sample vertices using the FULL pipeline and compare against
    // their geometry (bind-pose) positions.
    report.vertexVerification = _verifyVertexPositions(characterRoot);

    // 5. Summary verdict
    var allFullOk = true;
    report.meshes.forEach(function(m) {
      if (m.fullSkinCheck.bad > 0) allFullOk = false;
    });
    var vtxOk = report.vertexVerification && report.vertexVerification.maxError < 0.05;
    report.verdict = {
      fullSkinTransformOk: allFullOk,
      vertexPositionOk: vtxOk,
      summary: allFullOk && vtxOk ? 'PASS — skinning pipeline is correct'
             : !allFullOk && vtxOk ? 'WARN — bone transforms deviate but vertices land correctly'
             : allFullOk && !vtxOk ? 'FAIL — bone transforms ok but vertices displaced'
             : 'FAIL — both bone transforms and vertex positions are wrong'
    };

    console.log('[SKINNING-DEBUG ' + label + ']', JSON.stringify(report, null, 2));
    parent.postMessage({ type: 'SKINNING_DEBUG', report: report }, '*');
  }

  function dumpSlotSkinningState(label) {
    var slotIds = Object.keys(characters);
    if (slotIds.length === 0) {
      parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: label, note: 'No multi-slot characters loaded', slots: [] } }, '*');
      return;
    }

    var slotReports = [];
    slotIds.forEach(function(sid) {
      var ch = characters[sid];
      if (!ch || !ch.root) return;
      ch.root.updateMatrixWorld(true);

      var slotReport = {
        slotId: parseInt(sid, 10),
        playing: ch.playing,
        animQueueLength: ch.animQueue.length,
        animNames: ch.animQueue.map(function(aid) { return ch.animations[aid] ? ch.animations[aid].name : aid; }),
        mixerTime: ch.mixer ? ch.mixer.time : null,
        meshes: [],
        hierarchy: [],
        rootPosition: _vec3Str(ch.root.position),
        rootScale: _vec3Str(ch.root.scale),
      };

      // Hierarchy (first 20 nodes)
      ch.root.traverse(function(node) {
        if (slotReport.hierarchy.length < 20) {
          var tag = node.isSkinnedMesh ? ' [SkinnedMesh]' : node.isMesh ? ' [Mesh]' : node.isBone ? ' [Bone]' : ' [' + node.type + ']';
          slotReport.hierarchy.push({
            name: node.name || '(unnamed)',
            type: tag,
            pos: _vec3Str(node.position),
            worldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(node.matrixWorld)),
          });
        }
      });

      // Per SkinnedMesh diagnostics
      ch.root.traverse(function(node) {
        if (!node.isSkinnedMesh || !node.skeleton) return;
        var skel = node.skeleton;
        var resolvedBindMode = _resolveBindMode(node.bindMode);
        var _full = new THREE.Matrix4();
        var _tmp = new THREE.Matrix4();
        var meshInfo = {
          name: node.name || '(unnamed)',
          vertexCount: node.geometry ? node.geometry.attributes.position.count : 0,
          boneCount: skel.bones.length,
          bindMode: resolvedBindMode,
          meshWorldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(node.matrixWorld)),
          fullSkinCheck: { bad: 0, total: 0, worst: null, worstErr: 0 },
          keyBones: [],
        };

        var keyBoneNames = ['root', 'pelvis', 'spine_01', 'head', 'hand_l', 'foot_l'];
        for (var bi = 0; bi < skel.bones.length; bi++) {
          var bone = skel.bones[bi];
          if (!bone) continue;
          _tmp.multiplyMatrices(bone.matrixWorld, skel.boneInverses[bi]);
          _full.multiplyMatrices(node.bindMatrixInverse, _tmp);
          _full.multiply(node.bindMatrix);
          var fullErr = _identityErr(_full);
          meshInfo.fullSkinCheck.total++;
          if (fullErr > 0.01) meshInfo.fullSkinCheck.bad++;
          if (fullErr > meshInfo.fullSkinCheck.worstErr) {
            meshInfo.fullSkinCheck.worstErr = fullErr;
            meshInfo.fullSkinCheck.worst = bone.name + '(idx=' + bi + ')';
          }
          if (keyBoneNames.indexOf(bone.name) >= 0) {
            meshInfo.keyBones.push({
              idx: bi, name: bone.name,
              worldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld)),
              fullShaderErr: fullErr.toFixed(4),
            });
          }
        }

        // Sample vertex weights
        var skinIdx = node.geometry.attributes.skinIndex;
        var skinWt = node.geometry.attributes.skinWeight;
        if (skinIdx && skinWt) {
          meshInfo.weightFormat = { type: skinWt.array.constructor.name, normalized: !!skinWt.normalized };
          meshInfo.sampleVerts = [];
          var numSamples = Math.min(3, skinIdx.count);
          for (var vi = 0; vi < numSamples; vi++) {
            var b = vi * 4;
            var w0 = _getNormalizedWeight(skinWt, b);
            var w1 = _getNormalizedWeight(skinWt, b + 1);
            var w2 = _getNormalizedWeight(skinWt, b + 2);
            var w3 = _getNormalizedWeight(skinWt, b + 3);
            meshInfo.sampleVerts.push({
              vi: vi,
              weights: [w0.toFixed(4), w1.toFixed(4), w2.toFixed(4), w3.toFixed(4)],
              weightSum: (w0 + w1 + w2 + w3).toFixed(4),
            });
          }
        }

        slotReport.meshes.push(meshInfo);
      });

      // Vertex verification
      slotReport.vertexVerification = _verifyVertexPositions(ch.root, ch.playing);

      // Per-slot verdict
      var allOk = true;
      slotReport.meshes.forEach(function(m) { if (m.fullSkinCheck.bad > 0) allOk = false; });
      var vtxOk = slotReport.vertexVerification && slotReport.vertexVerification.maxError < 0.05;
      slotReport.verdict = {
        fullSkinTransformOk: allOk,
        vertexPositionOk: vtxOk,
        summary: allOk && vtxOk ? 'PASS' : allOk && !vtxOk ? 'FAIL — vertices displaced' : !allOk && vtxOk ? 'WARN — bone deviate' : 'FAIL'
      };

      slotReports.push(slotReport);
    });

    var fullReport = {
      label: label,
      isMultiSlot: true,
      slotCount: slotReports.length,
      slots: slotReports,
    };
    console.log('[SKINNING-DEBUG slots ' + label + ']', JSON.stringify(fullReport, null, 2));
    parent.postMessage({ type: 'SKINNING_DEBUG', report: fullReport }, '*');
  }

  function _verifyVertexPositions(root, animated) {
    var results = [];
    var maxError = 0;
    var SAMPLE_COUNT = 10;
    root.traverse(function(node) {
      if (!node.isSkinnedMesh || !node.skeleton) return;
      var geo = node.geometry;
      var posAttr = geo.attributes.position;
      var idxAttr = geo.attributes.skinIndex;
      var wtAttr  = geo.attributes.skinWeight;
      if (!posAttr || !idxAttr || !wtAttr) return;
      var skel = node.skeleton;
      var numVerts = posAttr.count;
      var step = Math.max(1, Math.floor(numVerts / SAMPLE_COUNT));
      var _boneMat = new THREE.Matrix4();

      for (var si = 0; si < SAMPLE_COUNT && si * step < numVerts; si++) {
        var vi = si * step;
        var lx = posAttr.getX(vi), ly = posAttr.getY(vi), lz = posAttr.getZ(vi);

        var wSum = 0;
        for (var wc = 0; wc < 4; wc++) {
          wSum += _getNormalizedWeight(wtAttr, vi * 4 + wc);
        }

        var sx = 0, sy = 0, sz = 0;
        for (var ch = 0; ch < 4; ch++) {
          var bIdx = idxAttr.array[vi * 4 + ch];
          var w = _getNormalizedWeight(wtAttr, vi * 4 + ch);
          if (w < 0.0001 || bIdx >= skel.bones.length) continue;
          _boneMat.multiplyMatrices(skel.bones[bIdx].matrixWorld, skel.boneInverses[bIdx]);
          var bx = node.bindMatrix.elements[0]*lx + node.bindMatrix.elements[4]*ly + node.bindMatrix.elements[8]*lz + node.bindMatrix.elements[12];
          var by = node.bindMatrix.elements[1]*lx + node.bindMatrix.elements[5]*ly + node.bindMatrix.elements[9]*lz + node.bindMatrix.elements[13];
          var bz = node.bindMatrix.elements[2]*lx + node.bindMatrix.elements[6]*ly + node.bindMatrix.elements[10]*lz + node.bindMatrix.elements[14];
          var be = _boneMat.elements;
          var tx = be[0]*bx + be[4]*by + be[8]*bz + be[12];
          var ty = be[1]*bx + be[5]*by + be[9]*bz + be[13];
          var tz = be[2]*bx + be[6]*by + be[10]*bz + be[14];
          sx += tx * w; sy += ty * w; sz += tz * w;
        }
        var bie = node.bindMatrixInverse.elements;
        var fx = bie[0]*sx + bie[4]*sy + bie[8]*sz + bie[12];
        var fy = bie[1]*sx + bie[5]*sy + bie[9]*sz + bie[13];
        var fz = bie[2]*sx + bie[6]*sy + bie[10]*sz + bie[14];
        var dx = fx - lx, dy = fy - ly, dz = fz - lz;
        var err = Math.sqrt(dx*dx + dy*dy + dz*dz);
        if (!animated && err > maxError) maxError = err;
        var boneName = skel.bones[idxAttr.array[vi*4]] ? skel.bones[idxAttr.array[vi*4]].name : '?';
        var entry = {
          mesh: node.name || '(mesh)',
          vi: vi,
          bone: boneName,
          expected: '(' + lx.toFixed(4) + ', ' + ly.toFixed(4) + ', ' + lz.toFixed(4) + ')',
          actual: '(' + fx.toFixed(4) + ', ' + fy.toFixed(4) + ', ' + fz.toFixed(4) + ')',
          error: err.toFixed(6),
          weightSum: wSum.toFixed(4),
          pass: animated ? null : err < 0.05
        };
        if (!animated && err >= 0.05) {
          var boneIndices = [];
          var boneWeights = [];
          var boneNames = [];
          for (var dc = 0; dc < 4; dc++) {
            var di = idxAttr.array[vi * 4 + dc];
            boneIndices.push(di);
            boneWeights.push(_getNormalizedWeight(wtAttr, vi * 4 + dc).toFixed(4));
            boneNames.push(skel.bones[di] ? skel.bones[di].name : '??');
          }
          entry.debugIndices = boneIndices;
          entry.debugWeights = boneWeights;
          entry.debugBoneNames = boneNames;
        }
        results.push(entry);
      }
    });
    return {
      verts: results,
      maxError: maxError,
      allPass: animated ? null : maxError < 0.05,
      animated: !!animated
    };
  }

  function dumpAnimFirstFrame() {
    if (!characterRoot || !masterSkeleton) return;
    characterRoot.updateMatrixWorld(true);
    var skel = masterSkeleton;
    var _tmp = new THREE.Matrix4();
    var _full = new THREE.Matrix4();
    var bones = [];
    var keyBoneNames = ['root', 'pelvis', 'spine_01', 'spine_04', 'head',
                        'clavicle_l', 'upperarm_l', 'hand_l', 'thigh_l', 'foot_l'];

    // Find the SkinnedMesh to read bindMatrix/bindMatrixInverse
    var skinMesh = null;
    characterRoot.traverse(function(n) {
      if (!skinMesh && n.isSkinnedMesh && n.skeleton === skel) skinMesh = n;
    });

    for (var bi = 0; bi < skel.bones.length; bi++) {
      var bone = skel.bones[bi];
      if (!bone) continue;
      if (keyBoneNames.indexOf(bone.name) < 0 && bi > 2) continue;

      // Intermediate product (what gets uploaded as boneMatrix)
      _tmp.multiplyMatrices(bone.matrixWorld, skel.boneInverses[bi]);
      var err = _identityErr(_tmp);
      var e = _tmp.elements;
      var translation = new THREE.Vector3(e[12], e[13], e[14]);

      // Full shader transform (includes bindMatrixInverse compensation)
      var fullErr = err;
      var fullTxStr = _vec3Str(translation);
      if (skinMesh) {
        _full.multiplyMatrices(skinMesh.bindMatrixInverse, _tmp);
        _full.multiply(skinMesh.bindMatrix);
        fullErr = _identityErr(_full);
        fullTxStr = _vec3Str(new THREE.Vector3(_full.elements[12], _full.elements[13], _full.elements[14]));
      }

      var saved = bindPoseStore[bone.name];
      bones.push({
        name: bone.name,
        idx: bi,
        localPos: _vec3Str(bone.position),
        bindPos: saved ? _vec3Str(saved.pos) : 'n/a',
        worldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld)),
        rawErr: err.toFixed(4),
        err: fullErr.toFixed(4),
        skinTranslation: fullTxStr,
        skinTranslationMag: new THREE.Vector3(_full ? _full.elements[12] : e[12],
          _full ? _full.elements[13] : e[13], _full ? _full.elements[14] : e[14]).length().toFixed(4)
      });
    }

    var vtxCheck = _verifyVertexPositions(characterRoot, true);
    var report = {
      label: 'first-anim-frame',
      bones: bones,
      vertexVerification: vtxCheck,
      note: 'err = full shader transform deviation (accounts for bindMatrixInverse). rawErr = intermediate bone*IBM only. Vertex positions are displaced from bind-pose because animation is active — this is expected.'
    };
    console.log('[SKINNING-DEBUG first-anim-frame]', JSON.stringify(report, null, 2));
    parent.postMessage({ type: 'SKINNING_DEBUG', report: report }, '*');
  }

  function dumpSlotAnimFirstFrame() {
    var slotIds = Object.keys(characters);
    if (slotIds.length === 0) return;
    var keyBoneNames = ['root', 'pelvis', 'spine_01', 'head', 'hand_l', 'foot_l'];
    var slotReports = [];

    slotIds.forEach(function(sid) {
      var ch = characters[sid];
      if (!ch || !ch.root) return;
      ch.root.updateMatrixWorld(true);

      var skinMesh = null;
      var skel = null;
      ch.root.traverse(function(n) {
        if (!skinMesh && n.isSkinnedMesh && n.skeleton) { skinMesh = n; skel = n.skeleton; }
      });
      if (!skel) { slotReports.push({ slotId: sid, note: 'no skeleton found' }); return; }

      var _tmp = new THREE.Matrix4();
      var _full = new THREE.Matrix4();
      var bones = [];
      for (var bi = 0; bi < skel.bones.length; bi++) {
        var bone = skel.bones[bi];
        if (!bone) continue;
        if (keyBoneNames.indexOf(bone.name) < 0 && bi > 2) continue;
        _tmp.multiplyMatrices(bone.matrixWorld, skel.boneInverses[bi]);
        var err = _identityErr(_tmp);
        if (skinMesh) {
          _full.multiplyMatrices(skinMesh.bindMatrixInverse, _tmp);
          _full.multiply(skinMesh.bindMatrix);
          err = _identityErr(_full);
        }
        bones.push({ name: bone.name, idx: bi, worldPos: _vec3Str(new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld)), err: err.toFixed(4) });
      }

      var vtxCheck = _verifyVertexPositions(ch.root, true);
      var activeAnims = [];
      if (ch.mixer) {
        ch.animQueue.forEach(function(aid) {
          var anim = ch.animations[aid];
          if (!anim || !anim.action) return;
          var a = anim.action;
          activeAnims.push({ id: aid, name: anim.name || aid, time: a.time.toFixed(3), weight: a.getEffectiveWeight().toFixed(2), enabled: a.enabled, duration: anim.clip.duration.toFixed(3) });
        });
      }

      slotReports.push({
        slotId: sid,
        mixerTime: ch.mixer ? ch.mixer.time.toFixed(3) : 'n/a',
        rootPos: _vec3Str(ch.root.position),
        activeAnims: activeAnims,
        keyBones: bones,
        vertexVerification: vtxCheck,
      });
    });

    var report = {
      label: 'first-anim-frame',
      isMultiSlot: true,
      slotCount: slotReports.length,
      globalTime: currentTime.toFixed(3),
      slots: slotReports,
      note: 'Vertex displacement from bind-pose is expected during animation.'
    };
    console.log('[SKINNING-DEBUG slots first-anim-frame]', JSON.stringify(report, null, 2));
    parent.postMessage({ type: 'SKINNING_DEBUG', report: report }, '*');
  }

  // ── Root bone velocity clamp — prevents visible teleport at stitch boundaries ──
  // At a clip transition frame the mixer can evaluate the outgoing clip's last
  // keyframe value and then immediately jump to the incoming clip's first value.
  // Even after _alignRootTrack offsets the data, sub-frame timing and
  // interpolation rounding can leave a multi-centimetre gap in a single render
  // frame.  We cap the root bone's per-frame movement so any residual stitch
  // offset is absorbed over 2-4 frames as a smooth slide instead of a pop.
  var MAX_ROOT_SHIFT = 0.08; // metres per frame (~4.8 m/s at 60fps — covers any authored run speed)
  var _prevRootBonePos = {};  // { slotId|'single': {x,y,z} }
  var _rootBoneCache = {};    // { slotId|'single': THREE.Bone }

  function _findRootBone(root) {
    var found = null;
    root.traverse(function(n) { if (!found && n.isBone && n.name === 'root') found = n; });
    return found;
  }

  function _clampRootBone(key, bone) {
    var pos = bone.position;
    var prev = _prevRootBonePos[key];
    if (prev) {
      var dx = pos.x - prev.x;
      var dz = pos.z - prev.z;
      var dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > MAX_ROOT_SHIFT) {
        var s = MAX_ROOT_SHIFT / dist;
        pos.x = prev.x + dx * s;
        pos.z = prev.z + dz * s;
      }
    }
    _prevRootBonePos[key] = { x: pos.x, y: pos.y, z: pos.z };
  }

  function clampAllRootBones() {
    // Multi-slot characters
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      if (!ch.root) return;
      if (!_rootBoneCache[sid]) _rootBoneCache[sid] = _findRootBone(ch.root);
      var bone = _rootBoneCache[sid];
      if (bone) _clampRootBone(sid, bone);
    });
    // Single-character
    if (characterRoot) {
      if (!_rootBoneCache['single']) _rootBoneCache['single'] = _findRootBone(characterRoot);
      var bone = _rootBoneCache['single'];
      if (bone) _clampRootBone('single', bone);
    }
  }

  function resetRootBoneClamp() {
    _prevRootBonePos = {};
    _rootBoneHistory = {};
    _slotRootYPin = {};
    resetStitchSnapshots();
  }

  // ── Root bone XYZ-pin safeguard ──────────────────────────────────────────
  // After mixer.update(), force each root bone's position to the authored
  // first-frame XYZ of the currently active clip. Prevents cumulative drift
  // in ALL axes — critical for sitting/station animations where the character
  // should stay exactly where they started for each clip.
  var _slotRootYPin = {};  // { slotId: { ref:{x,y,z}, clipBoundaries:[], clipRefs:[{x,y,z}] } }

  function _pinRootBone(sid) {
    var pin = _slotRootYPin[sid];
    if (!pin) return;
    var bone = _rootBoneCache[sid];
    if (!bone) return;
    var ref = pin.ref || { x: 0, y: pin.refY || 0, z: 0 };
    if (pin.clipBoundaries && pin.clipRefs) {
      for (var i = pin.clipBoundaries.length - 1; i >= 0; i--) {
        if (currentTime >= pin.clipBoundaries[i] - 0.01) { ref = pin.clipRefs[i]; break; }
      }
    }
    if (Math.abs(bone.position.x - ref.x) > 0.0005) bone.position.x = ref.x;
    if (Math.abs(bone.position.y - ref.y) > 0.0005) bone.position.y = ref.y;
    if (Math.abs(bone.position.z - ref.z) > 0.0005) bone.position.z = ref.z;
  }

  function pinAllRootBones() {
    Object.keys(characters).forEach(function(sid) {
      if (!_rootBoneCache[sid] && characters[sid] && characters[sid].root)
        _rootBoneCache[sid] = _findRootBone(characters[sid].root);
      _pinRootBone(sid);
    });
    if (characterRoot && _slotRootYPin['single']) {
      if (!_rootBoneCache['single']) _rootBoneCache['single'] = _findRootBone(characterRoot);
      _pinRootBone('single');
    }
  }

  // Backwards compat alias
  var pinAllRootBonesY = pinAllRootBones;

  // ── Stitch skeleton freeze ─────────────────────────────────────────────
  // At each clip boundary, snapshot the ENTIRE skeleton pose (all bones).
  // For STITCH_FREEZE_SEC after the boundary, blend from the frozen pose
  // toward the live animation pose using a smooth ease-in curve.
  // This ensures zero visible pop/slide at stitch points regardless of
  // pose mismatches between adjacent clips.
  var STITCH_FREEZE_SEC = 0.35;
  var _stitchSnapshots = {};   // { slotId: { time, bones: { boneName: {x,y,z,qx,qy,qz,qw} } } }

  function _captureSkeletonPose(root) {
    var pose = {};
    root.traverse(function(n) {
      if (!n.isBone) return;
      pose[n.name] = {
        x: n.position.x, y: n.position.y, z: n.position.z,
        qx: n.quaternion.x, qy: n.quaternion.y, qz: n.quaternion.z, qw: n.quaternion.w
      };
    });
    return pose;
  }

  function _snapshotSkeletonForSlot(sid, root) {
    _stitchSnapshots[sid] = { time: currentTime, bones: _captureSkeletonPose(root) };
  }

  function _applyStitchFreeze(sid, root) {
    var snap = _stitchSnapshots[sid];
    if (!snap) return;
    var elapsed = currentTime - snap.time;
    if (elapsed < 0 || elapsed > STITCH_FREEZE_SEC) {
      delete _stitchSnapshots[sid];
      return;
    }
    var t = elapsed / STITCH_FREEZE_SEC;
    var alpha = t * t * (3 - 2 * t); // smoothstep: 0→1
    root.traverse(function(n) {
      if (!n.isBone) return;
      var saved = snap.bones[n.name];
      if (!saved) return;
      n.position.x = saved.x + (n.position.x - saved.x) * alpha;
      n.position.y = saved.y + (n.position.y - saved.y) * alpha;
      n.position.z = saved.z + (n.position.z - saved.z) * alpha;
      n.quaternion.x = saved.qx + (n.quaternion.x - saved.qx) * alpha;
      n.quaternion.y = saved.qy + (n.quaternion.y - saved.qy) * alpha;
      n.quaternion.z = saved.qz + (n.quaternion.z - saved.qz) * alpha;
      n.quaternion.w = saved.qw + (n.quaternion.w - saved.qw) * alpha;
      n.quaternion.normalize();
    });
  }

  function applyStitchFreezeAll() {
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      if (ch && ch.root) _applyStitchFreeze(sid, ch.root);
    });
    if (characterRoot && _stitchSnapshots['single']) {
      _applyStitchFreeze('single', characterRoot);
    }
  }

  function resetStitchSnapshots() {
    _stitchSnapshots = {};
  }

  // ── Stitch Frame Recorder ───────────────────────────────────────────
  // Captures root + pelvis bone positions EVERY frame within ±0.4s of each
  // clip boundary. Dumps the full timeline to the SKINNING_DEBUG panel when
  // a boundary is crossed, so we get a frame-by-frame picture of what the
  // skeleton is doing across each stitch point.
  var _stitchRecorder = {};  // { "slotId:boundaryIdx": { frames:[], dumped:bool } }
  var STITCH_RECORD_WINDOW = 0.4;

  function _findPelvisBone(root) {
    var found = null;
    root.traverse(function(n) { if (!found && n.isBone && n.name === 'pelvis') found = n; });
    return found;
  }
  var _pelvisBoneCache = {};

  function stitchRecorderCapture() {
    Object.keys(_slotClipBoundaries).forEach(function(sid) {
      var bounds = _slotClipBoundaries[sid];
      if (!bounds) return;
      var rootBone = _rootBoneCache[sid];
      if (!rootBone) return;
      if (!_pelvisBoneCache[sid]) {
        var chRoot = (sid === 'single') ? characterRoot : (characters[sid] ? characters[sid].root : null);
        if (chRoot) _pelvisBoneCache[sid] = _findPelvisBone(chRoot);
      }
      var pelvis = _pelvisBoneCache[sid];
      var activeIdx = _slotActiveClipIdx[sid];

      for (var bi = 0; bi < bounds.length; bi++) {
        var bt = bounds[bi].time;
        if (Math.abs(currentTime - bt) > STITCH_RECORD_WINDOW) continue;
        var key = sid + ':' + bi;
        if (!_stitchRecorder[key]) _stitchRecorder[key] = { frames: [], dumped: false, boundary: bt, slotId: sid, fromClip: bi, toClip: bi + 1 };
        if (_stitchRecorder[key].dumped) continue;
        _stitchRecorder[key].frames.push({
          t: currentTime,
          dt: (currentTime - bt),
          clipIdx: activeIdx,
          rootX: rootBone.position.x,
          rootY: rootBone.position.y,
          rootZ: rootBone.position.z,
          pelvisX: pelvis ? pelvis.position.x : null,
          pelvisY: pelvis ? pelvis.position.y : null,
          pelvisZ: pelvis ? pelvis.position.z : null,
        });
      }
    });
  }

  function stitchRecorderDump() {
    Object.keys(_stitchRecorder).forEach(function(key) {
      var rec = _stitchRecorder[key];
      if (rec.dumped) return;
      if (currentTime <= rec.boundary + 0.05) return;
      rec.dumped = true;
      var lines = [
        'Slot ' + rec.slotId + ' — boundary at ' + rec.boundary.toFixed(3) + 's (clip ' + rec.fromClip + '→' + rec.toClip + ')',
        'Frames captured: ' + rec.frames.length,
        '',
        'dt(s)     | clipIdx | root XYZ                        | pelvis XYZ'
      ];
      rec.frames.forEach(function(f) {
        var rStr = '(' + f.rootX.toFixed(4) + ', ' + f.rootY.toFixed(4) + ', ' + f.rootZ.toFixed(4) + ')';
        var pStr = f.pelvisX != null ? '(' + f.pelvisX.toFixed(4) + ', ' + f.pelvisY.toFixed(4) + ', ' + f.pelvisZ.toFixed(4) + ')' : 'n/a';
        lines.push(
          (f.dt >= 0 ? '+' : '') + f.dt.toFixed(4) +
          ' | clip ' + f.clipIdx +
          '   | ' + rStr +
          ' | ' + pStr
        );
      });
      parent.postMessage({ type: 'SKINNING_DEBUG', report: {
        label: 'stitch-timeline',
        title: 'Stitch Timeline: Slot ' + rec.slotId + ' at ' + rec.boundary.toFixed(3) + 's',
        lines: lines
      }}, '*');
    });
  }

  function stitchRecorderReset() {
    _stitchRecorder = {};
    _pelvisBoneCache = {};
  }

  // Transition boundary tracking and weight management
  var _slotClipBoundaries = {};  // { slotId: [{time, fromIdx, toIdx, animId}] }
  var _lastBoundaryIdx = {};     // { slotId: lastCrossedIndex }
  var _slotActiveClipIdx = {};   // { slotId: currently-active clip index }

  var STITCH_BLEND_SEC = 0.15; // 150ms cross-fade at each stitch point

  // Advance to the next clip with a short cross-fade so ALL bones
  // (pelvis, spine, limbs — not just root) interpolate smoothly.
  function _advanceClip(slotId, fromIdx, toIdx) {
    var ch, queue, anims, slotMixer;
    if (slotId === 'single') {
      queue = animQueue;
      anims = animations;
      slotMixer = mixer;
    } else {
      ch = characters[slotId];
      if (!ch) return;
      queue = ch.animQueue || [];
      anims = ch.animations || {};
      slotMixer = ch.mixer;
    }

    var bone = _rootBoneCache[slotId];
    var prePos = bone ? { x: bone.position.x, y: bone.position.y, z: bone.position.z } : null;

    var prevAction = null;
    if (fromIdx >= 0 && fromIdx < queue.length) {
      var prev = anims[queue[fromIdx]];
      if (prev && prev.action) prevAction = prev.action;
    }

    var nextAction = null;
    if (toIdx >= 0 && toIdx < queue.length) {
      var next = anims[queue[toIdx]];
      if (next && next.action) {
        next.action.reset();
        next.action.weight = 1;
        next.action.time = 0;
        next.action.enabled = true;
        next.action.clampWhenFinished = true;
        next.action.setLoop(THREE.LoopOnce, 1);
        next.action.play();
        nextAction = next.action;
      }
    }

    // Snapshot the full skeleton pose BEFORE the crossfade starts
    var snapRoot = (slotId === 'single') ? characterRoot : (ch ? ch.root : null);
    if (snapRoot) _snapshotSkeletonForSlot(slotId, snapRoot);

    if (prevAction && nextAction) {
      prevAction.crossFadeTo(nextAction, STITCH_BLEND_SEC, false);
    } else if (prevAction) {
      prevAction.enabled = false;
      prevAction.setEffectiveWeight(0);
      prevAction.stop();
    }

    _slotActiveClipIdx[slotId] = toIdx;

    var postPos = bone ? '(' + bone.position.x.toFixed(4) + ',' + bone.position.y.toFixed(4) + ',' + bone.position.z.toFixed(4) + ')' : 'n/a';
    var prePosStr = prePos ? '(' + prePos.x.toFixed(4) + ',' + prePos.y.toFixed(4) + ',' + prePos.z.toFixed(4) + ')' : 'n/a';
    var dxyz = (bone && prePos) ? 'dx=' + (bone.position.x - prePos.x).toFixed(6) + ' dy=' + (bone.position.y - prePos.y).toFixed(6) + ' dz=' + (bone.position.z - prePos.z).toFixed(6) : '';
    console.log('[CLIP-ADVANCE] Slot ' + slotId + ' clip ' + fromIdx + '→' + toIdx +
      ' at t=' + currentTime.toFixed(3) + ' BLEND=' + STITCH_BLEND_SEC + 's' +
      ' pre=' + prePosStr + ' post=' + postPos + ' ' + dxyz);
  }

  function buildClipBoundaries() {
    _slotClipBoundaries = {};
    _lastBoundaryIdx = {};
    // Multi-slot characters
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      var boundaries = [];
      var cumTime = 0;
      (ch.animQueue || []).forEach(function(aid, idx) {
        if (!ch.animations[aid]) return;
        cumTime += ch.animations[aid].clip.duration;
        boundaries.push({ time: cumTime, fromIdx: idx, toIdx: idx + 1, animId: aid });
      });
      _slotClipBoundaries[sid] = boundaries;
      _lastBoundaryIdx[sid] = -1;
    });
    // Single-character path
    if (animQueue && animQueue.length > 0) {
      var boundaries = [];
      var cumTime = 0;
      animQueue.forEach(function(aid, idx) {
        if (!animations[aid]) return;
        cumTime += animations[aid].clip.duration;
        boundaries.push({ time: cumTime, fromIdx: idx, toIdx: idx + 1, animId: aid });
      });
      _slotClipBoundaries['single'] = boundaries;
      _lastBoundaryIdx['single'] = -1;
    }
  }

  // Extract root bone track start/end {x,y,z} from raw keyframe data
  function _getRootTrackStartEnd(clip) {
    for (var i = 0; i < clip.tracks.length; i++) {
      var t = clip.tracks[i];
      var parts = t.name.split('.');
      if (parts[parts.length - 1] !== 'position') continue;
      var segs = parts[0].split('/');
      if (segs[segs.length - 1] === 'root' && t.values.length >= 6) {
        var li = t.values.length - 3;
        return {
          start: { x: t.values[0], y: t.values[1], z: t.values[2] },
          end:   { x: t.values[li], y: t.values[li + 1], z: t.values[li + 2] },
          frames: Math.floor(t.values.length / 3),
        };
      }
    }
    return null;
  }

  // Per-slot root bone position history (ring buffer, last 10 frames)
  var _rootBoneHistory = {}; // { slotId: [{t, x, y, z}, ...] }
  var ROOT_HIST_SIZE = 10;

  function _recordRootBonePos(sid) {
    var bone = _rootBoneCache[sid];
    if (!bone) return;
    if (!_rootBoneHistory[sid]) _rootBoneHistory[sid] = [];
    var hist = _rootBoneHistory[sid];
    hist.push({ t: currentTime, x: bone.position.x, y: bone.position.y, z: bone.position.z });
    if (hist.length > ROOT_HIST_SIZE) hist.shift();
  }

  function checkTransitionBoundaries(time) {
    // Record root bone position every frame for history
    Object.keys(characters).forEach(function(sid) {
      if (!_rootBoneCache[sid] && characters[sid].root) {
        _rootBoneCache[sid] = _findRootBone(characters[sid].root);
      }
      _recordRootBonePos(sid);
    });

    var crossed = [];
    Object.keys(_slotClipBoundaries).forEach(function(sid) {
      var bounds = _slotClipBoundaries[sid];
      var lastIdx = _lastBoundaryIdx[sid];
      for (var i = 0; i < bounds.length; i++) {
        if (i > lastIdx && time >= bounds[i].time - 0.05 && time <= bounds[i].time + 0.15) {
          _lastBoundaryIdx[sid] = i;
          crossed.push({ slotId: sid, boundary: bounds[i], globalTime: time.toFixed(3) });
        }
      }
    });
    if (crossed.length > 0) {
      var diagSlots = crossed.map(function(c) {
        var ch = c.slotId === 'single' ? null : characters[c.slotId];
        var groupPos = ch && ch.root ? _vec3Str(ch.root.position) : (c.slotId === 'single' && characterRoot ? _vec3Str(characterRoot.position) : 'n/a');

        // Live root bone position
        var rootBone = _rootBoneCache[c.slotId];
        var bonePos = rootBone ? { x: rootBone.position.x.toFixed(4), y: rootBone.position.y.toFixed(4), z: rootBone.position.z.toFixed(4) } : 'no bone';

        // Root bone world position (includes Group transform)
        var boneWorldPos = 'n/a';
        if (rootBone) {
          var wp = new THREE.Vector3();
          rootBone.getWorldPosition(wp);
          boneWorldPos = { x: wp.x.toFixed(4), y: wp.y.toFixed(4), z: wp.z.toFixed(4) };
        }

        // Active animations with full state
        var activeAnims = [];
        var allAnims = [];
        var diagQueue = ch ? (ch.animQueue || []) : (c.slotId === 'single' ? (animQueue || []) : []);
        var diagAnims = ch ? (ch.animations || {}) : (c.slotId === 'single' ? (animations || {}) : {});
        if (ch ? ch.mixer : mixer) {
          diagQueue.forEach(function(aid, idx) {
            var anim = diagAnims[aid];
            if (!anim || !anim.action) return;
            var a = anim.action;
            var trackInfo = _getRootTrackStartEnd(anim.clip);
            var entry = {
              idx: idx,
              id: aid,
              time: a.time.toFixed(3) + '/' + anim.clip.duration.toFixed(3),
              weight: a.getEffectiveWeight().toFixed(2),
              enabled: a.enabled,
              rootTrackStartY: trackInfo ? trackInfo.start.y.toFixed(4) : 'n/a',
              rootTrackEndY:   trackInfo ? trackInfo.end.y.toFixed(4) : 'n/a',
              rootTrackStartXZ: trackInfo ? '(' + trackInfo.start.x.toFixed(4) + ', ' + trackInfo.start.z.toFixed(4) + ')' : 'n/a',
              rootTrackEndXZ:   trackInfo ? '(' + trackInfo.end.x.toFixed(4) + ', ' + trackInfo.end.z.toFixed(4) + ')' : 'n/a',
              frames: trackInfo ? trackInfo.frames : 0,
            };
            allAnims.push(entry);
            var isActive = typeof a.isScheduled === 'function' ? a.isScheduled() : (a.enabled && a.getEffectiveWeight() > 0.001);
            if (isActive) activeAnims.push(entry);
          });
        }

        // Recent root bone Y history (to see drift pattern)
        var yHistory = (_rootBoneHistory[c.slotId] || []).map(function(h) {
          return { t: h.t.toFixed(3), y: h.y.toFixed(4) };
        });

        return {
          slotId: c.slotId,
          boundary: c.boundary.time.toFixed(3),
          fromClip: c.boundary.fromIdx,
          toClip: c.boundary.toIdx,
          groupPos: groupPos,
          rootBoneLocal: bonePos,
          rootBoneWorld: boneWorldPos,
          yHistory: yHistory,
          activeAnims: activeAnims,
          allAnims: allAnims,
        };
      });

      var report = { label: 'transition-boundary', isMultiSlot: true, globalTime: time.toFixed(3), transitions: diagSlots };
      console.log('[TRANSITION-DIAG]', JSON.stringify(report, null, 2));
      parent.postMessage({ type: 'SKINNING_DEBUG', report: report }, '*');
    }
  }

  function slotWorldOffsetX(slotId) {
    if (Object.prototype.hasOwnProperty.call(SLOT_OFFSETS, slotId)) return SLOT_OFFSETS[slotId];
    var n = Number(slotId);
    return isNaN(n) ? 0 : n * 1.5;
  }

  function extractSlotSkeleton(ch, root) {
    ch.masterSkeleton = null;
    ch.masterBoneMap = {};
    ch.bindPoseStore = {};
    root.traverse(function(node) {
      if (ch.masterSkeleton) return;
      if (!node.isSkinnedMesh || !node.skeleton) return;
      if (!node.skeleton.bones || node.skeleton.bones.length === 0) return;
      ch.masterSkeleton = node.skeleton;
      node.skeleton.bones.forEach(function(bone) {
        ch.masterBoneMap[bone.name] = bone;
      });
    });
    if (ch.masterSkeleton) {
      ch.masterSkeleton.bones.forEach(function(bone) {
        ch.bindPoseStore[bone.name] = {
          pos: bone.position.clone(),
          quat: bone.quaternion.clone(),
          scl: bone.scale.clone()
        };
      });
    }
  }

  function autoFrameRootForSlot(ch, root, slotId) {
    var box = visibleBoundsOf(root);
    var size = box.getSize(new THREE.Vector3());
    if (!(size.y > 0)) size.set(0.5, 1.75, 0.5);
    var sc = 1;
    if (size.y > 10) {
      sc = 1.75 / size.y;
      root.scale.setScalar(sc);
      root.updateMatrixWorld(true);
      box = visibleBoundsOf(root);
      size = box.getSize(new THREE.Vector3());
      if (!(size.y > 0)) size.set(0.5, 1.75, 0.5);
    }
    var centre = box.getCenter(new THREE.Vector3());
    ch.transform = {
      scaleFactor: sc,
      cx: centre.x,
      cy: centre.y,
      cz: centre.z,
      sizeY: size.y
    };
    root.position.set(-centre.x, -centre.y + size.y * 0.5, -centre.z);
    if (!_pendingSocketLayout) root.position.x += slotWorldOffsetX(slotId);
    root.updateMatrixWorld(true);
    var halfH = size.y * 0.55;
    var dist = Math.max(1.5, Math.min(halfH / Math.tan((camera.fov * 0.5 * Math.PI) / 180) * 1.15, 8));
    camera.position.set(0, size.y * 0.42, dist);
    controls.target.set(0, size.y * 0.21, 0);
    controls.update();
  }

  /**
   * Apply UE socket layout data to multi-slot character positions.
   * sockets: [{ slotId, position: {x, y, z}, rotation: {x, y, z, w} OR {pitch, yaw, roll} }]
   */
  function applySocketLayout(sockets) {
    console.log('[ThreeViewer:Socket] applySocketLayout called with', sockets ? sockets.length : 0, 'sockets');
    if (!Array.isArray(sockets) || sockets.length === 0) {
      console.warn('[ThreeViewer:Socket] No sockets to apply (empty or invalid array)');
      return;
    }

    var targets = [];
    var slotIds = Object.keys(characters).map(function(k) { return parseInt(k, 10); }).filter(function(n) { return !isNaN(n); }).sort();

    console.log('[ThreeViewer:Socket] Available characters:', slotIds.length, 'multi-slot,', characterRoot ? 'has' : 'no', 'single-slot root');

    if (slotIds.length > 0) {
      slotIds.forEach(function(sid) { targets.push(characters[sid]); });
    } else if (characterRoot) {
      targets.push({ root: characterRoot, transform: charTransform });
    }

    if (targets.length === 0) {
      console.warn('[ThreeViewer:Socket] No character targets found — storing as pending');
      _pendingSocketLayout = sockets;
      _socketLayoutApplied = false;
      return;
    }

    var ueToThreeScale = 0.01;
    var DEG2RAD = Math.PI / 180;
    var applied = 0;
    var debugInfo = [];

    sockets.forEach(function(sock, idx) {
      var ch = targets[idx];
      if (!ch || !ch.root) {
        console.warn('[ThreeViewer:Socket] Socket[' + idx + '] — no target character at this index');
        debugInfo.push({ idx: idx, status: 'no-target' });
        return;
      }
      var tx = ch.transform;
      if (!tx) {
        console.warn('[ThreeViewer:Socket] Socket[' + idx + '] — target has no transform data');
        debugInfo.push({ idx: idx, status: 'no-transform' });
        return;
      }

      var basePos = { x: -tx.cx, y: -tx.cy + tx.sizeY * 0.5, z: -tx.cz };
      ch.root.position.set(basePos.x, basePos.y, basePos.z);

      var socketOffset = { x: 0, y: 0, z: 0 };
      if (sock.position) {
        socketOffset.x = (sock.position.x || 0) * ueToThreeScale;
        socketOffset.y = (sock.position.z || 0) * ueToThreeScale;
        socketOffset.z = (sock.position.y || 0) * ueToThreeScale;
        ch.root.position.x += socketOffset.x;
        ch.root.position.y += socketOffset.y;
        ch.root.position.z += socketOffset.z;
      }

      var rotInfo = 'none';
      if (sock.rotation) {
        if (sock.rotation.w != null) {
          var q = new THREE.Quaternion(sock.rotation.x || 0, sock.rotation.y || 0, sock.rotation.z || 0, sock.rotation.w);
          ch.root.quaternion.copy(q);
          rotInfo = 'quat(' + (sock.rotation.x || 0).toFixed(3) + ', ' + (sock.rotation.y || 0).toFixed(3) + ', ' + (sock.rotation.z || 0).toFixed(3) + ', ' + (sock.rotation.w).toFixed(3) + ')';
        } else {
          var euler = new THREE.Euler(
            (sock.rotation.roll || 0) * DEG2RAD,
            -(sock.rotation.yaw || 0) * DEG2RAD,
            (sock.rotation.pitch || 0) * DEG2RAD,
            'YXZ'
          );
          ch.root.quaternion.setFromEuler(euler);
          rotInfo = 'euler(p=' + (sock.rotation.pitch || 0).toFixed(1) + ' y=' + (sock.rotation.yaw || 0).toFixed(1) + ' r=' + (sock.rotation.roll || 0).toFixed(1) + ')';
        }
      }
      ch.root.updateMatrixWorld(true);

      var finalPos = ch.root.position;
      console.log(
        '[ThreeViewer:Socket] Socket[' + idx + '] applied:',
        'base(' + basePos.x.toFixed(3) + ',' + basePos.y.toFixed(3) + ',' + basePos.z.toFixed(3) + ')',
        '+ offset(' + socketOffset.x.toFixed(3) + ',' + socketOffset.y.toFixed(3) + ',' + socketOffset.z.toFixed(3) + ')',
        '= final(' + finalPos.x.toFixed(3) + ',' + finalPos.y.toFixed(3) + ',' + finalPos.z.toFixed(3) + ')',
        'rot=' + rotInfo
      );
      debugInfo.push({ idx: idx, status: 'applied', base: basePos, offset: socketOffset, final: { x: finalPos.x, y: finalPos.y, z: finalPos.z }, rotation: rotInfo });
      applied++;
    });

    _socketLayoutApplied = true;
    _pendingSocketLayout = null;
    console.log('[ThreeViewer:Socket] Layout applied to', applied, 'of', sockets.length, 'sockets');
    parent.postMessage({ type: 'SOCKET_LAYOUT_APPLIED', count: applied, debug: debugInfo }, '*');
  }

  function _tryApplyPendingSockets() {
    if (!_pendingSocketLayout) return;
    var hasTargets = Object.keys(characters).length > 0 || characterRoot;
    console.log('[ThreeViewer:Socket] _tryApplyPendingSockets — hasTargets:', hasTargets, 'pending:', _pendingSocketLayout.length, 'sockets');
    if (hasTargets) applySocketLayout(_pendingSocketLayout);
  }

  // ── Socket preview markers ────────────────────────────────────────────────
  var _socketMarkers = [];
  var SOCKET_MARKER_COLORS = [0x38bdf8, 0xf472b6, 0x4ade80, 0xfbbf24, 0xa78bfa, 0xfb923c];

  function showSocketPreviewMarkers(sockets) {
    clearSocketMarkers();
    if (!Array.isArray(sockets) || sockets.length === 0) return;
    var ueToThreeScale = 0.01;
    var DEG2RAD = Math.PI / 180;
    var count = 0;

    sockets.forEach(function(sock, idx) {
      var color = SOCKET_MARKER_COLORS[idx % SOCKET_MARKER_COLORS.length];

      var sphereGeo = new THREE.SphereGeometry(0.08, 16, 16);
      var sphereMat = new THREE.MeshBasicMaterial({ color: color, transparent: true, opacity: 0.85 });
      var sphere = new THREE.Mesh(sphereGeo, sphereMat);

      var px = (sock.position && sock.position.x || 0) * ueToThreeScale;
      var py = (sock.position && sock.position.z || 0) * ueToThreeScale;
      var pz = (sock.position && sock.position.y || 0) * ueToThreeScale;
      sphere.position.set(px, py, pz);

      var arrowLen = 0.25;
      var arrowGeo = new THREE.ConeGeometry(0.03, arrowLen, 8);
      var arrowMat = new THREE.MeshBasicMaterial({ color: color, transparent: true, opacity: 0.6 });
      var arrow = new THREE.Mesh(arrowGeo, arrowMat);
      arrow.position.set(0, 0, -arrowLen * 0.5);
      arrow.rotation.x = Math.PI / 2;

      var group = new THREE.Group();
      group.add(sphere);
      group.add(arrow);
      group.position.set(px, py, pz);

      if (sock.rotation) {
        if (sock.rotation.w != null) {
          group.quaternion.set(sock.rotation.x || 0, sock.rotation.y || 0, sock.rotation.z || 0, sock.rotation.w);
        } else {
          var euler = new THREE.Euler(
            (sock.rotation.roll || 0) * DEG2RAD,
            -(sock.rotation.yaw || 0) * DEG2RAD,
            (sock.rotation.pitch || 0) * DEG2RAD,
            'YXZ'
          );
          group.quaternion.setFromEuler(euler);
        }
      }

      var ringGeo = new THREE.RingGeometry(0.12, 0.15, 32);
      var ringMat = new THREE.MeshBasicMaterial({ color: color, side: THREE.DoubleSide, transparent: true, opacity: 0.3 });
      var ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(px, 0.01, pz);
      scene.add(ring);

      var canvas = document.createElement('canvas');
      canvas.width = 128; canvas.height = 48;
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = 'rgba(0,0,0,0.7)';
      ctx.fillRect(0, 0, 128, 48);
      ctx.fillStyle = '#' + color.toString(16).padStart(6, '0');
      ctx.font = 'bold 18px monospace';
      ctx.textAlign = 'center';
      var label = 'S' + (sock.slotId != null ? sock.slotId : idx);
      if (sock.socketName) label += ' ' + sock.socketName.substring(0, 10);
      ctx.fillText(label, 64, 20);
      ctx.font = '12px monospace';
      ctx.fillStyle = '#94a3b8';
      var posLabel = 'x:' + (sock.position && sock.position.x || 0).toFixed(0) + ' y:' + (sock.position && sock.position.y || 0).toFixed(0) + ' z:' + (sock.position && sock.position.z || 0).toFixed(0);
      ctx.fillText(posLabel, 64, 38);
      var tex = new THREE.CanvasTexture(canvas);
      var spriteMat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      var sprite = new THREE.Sprite(spriteMat);
      sprite.scale.set(0.5, 0.19, 1);
      sprite.position.set(px, py + 0.22, pz);
      scene.add(sprite);

      scene.add(group);
      _socketMarkers.push(group, ring, sprite);
      count++;
    });
    console.log('[ThreeViewer:Socket] Preview markers placed:', count);
    parent.postMessage({ type: 'SOCKET_PREVIEW_MARKERS', count: count }, '*');
  }

  function clearSocketMarkers() {
    _socketMarkers.forEach(function(m) {
      scene.remove(m);
      if (m.geometry) m.geometry.dispose();
      if (m.material) {
        if (m.material.map) m.material.map.dispose();
        m.material.dispose();
      }
      if (m.children) {
        m.children.forEach(function(c) {
          if (c.geometry) c.geometry.dispose();
          if (c.material) c.material.dispose();
        });
      }
    });
    _socketMarkers = [];
    parent.postMessage({ type: 'SOCKET_PREVIEW_MARKERS', count: 0 }, '*');
  }

  function clearSlot(slotId) {
    var ch = characters[slotId];
    if (!ch) return;
    if (transformCtrl && transformCtrl.object && ch.root && transformCtrl.object === ch.root) {
      transformCtrl.detach();
    }
    if (ch.root) scene.remove(ch.root);
    if (ch.mixer) ch.mixer.stopAllAction();
    delete characters[slotId];
  }

  function loadCharacterSlot(slotId, name, buffer, format) {
    setStatus('Loading character (slot ' + slotId + ')…');
    arrayBufferToModel(buffer, format).then(function(gltf) {
      clearSlot(slotId);
      delete _rootBoneCache[slotId];
      delete _prevRootBonePos[slotId];
      var root = gltf.scene;
      var ch = {
        root: root,
        layers: { body: root },
        masterSkeleton: null,
        masterBoneMap: {},
        bindPoseStore: {},
        mixer: null,
        animations: {},
        animQueue: [],
        transform: null,
        playing: false
      };
      applyCharacterPasses(root, format);
      extractSlotSkeleton(ch, root);
      autoFrameRootForSlot(ch, root, slotId);
      scene.add(root);
      characters[slotId] = ch;
      document.getElementById('loading').style.display = 'none';
      document.getElementById('empty').style.display = 'none';
      setStatus(name + ' [slot ' + slotId + ']');
      parent.postMessage({ type: 'CHARACTER_LOADED', name: name, slotId: slotId }, '*');
      _tryApplyPendingSockets();
    }).catch(function(e) {
      setStatus('Load error: ' + e.message);
      console.error(e);
    });
  }

  function loadCharacter(name, buffer, format) {
    setStatus('Loading character…');
    arrayBufferToModel(buffer, format).then(function(gltf) {
      clearCharacter();
      delete _rootBoneCache['single'];
      delete _prevRootBonePos['single'];
      characterRoot = gltf.scene;
      characterLayers['body'] = characterRoot;

      if (vanillaMode) {
        // BYPASS: zero processing, camera-only framing, original GLB data
        extractMasterSkeleton(characterRoot);
        cameraOnlyFrame(characterRoot);
        scene.add(characterRoot);

        // Diagnostic: check GLB consistency BEFORE any modification
        characterRoot.updateMatrixWorld(true);
        characterRoot.traverse(function(node) {
          if (!node.isSkinnedMesh || !node.skeleton) return;
          var skel = node.skeleton;
          var _tmp = new THREE.Matrix4();
          var worstErr = 0, worstName = '', worstIdx = -1;
          var badCount = 0;
          for (var i = 0; i < skel.bones.length; i++) {
            _tmp.multiplyMatrices(skel.bones[i].matrixWorld, skel.boneInverses[i]);
            var e = _tmp.elements;
            var err = 0;
            for (var k = 0; k < 16; k++) {
              var expected = (k === 0 || k === 5 || k === 10 || k === 15) ? 1 : 0;
              err += Math.abs(e[k] - expected);
            }
            if (err > 0.01) badCount++;
            if (err > worstErr) {
              worstErr = err; worstName = skel.bones[i] ? skel.bones[i].name : i;
              worstIdx = i;
            }
          }
          console.log('[VANILLA-DIAG] bone*IBM identity check: ' +
            badCount + '/' + skel.bones.length + ' bones deviate from identity. ' +
            'Worst: ' + worstName + ' (idx ' + worstIdx + ') err=' + worstErr.toFixed(4));
          parent.postMessage({
            type: 'VANILLA_DIAG',
            badBones: badCount,
            totalBones: skel.bones.length,
            worstBone: worstName,
            worstIdx: worstIdx,
            worstError: worstErr
          }, '*');
        });
      } else {
        applyCharacterPasses(characterRoot, format);
        extractMasterSkeleton(characterRoot);

        // Pre-autoFrame dump: bone.matrixWorld * boneInverse should be identity
        // here because no root transform has been applied yet
        dumpSkinningState('pre-autoFrame (expect identity)');

        autoFrameRoot(characterRoot);
        scene.add(characterRoot);

        // Post-autoFrame dump: bone.matrixWorld * boneInverse should be uniform
        // rootTransform for all bones (non-identity but same for every bone)
        dumpSkinningState('post-autoFrame');
      }

      rebuildMixer();
      document.getElementById('loading').style.display = 'none';
      document.getElementById('empty').style.display = 'none';
      setStatus(name + (vanillaMode ? ' [VANILLA]' : ''));

      parent.postMessage({ type: 'CHARACTER_LOADED', name: name }, '*');
      _tryApplyPendingSockets();
    }).catch(function(e) {
      setStatus('Load error: ' + e.message);
      console.error(e);
    });
  }

  /**
   * Add an additional mesh layer (e.g. clothing, hair) on top of the existing character.
   * layerKey: 'clothing' | 'hair' | 'body' | any string
   * The layer shares the scene but is managed separately from characterRoot.
   * If the same layerKey is loaded again the old layer is replaced.
   */
  function loadCharacterLayer(layerKey, name, buffer, format) {
    setStatus('Loading layer: ' + name + '…');
    arrayBufferToModel(buffer, format).then(function(gltf) {
      // Remove any previous layer with the same key
      if (characterLayers[layerKey]) {
        scene.remove(characterLayers[layerKey]);
        delete characterLayers[layerKey];
      }
      var layerRoot = gltf.scene;
      applyCharacterPasses(layerRoot, format);

      // Retarget this layer's SkinnedMeshes to use the master skeleton's bones.
      // Without this, each clothing layer has its own separate skeleton subtree
      // that the AnimationMixer never touches, so clothing stays frozen.
      // After retargeting, all layers share the same bone objects and animate together.
      if (masterSkeleton) {
        retargetLayerToMasterSkeleton(layerRoot);
      } else {
        // First real layer — promote to primary and capture its skeleton
        extractMasterSkeleton(layerRoot);
      }

      // Apply the same scale + centering that was computed for the body mesh.
      applyStoredTransform(layerRoot);

      if (!characterRoot) {
        characterRoot = layerRoot;
      }

      characterLayers[layerKey] = layerRoot;
      scene.add(layerRoot);

      rebuildMixer();

      document.getElementById('loading').style.display = 'none';
      document.getElementById('empty').style.display = 'none';
      setStatus(name + ' (layer: ' + layerKey + ')');
      parent.postMessage({ type: 'LAYER_LOADED', layerKey: layerKey, name: name }, '*');
    }).catch(function(e) {
      setStatus('Layer load error: ' + e.message);
      console.error(e);
    });
  }

  // Bones that legitimately need position tracks (locomotion, root motion).
  // Everything else is rotation-only -- position tracks on non-root bones
  // cause spikes when the animation skeleton's rest pose differs even
  // slightly from the character mesh's rest pose.
  var POSITION_TRACK_WHITELIST = {
    root: true, pelvis: true, ik_foot_root: true,
    ik_foot_l: true, ik_foot_r: true,
    ik_hand_root: true, ik_hand_gun: true,
    ik_hand_l: true, ik_hand_r: true,
    'center_of_mass': true
  };

  function stripNonEssentialTracks(clip) {
    var kept = [];
    var strippedPos = 0;
    var strippedScale = 0;
    for (var i = 0; i < clip.tracks.length; i++) {
      var track = clip.tracks[i];
      var parts = track.name.split('.');
      var prop = parts[parts.length - 1];

      if (prop === 'position') {
        var boneName = parts[0];
        var segs = boneName.split('/');
        var leaf = segs[segs.length - 1];
        if (!POSITION_TRACK_WHITELIST[leaf]) {
          strippedPos++;
          continue;
        }
      }

      if (prop === 'scale') {
        strippedScale++;
        continue;
      }

      kept.push(track);
    }
    clip.tracks = kept;
    if (strippedPos > 0 || strippedScale > 0) {
      console.log('[ThreeViewer] Stripped ' + strippedPos + ' position + ' + strippedScale + ' scale tracks');
    }
    return { position: strippedPos, scale: strippedScale };
  }

  /**
   * Retarget remaining position tracks so the animation's bone positions
   * match the character's bind-pose proportions.  Two-pass approach:
   *
   * Pass 1 (GLB skeleton): extract bone rest positions from the animation
   *   GLB scene.  If the animation skeleton differs from the character
   *   (e.g. pelvis at 0.81 vs 0.91), compute offset = charBind - animBind
   *   and apply to every keyframe.
   *
   * Pass 2 (frame-0 fallback): some animation GLBs have a skeleton that
   *   matches the character (offset ~0) but carry keyframe data authored
   *   for a DIFFERENT skeleton (e.g. pelvis track at 1.10 instead of 0.91).
   *   For each track NOT already adjusted in pass 1, compare the track's
   *   frame-0 value against the character bind position and apply the
   *   offset if significant.
   *
   * Root bone is always excluded (absolute locomotion data).
   */
  function retargetPositionTracks(clip, animScene, bindStoreOverride) {
    var bp = bindStoreOverride || bindPoseStore;
    if (!bp || Object.keys(bp).length === 0) return 0;
    // Extract bone rest positions from the animation GLB scene
    var animRestPos = {};
    if (animScene) {
      animScene.traverse(function(node) {
        if (node.isBone) animRestPos[node.name] = node.position.clone();
      });
    }
    var retargeted = 0;
    for (var i = 0; i < clip.tracks.length; i++) {
      var track = clip.tracks[i];
      var parts = track.name.split('.');
      var prop = parts[parts.length - 1];
      if (prop !== 'position') continue;
      if (track.values.length < 3) continue;
      var segs = parts[0].split('/');
      var leaf = segs[segs.length - 1];
      if (leaf === 'root') continue;
      var charBind = bp[leaf];
      if (!charBind) continue;

      var dx = 0, dy = 0, dz = 0;
      var method = '';

      // Pass 1: GLB skeleton rest position
      var animBind = animRestPos[leaf];
      if (animBind) {
        dx = charBind.pos.x - animBind.x;
        dy = charBind.pos.y - animBind.y;
        dz = charBind.pos.z - animBind.z;
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) >= 0.01) {
          method = 'glb-skeleton';
        }
      }

      // Pass 2: frame-0 fallback (if GLB skeleton matched the character
      // but the track data is for a different skeleton)
      if (!method) {
        var f0x = track.values[0], f0y = track.values[1], f0z = track.values[2];
        dx = charBind.pos.x - f0x;
        dy = charBind.pos.y - f0y;
        dz = charBind.pos.z - f0z;
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) >= 0.01) {
          method = 'frame0-fallback';
        }
      }

      if (!method) continue;

      for (var vi = 0; vi < track.values.length; vi += 3) {
        track.values[vi]     += dx;
        track.values[vi + 1] += dy;
        track.values[vi + 2] += dz;
      }
      retargeted++;
      console.log('[ThreeViewer] Retargeted ' + leaf + ' (' + method + '): offset=(' +
        dx.toFixed(4) + ',' + dy.toFixed(4) + ',' + dz.toFixed(4) + ')');
    }
    return retargeted;
  }

  // ── Animation loading ─────────────────────────────────────────────────────
  function loadAnimation(id, name, buffer, slot) {
    arrayBufferToGlb(buffer).then(function(gltf) {
      var clip = gltf.animations && gltf.animations[0];
      if (!clip) { setStatus('No animation clip found in ' + name); return; }
      clip = clip.clone();
      clip.name = name;

      // Strip position + scale tracks from non-essential bones (skip in vanilla mode)
      var stripped = vanillaMode ? { position: 0, scale: 0 } : stripNonEssentialTracks(clip);

      // Retarget remaining position tracks to match character proportions
      var retargetCount = (vanillaMode || !gltf.scene) ? 0 : retargetPositionTracks(clip, gltf.scene);

      // Diagnostic: analyze track binding
      if (characterRoot) {
        var trackReport = analyzeTrackBinding(clip, characterRoot);
        trackReport.positionTracksStripped = stripped.position;
        trackReport.scaleTracksStripped = stripped.scale;
        trackReport.positionTracksRetargeted = retargetCount;
        trackReport.vanillaMode = vanillaMode;
        console.log('[ThreeViewer] Animation track binding for "' + name + '":', trackReport);
        parent.postMessage({ type: 'ANIM_TRACK_REPORT', name: name, report: trackReport }, '*');
      }

      // Scale mismatch detection (post-retarget): compare animation position
      // track frame-0 values against the character BIND POSE rest positions
      if (characterRoot && masterSkeleton) {
        var scaleMismatches = [];
        for (var ti = 0; ti < clip.tracks.length; ti++) {
          var track = clip.tracks[ti];
          var tparts = track.name.split('.');
          var tprop = tparts[tparts.length - 1];
          if (tprop !== 'position') continue;
          var tbone = tparts[0].split('/');
          var tboneLeaf = tbone[tbone.length - 1];
          var charBind = bindPoseStore[tboneLeaf];
          if (!charBind) continue;
          var animVal = { x: track.values[0], y: track.values[1], z: track.values[2] };
          var charVal = { x: charBind.pos.x, y: charBind.pos.y, z: charBind.pos.z };
          var animMag = Math.sqrt(animVal.x*animVal.x + animVal.y*animVal.y + animVal.z*animVal.z);
          var charMag = Math.sqrt(charVal.x*charVal.x + charVal.y*charVal.y + charVal.z*charVal.z);
          var ratio = charMag > 0.0001 ? animMag / charMag : -1;
          if (Math.abs(ratio - 1.0) > 0.1 && charMag > 0.001) {
            scaleMismatches.push({
              bone: tboneLeaf,
              animPos: '(' + animVal.x.toFixed(4) + ',' + animVal.y.toFixed(4) + ',' + animVal.z.toFixed(4) + ')',
              charPos: '(' + charVal.x.toFixed(4) + ',' + charVal.y.toFixed(4) + ',' + charVal.z.toFixed(4) + ')',
              animMag: animMag.toFixed(4),
              charMag: charMag.toFixed(4),
              ratio: ratio.toFixed(4)
            });
          }
        }
        if (scaleMismatches.length > 0) {
          console.warn('[SKINNING-DEBUG] SCALE MISMATCH (post-retarget) between anim and character:', scaleMismatches);
          parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: 'scale-mismatch', mismatches: scaleMismatches, retargetCount: retargetCount } }, '*');
        } else {
          console.log('[SKINNING-DEBUG] No scale mismatch after retargeting (' + retargetCount + ' tracks adjusted)');
          parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: 'scale-mismatch', mismatches: [], retargetCount: retargetCount } }, '*');
        }
      }

      _debugFirstAnimFrame = true;

      animations[id] = { clip: clip, action: null, name: name, slot: slot };
      if (!animQueue.includes(id)) animQueue.push(id);
      rebuildMixer();
      parent.postMessage({ type: 'ANIMATION_LOADED', id: id, name: name, duration: clip.duration }, '*');
    }).catch(function(e) {
      console.error('Anim load error', name, e);
    });
  }

  function rebuildSlotMixer(slotId) {
    var ch = characters[slotId];
    if (!ch || !ch.root) return;
    if (ch.mixer) ch.mixer.stopAllAction();
    ch.mixer = new THREE.AnimationMixer(ch.root);
    ch.animQueue.forEach(function(qid) {
      if (!ch.animations[qid]) return;
      var clip = ch.animations[qid].clip;
      var action = ch.mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = false;
      ch.animations[qid].action = action;
    });
  }

  function loadAnimationSlot(slotId, id, name, buffer) {
    var ch = characters[slotId];
    if (!ch) {
      setStatus('No character in slot ' + slotId);
      return;
    }
    arrayBufferToGlb(buffer).then(function(gltf) {
      var clip = gltf.animations && gltf.animations[0];
      if (!clip) { setStatus('No animation clip found in ' + name); return; }
      clip = clip.clone();
      clip.name = name;

      var stripped = vanillaMode ? { position: 0, scale: 0 } : stripNonEssentialTracks(clip);
      var retargetCount = (vanillaMode || !gltf.scene) ? 0 : retargetPositionTracks(clip, gltf.scene, ch.bindPoseStore);

      if (ch.root) {
        var trackReport = analyzeTrackBinding(clip, ch.root);
        trackReport.positionTracksStripped = stripped.position;
        trackReport.scaleTracksStripped = stripped.scale;
        trackReport.positionTracksRetargeted = retargetCount;
        trackReport.vanillaMode = vanillaMode;
        trackReport.slotId = slotId;
        console.log('[ThreeViewer] Animation track binding (slot) for "' + name + '":', trackReport);
        parent.postMessage({ type: 'ANIM_TRACK_REPORT', name: name, report: trackReport, slotId: slotId }, '*');
      }

      if (ch.root && ch.masterSkeleton) {
        var bp = ch.bindPoseStore;
        var scaleMismatches = [];
        for (var ti = 0; ti < clip.tracks.length; ti++) {
          var track = clip.tracks[ti];
          var tparts = track.name.split('.');
          var tprop = tparts[tparts.length - 1];
          if (tprop !== 'position') continue;
          var tbone = tparts[0].split('/');
          var tboneLeaf = tbone[tbone.length - 1];
          var charBind = bp[tboneLeaf];
          if (!charBind) continue;
          var animVal = { x: track.values[0], y: track.values[1], z: track.values[2] };
          var charVal = { x: charBind.pos.x, y: charBind.pos.y, z: charBind.pos.z };
          var animMag = Math.sqrt(animVal.x*animVal.x + animVal.y*animVal.y + animVal.z*animVal.z);
          var charMag = Math.sqrt(charVal.x*charVal.x + charVal.y*charVal.y + charVal.z*charVal.z);
          var ratio = charMag > 0.0001 ? animMag / charMag : -1;
          if (Math.abs(ratio - 1.0) > 0.1 && charMag > 0.001) {
            scaleMismatches.push({
              bone: tboneLeaf,
              animPos: '(' + animVal.x.toFixed(4) + ',' + animVal.y.toFixed(4) + ',' + animVal.z.toFixed(4) + ')',
              charPos: '(' + charVal.x.toFixed(4) + ',' + charVal.y.toFixed(4) + ',' + charVal.z.toFixed(4) + ')',
              animMag: animMag.toFixed(4),
              charMag: charMag.toFixed(4),
              ratio: ratio.toFixed(4)
            });
          }
        }
        if (scaleMismatches.length > 0) {
          console.warn('[SKINNING-DEBUG] SCALE MISMATCH (slot, post-retarget):', scaleMismatches);
          parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: 'scale-mismatch', slotId: slotId, mismatches: scaleMismatches, retargetCount: retargetCount } }, '*');
        } else {
          parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: 'scale-mismatch', slotId: slotId, mismatches: [], retargetCount: retargetCount } }, '*');
        }
      }

      _debugFirstAnimFrame = true;

      ch.animations[id] = { clip: clip, action: null, name: name };
      if (!ch.animQueue.includes(id)) ch.animQueue.push(id);
      rebuildSlotMixer(slotId);
      parent.postMessage({ type: 'ANIMATION_LOADED', id: id, name: name, duration: clip.duration, slotId: slotId }, '*');
    }).catch(function(e) {
      console.error('Anim load error (slot)', name, e);
    });
  }

  // Get the root bone's final-frame position {x,y,z} from a clip.
  function _getClipRootEnd(clip, fallback) {
    for (var i = 0; i < clip.tracks.length; i++) {
      var t = clip.tracks[i];
      var parts = t.name.split('.');
      if (parts[parts.length - 1] !== 'position') continue;
      var segs = parts[0].split('/');
      var leaf = segs[segs.length - 1];
      if (leaf === 'root') {
        var li = t.values.length - 3;
        if (li >= 0) return { x: t.values[li], y: t.values[li + 1], z: t.values[li + 2] };
      }
    }
    return fallback || null;
  }

  // Shift a clip's root position track on all 3 axes so frame 0 matches
  // where the previous clip ended. With exclusive clip weighting (only one
  // clip active at a time), full XYZ alignment is safe — no cumulative drift
  // from multi-clip blending.
  function _alignRootTrack(clip, target) {
    if (!target) return;
    for (var i = 0; i < clip.tracks.length; i++) {
      var t = clip.tracks[i];
      var parts = t.name.split('.');
      if (parts[parts.length - 1] !== 'position') continue;
      var segs = parts[0].split('/');
      var leaf = segs[segs.length - 1];
      if (leaf === 'root' && t.values.length >= 3) {
        var dx = target.x - t.values[0];
        var dy = target.y - t.values[1];
        var dz = target.z - t.values[2];
        if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 0.0005) return;
        for (var vi = 0; vi < t.values.length; vi += 3) {
          t.values[vi]     += dx;
          t.values[vi + 1] += dy;
          t.values[vi + 2] += dz;
        }
        console.log('[_alignRootTrack] XYZ shift: dx=' + dx.toFixed(4) + ' dy=' + dy.toFixed(4) + ' dz=' + dz.toFixed(4));
        return;
      }
    }
  }

  function playAllSlots() {
    clock.getDelta();
    resetRootBoneClamp();
    stitchRecorderReset();
    var maxDuration = 0;
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      if (!ch.mixer || frozenTpose) return;
      ch.mixer.stopAllAction();
      ch.mixer.setTime(0);
      ch.playing = true;

      var prevRootEnd = null;
      var delay = 0;
      var clipBoundaries = [];
      var clipRefs = [];
      var firstClipRef = null;
      ch.animQueue.forEach(function(aid, idx) {
        if (!ch.animations[aid] || !ch.animations[aid].action) return;
        var action = ch.animations[aid].action;
        var clip = ch.animations[aid].clip;

        if (idx > 0 && prevRootEnd) _alignRootTrack(clip, prevRootEnd);

        var trackInfo = _getRootTrackStartEnd(clip);
        var clipStart = trackInfo ? { x: trackInfo.start.x, y: trackInfo.start.y, z: trackInfo.start.z } : null;
        if (idx === 0 && clipStart) firstClipRef = clipStart;
        clipBoundaries.push(delay);
        clipRefs.push(clipStart || firstClipRef || { x: 0, y: 0, z: 0 });

        prevRootEnd = _getClipRootEnd(clip, prevRootEnd);

        action.reset();
        action.time = 0;
        action.setEffectiveTimeScale(1);
        action.setLoop(THREE.LoopOnce, 1);

        if (idx === 0) {
          action.clampWhenFinished = true;
          action.enabled = true;
          action.setEffectiveWeight(1);
          action.play();
        } else {
          // Future clips: disabled but weight stays at 1 (default).
          // _advanceClip will activate them; crossFadeTo needs weight=1
          // because effectiveWeight = weight × fadeInterpolant.
          action.clampWhenFinished = true;
          action.enabled = false;
        }

        delay += clip.duration;
      });
      _slotActiveClipIdx[sid] = 0;
      var pinRef = firstClipRef || { x: 0, y: 0, z: 0 };
      _slotRootYPin[sid] = { ref: pinRef, refY: pinRef.y, clipBoundaries: clipBoundaries, clipRefs: clipRefs };
      console.log('[CLIP-WEIGHTS] Slot ' + sid + ' — only clip 0 has weight=1, ' + (ch.animQueue.length - 1) + ' clips deferred');
      if (delay > maxDuration) maxDuration = delay;
    });

    totalDuration = maxDuration;
    currentTime = 0;
    slotsPlaying = true;
    _debugFirstAnimFrame = true;
    buildClipBoundaries();
    parent.postMessage({ type: 'DURATION', seconds: maxDuration }, '*');

    // Dump root bone track data for every clip in every slot so we can verify
    // the authored Y values and confirm _alignRootTrack only shifted XZ.
    var rootTrackReport = {};
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      rootTrackReport[sid] = (ch.animQueue || []).map(function(aid, idx) {
        var anim = ch.animations[aid];
        if (!anim) return { idx: idx, id: aid, note: 'missing' };
        var trackInfo = _getRootTrackStartEnd(anim.clip);
        return {
          idx: idx,
          id: aid,
          duration: anim.clip.duration.toFixed(3),
          rootStart: trackInfo ? '(' + trackInfo.start.x.toFixed(4) + ', ' + trackInfo.start.y.toFixed(4) + ', ' + trackInfo.start.z.toFixed(4) + ')' : 'no root track',
          rootEnd:   trackInfo ? '(' + trackInfo.end.x.toFixed(4) + ', ' + trackInfo.end.y.toFixed(4) + ', ' + trackInfo.end.z.toFixed(4) + ')' : 'no root track',
          rootStartY: trackInfo ? trackInfo.start.y.toFixed(6) : 'n/a',
          rootEndY:   trackInfo ? trackInfo.end.y.toFixed(6) : 'n/a',
          yDrift: trackInfo ? (trackInfo.end.y - trackInfo.start.y).toFixed(6) : 'n/a',
          frames: trackInfo ? trackInfo.frames : 0,
        };
      });
    });
    console.log('[ROOT-TRACK-DATA] Post-align clip root track values:', JSON.stringify(rootTrackReport, null, 2));
    parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: 'root-track-data', slots: rootTrackReport } }, '*');
  }

  function analyzeTrackBinding(clip, root) {
    var boneNameSet = {};
    root.traverse(function(node) {
      if (node.isBone) boneNameSet[node.name] = true;
    });
    var boneNames = Object.keys(boneNameSet);

    var bound = 0, unbound = 0, posTracks = 0, rotTracks = 0, scaleTracks = 0;
    var unboundNames = [];
    var posTrackSamples = [];

    for (var i = 0; i < clip.tracks.length; i++) {
      var track = clip.tracks[i];
      var parts = track.name.split('.');
      var nodeName = parts[0];
      var prop = parts[1] || '';

      // THREE.PropertyBinding resolves nodeName by searching the root's descendants
      var found = false;
      if (boneNameSet[nodeName]) {
        found = true;
      } else {
        // Check if it's a path like "Armature/pelvis" — extract last segment
        var segs = nodeName.split('/');
        var lastSeg = segs[segs.length - 1];
        if (boneNameSet[lastSeg]) found = true;
      }

      if (found) {
        bound++;
      } else {
        unbound++;
        if (unboundNames.length < 10) unboundNames.push(nodeName + '.' + prop);
      }

      if (prop === 'position') {
        posTracks++;
        // Sample first frame values to check scale
        if (posTrackSamples.length < 5 && track.values && track.values.length >= 3) {
          posTrackSamples.push({
            bone: nodeName,
            x: track.values[0].toFixed(4),
            y: track.values[1].toFixed(4),
            z: track.values[2].toFixed(4)
          });
        }
      } else if (prop === 'quaternion') {
        rotTracks++;
      } else if (prop === 'scale') {
        scaleTracks++;
      }
    }

    return {
      totalTracks: clip.tracks.length,
      bound: bound,
      unbound: unbound,
      unboundNames: unboundNames,
      posTracks: posTracks,
      rotTracks: rotTracks,
      scaleTracks: scaleTracks,
      posTrackSamples: posTrackSamples,
      characterBoneCount: boneNames.length,
      duration: clip.duration
    };
  }

  function removeAnimation(id) {
    delete animations[id];
    animQueue = animQueue.filter(function(x) { return x !== id; });
    rebuildMixer();
  }

  // ── Prop loading ──────────────────────────────────────────────────────────
  function loadProp(id, name, buffer) {
    arrayBufferToGlb(buffer).then(function(gltf) {
      var obj = gltf.scene;
      obj.traverse(function(node) {
        if (node.isMesh) { node.castShadow = true; node.receiveShadow = true; }
      });
      // Centre prop on origin at floor level
      var box = new THREE.Box3().setFromObject(obj);
      var c = box.getCenter(new THREE.Vector3());
      obj.position.sub(c);
      var size = box.getSize(new THREE.Vector3());
      obj.position.y += size.y * 0.5;
      scene.add(obj);
      props[id] = obj;
      parent.postMessage({ type: 'PROP_LOADED', id: id, name: name }, '*');
    }).catch(function(e) { console.error('Prop load error', name, e); });
  }

  function removeProp(id) {
    if (props[id]) {
      if (transformCtrl.object === props[id]) transformCtrl.detach();
      scene.remove(props[id]);
      delete props[id];
    }
    if (selectedPropId === id) selectedPropId = null;
  }

  function selectProp(id) {
    if (!id || !props[id]) { transformCtrl.detach(); selectedPropId = null; selectedSlotId = null; return; }
    transformCtrl.attach(props[id]);
    selectedPropId = id;
    selectedSlotId = null;
  }

  function selectSlot(slotId) {
    var ch = characters[slotId];
    if (!ch || !ch.root) {
      transformCtrl.detach();
      selectedSlotId = null;
      parent.postMessage({ type: 'SLOT_DESELECTED' }, '*');
      return;
    }
    transformCtrl.attach(ch.root);
    selectedSlotId = slotId;
    selectedPropId = null;
    parent.postMessage({ type: 'SLOT_SELECTED', slotId: slotId }, '*');
  }

  // Click-to-select: raycast against all characters and props
  var raycaster = new THREE.Raycaster();
  var pointerNDC = new THREE.Vector2();
  var _pointerDown = null;

  renderer.domElement.addEventListener('pointerdown', function(e) {
    _pointerDown = { x: e.clientX, y: e.clientY };
  });

  renderer.domElement.addEventListener('pointerup', function(e) {
    if (!_pointerDown) return;
    var dx = e.clientX - _pointerDown.x;
    var dy = e.clientY - _pointerDown.y;
    _pointerDown = null;
    // Only treat as click if pointer moved less than 5px (not a drag/orbit)
    if (Math.abs(dx) > 5 || Math.abs(dy) > 5) return;

    var rect = renderer.domElement.getBoundingClientRect();
    pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNDC, camera);

    // Build list of selectable targets: character slot roots + props
    var targets = [];
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      if (ch.root) {
        ch.root.traverse(function(child) {
          if (child.isMesh) targets.push({ obj: child, type: 'slot', id: sid });
        });
      }
    });
    if (characterRoot) {
      characterRoot.traverse(function(child) {
        if (child.isMesh) targets.push({ obj: child, type: 'character', id: null });
      });
    }
    Object.keys(props).forEach(function(pid) {
      props[pid].traverse(function(child) {
        if (child.isMesh) targets.push({ obj: child, type: 'prop', id: pid });
      });
    });

    var meshes = targets.map(function(t) { return t.obj; });
    var hits = raycaster.intersectObjects(meshes, false);
    if (hits.length > 0) {
      var hitMesh = hits[0].object;
      var matched = targets.find(function(t) { return t.obj === hitMesh; });
      if (matched) {
        if (matched.type === 'slot') {
          selectSlot(parseInt(matched.id, 10));
        } else if (matched.type === 'character') {
          transformCtrl.attach(characterRoot);
          selectedSlotId = null;
          selectedPropId = null;
          parent.postMessage({ type: 'CHARACTER_SELECTED' }, '*');
        } else if (matched.type === 'prop') {
          selectProp(matched.id);
        }
      }
    } else {
      // Clicked empty space — deselect
      transformCtrl.detach();
      selectedSlotId = null;
      selectedPropId = null;
      parent.postMessage({ type: 'ALL_DESELECTED' }, '*');
    }
  });

  // ── Playback ──────────────────────────────────────────────────────────────
  function playAll() {
    if (!mixer || frozenTpose) return;
    stitchRecorderReset();
    mixer.stopAllAction();
    mixer.setTime(0);
    currentTime = 0;
    playing = true;
    resetRootBoneClamp();
    clock.getDelta();
    var delay = 0;
    var prevRootEnd = null;
    var clipBoundaries = [];
    var clipRefs = [];
    var firstClipRef = null;
    animQueue.forEach(function(id, idx) {
      if (!animations[id] || !animations[id].action) return;
      var action = animations[id].action;
      var clip = animations[id].clip;

      if (idx > 0 && prevRootEnd) _alignRootTrack(clip, prevRootEnd);

      var trackInfo = _getRootTrackStartEnd(clip);
      var clipStart = trackInfo ? { x: trackInfo.start.x, y: trackInfo.start.y, z: trackInfo.start.z } : null;
      if (idx === 0 && clipStart) firstClipRef = clipStart;
      clipBoundaries.push(delay);
      clipRefs.push(clipStart || firstClipRef || { x: 0, y: 0, z: 0 });

      prevRootEnd = _getClipRootEnd(clip, prevRootEnd);

      action.reset();
      action.time = 0;
      action.setEffectiveTimeScale(1);
      action.setLoop(THREE.LoopOnce, 1);

      if (idx === 0) {
        action.clampWhenFinished = true;
        action.enabled = true;
        action.setEffectiveWeight(1);
        action.play();
      } else {
        action.clampWhenFinished = true;
        action.enabled = false;
      }

      delay += clip.duration;
    });
    _slotActiveClipIdx['single'] = 0;
    var pinRef = firstClipRef || { x: 0, y: 0, z: 0 };
    _slotRootYPin['single'] = { ref: pinRef, refY: pinRef.y, clipBoundaries: clipBoundaries, clipRefs: clipRefs };
    calcTotalDuration();
    buildClipBoundaries();
  }

  function pausePlay() {
    if (slotsPlaying) {
      slotsPlaying = false;
      Object.keys(characters).forEach(function(sid) { characters[sid].playing = false; });
    } else if (playing) {
      playing = false;
    } else {
      // Resume
      if (Object.keys(characters).some(function(sid) { return characters[sid].animQueue && characters[sid].animQueue.length > 0; })) {
        slotsPlaying = true;
        Object.keys(characters).forEach(function(sid) { characters[sid].playing = true; });
      } else {
        playing = true;
      }
      clock.getDelta();
    }
  }

  function stopPlay() {
    playing = false;
    slotsPlaying = false;
    resetRootBoneClamp();
    if (mixer) {
      mixer.stopAllAction();
      mixer.setTime(0);
    }
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      ch.playing = false;
      if (ch.mixer) { ch.mixer.stopAllAction(); ch.mixer.setTime(0); }
    });
    currentTime = 0;
    updateHUD();
    if (canvasRecorder && canvasRecorder.state === 'recording') {
      try {
        if (canvasRecorder.requestData) canvasRecorder.requestData();
        canvasRecorder.stop();
      } catch (_) {}
    }
  }

  function seekTo(time) {
    currentTime = Math.max(0, time);

    // Multi-slot: find which clip should be active at the target time
    Object.keys(characters).forEach(function(sid) {
      var ch = characters[sid];
      if (!ch.mixer || !ch.animQueue || ch.animQueue.length === 0) return;

      var cumTime = 0;
      var targetIdx = 0;
      var localTime = currentTime;
      for (var i = 0; i < ch.animQueue.length; i++) {
        var aid = ch.animQueue[i];
        if (!ch.animations[aid]) continue;
        var dur = ch.animations[aid].clip.duration;
        if (currentTime < cumTime + dur || i === ch.animQueue.length - 1) {
          targetIdx = i;
          localTime = Math.max(0, Math.min(currentTime - cumTime, dur));
          break;
        }
        cumTime += dur;
      }

      // Activate the target clip FIRST (keeps binding useCount > 0)
      var targetAid = ch.animQueue[targetIdx];
      var targetAnim = ch.animations[targetAid];
      if (targetAnim && targetAnim.action) {
        targetAnim.action.reset();
        targetAnim.action.weight = 1;
        targetAnim.action.time = localTime;
        targetAnim.action.enabled = true;
        targetAnim.action.clampWhenFinished = true;
        targetAnim.action.setLoop(THREE.LoopOnce, 1);
        targetAnim.action.play();
      }

      // Disable + stop all non-target clips (don't touch weight)
      ch.animQueue.forEach(function(aid, idx) {
        if (idx === targetIdx) return;
        if (!ch.animations[aid] || !ch.animations[aid].action) return;
        var a = ch.animations[aid].action;
        a.enabled = false;
        a.stop();
      });

      _slotActiveClipIdx[sid] = targetIdx;
      ch.mixer.update(0);
    });

    // Single character: same logic
    if (mixer && animQueue && animQueue.length > 0) {
      var cumTime = 0;
      var targetIdx = 0;
      var localTime = currentTime;
      for (var i = 0; i < animQueue.length; i++) {
        var aid = animQueue[i];
        if (!animations[aid]) continue;
        var dur = animations[aid].clip.duration;
        if (currentTime < cumTime + dur || i === animQueue.length - 1) {
          targetIdx = i;
          localTime = Math.max(0, Math.min(currentTime - cumTime, dur));
          break;
        }
        cumTime += dur;
      }

      var targetAid = animQueue[targetIdx];
      var targetAnim = animations[targetAid];
      if (targetAnim && targetAnim.action) {
        targetAnim.action.reset();
        targetAnim.action.weight = 1;
        targetAnim.action.time = localTime;
        targetAnim.action.enabled = true;
        targetAnim.action.clampWhenFinished = true;
        targetAnim.action.setLoop(THREE.LoopOnce, 1);
        targetAnim.action.play();
      }

      animQueue.forEach(function(aid, idx) {
        if (idx === targetIdx) return;
        if (!animations[aid] || !animations[aid].action) return;
        var a = animations[aid].action;
        a.enabled = false;
        a.stop();
      });

      _slotActiveClipIdx['single'] = targetIdx;
      mixer.update(0);
    }

    updateHUD();
  }

  // ── Canvas recording (MediaRecorder → WebM; requires preserveDrawingBuffer) ─
  var canvasRecorder = null;
  var canvasRecordChunks = [];
  var canvasRecordStream = null;
  var canvasRecordingActive = false;
  var canvasRecordDiscardOnStop = false;
  var canvasRecordDiscardMessage = '';

  function pickRecorderMime() {
    var candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    for (var i = 0; i < candidates.length; i++) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(candidates[i])) {
        return candidates[i];
      }
    }
    return '';
  }

  function finalizeCanvasRecordStream() {
    if (canvasRecordStream) {
      try {
        canvasRecordStream.getTracks().forEach(function(t) { t.stop(); });
      } catch (_) {}
      canvasRecordStream = null;
    }
  }

  function startCanvasRecording() {
    if (typeof MediaRecorder === 'undefined') {
      parent.postMessage({ type: 'RECORDING_ERROR', message: 'MediaRecorder not supported in this browser' }, '*');
      return;
    }
    if (canvasRecordingActive) return;

    canvasRecordChunks = [];
    canvasRecordDiscardOnStop = false;
    canvasRecordDiscardMessage = '';

    var stream = renderer.domElement.captureStream(60);
    canvasRecordStream = stream;

    var mimeHint = pickRecorderMime();
    var savedMime = mimeHint || 'video/webm';
    try {
      canvasRecorder = mimeHint
        ? new MediaRecorder(stream, { mimeType: mimeHint, videoBitsPerSecond: 8000000 })
        : new MediaRecorder(stream);
      savedMime = canvasRecorder.mimeType || savedMime;
    } catch (e1) {
      try {
        canvasRecorder = new MediaRecorder(stream);
        savedMime = canvasRecorder.mimeType || 'video/webm';
      } catch (e2) {
        finalizeCanvasRecordStream();
        parent.postMessage({ type: 'RECORDING_ERROR', message: (e2 && e2.message) || 'MediaRecorder failed' }, '*');
        return;
      }
    }

    canvasRecorder.ondataavailable = function(ev) {
      if (ev.data && ev.data.size > 0) canvasRecordChunks.push(ev.data);
    };

    canvasRecorder.onstop = function() {
      var blob = new Blob(canvasRecordChunks, { type: savedMime || 'video/webm' });
      canvasRecordChunks = [];
      canvasRecorder = null;
      canvasRecordingActive = false;
      finalizeCanvasRecordStream();
      if (canvasRecordDiscardOnStop) {
        canvasRecordDiscardOnStop = false;
        parent.postMessage({ type: 'RECORDING_ERROR', message: canvasRecordDiscardMessage || 'Recording cancelled' }, '*');
        return;
      }
      parent.postMessage({ type: 'RECORDING_COMPLETE', blob: blob, mimeType: blob.type || savedMime }, '*');
    };

    canvasRecordingActive = true;
    try {
      canvasRecorder.start(100);
    } catch (e3) {
      canvasRecordingActive = false;
      canvasRecorder = null;
      finalizeCanvasRecordStream();
      parent.postMessage({ type: 'RECORDING_ERROR', message: (e3 && e3.message) || 'recorder.start failed' }, '*');
      return;
    }

    var multiSlotMode = Object.keys(characters).some(function(sid) { return characters[sid].animQueue && characters[sid].animQueue.length > 0; });
    if (multiSlotMode) {
      playAllSlots();
    } else {
      playAll();
    }

    if (!multiSlotMode && !mixer) {
      canvasRecordDiscardOnStop = true;
      canvasRecordDiscardMessage = 'No character loaded — cannot record.';
      try {
        if (canvasRecorder && canvasRecorder.state === 'recording') canvasRecorder.stop();
      } catch (_) {
        canvasRecordingActive = false;
        canvasRecorder = null;
        finalizeCanvasRecordStream();
        parent.postMessage({ type: 'RECORDING_ERROR', message: canvasRecordDiscardMessage }, '*');
      }
      return;
    }

    if (totalDuration <= 0) {
      canvasRecordDiscardOnStop = true;
      canvasRecordDiscardMessage = 'No animations to record — load a character and animations first.';
      try {
        if (canvasRecorder && canvasRecorder.state === 'recording') canvasRecorder.stop();
      } catch (_) {
        canvasRecordingActive = false;
        canvasRecorder = null;
        finalizeCanvasRecordStream();
        parent.postMessage({ type: 'RECORDING_ERROR', message: canvasRecordDiscardMessage }, '*');
      }
    }
  }

  function stopCanvasRecordingManual() {
    if (!canvasRecorder || canvasRecorder.state !== 'recording') {
      canvasRecordingActive = false;
      finalizeCanvasRecordStream();
      return;
    }
    try {
      if (canvasRecorder.requestData) canvasRecorder.requestData();
    } catch (_) {}
    try {
      canvasRecorder.stop();
    } catch (e) {
      canvasRecordingActive = false;
      canvasRecorder = null;
      finalizeCanvasRecordStream();
      parent.postMessage({ type: 'RECORDING_ERROR', message: (e && e.message) || 'Stop recording failed' }, '*');
    }
  }

  // ── Camera presets ────────────────────────────────────────────────────────
  function applyCamera(preset) {
    var dist = 3.5;
    var targets = {
      front: new THREE.Vector3(0, 0, dist),
      back:  new THREE.Vector3(0, 0, -dist),
      side:  new THREE.Vector3(dist, 0, 0),
      top:   new THREE.Vector3(0, dist * 1.5, 0.001),
      iso:   new THREE.Vector3(dist * 0.8, dist * 0.8, dist * 0.8),
    };
    var pos = targets[preset] || targets.iso;
    camera.position.set(pos.x, pos.y + 0.8, pos.z);
    controls.target.set(0, 0.8, 0);
    controls.update();
  }

  // ── Skinning diagnostic ─────────────────────────────────────────────────
  function runSkinningDiagnostic() {
    // Collect all roots to traverse: single character + all multi-slot characters
    var roots = [];
    if (characterRoot) roots.push({ label: 'character', root: characterRoot });
    Object.keys(characters).forEach(function(sid) {
      if (characters[sid].root) roots.push({ label: 'slot-' + sid, root: characters[sid].root });
    });
    if (roots.length === 0) {
      parent.postMessage({ type: 'SKINNING_REPORT', report: { error: 'No character loaded' } }, '*');
      return;
    }
    var meshes = [];
    var meshIndex = 0;
    roots.forEach(function(rootEntry) {
    rootEntry.root.traverse(function(node) {
      if (!(node.isMesh || node.isSkinnedMesh)) return;
      var geo = node.geometry;
      if (!geo || !geo.attributes || !geo.attributes.position) return;

      var entry = {
        index: meshIndex++,
        name: node.name || '(unnamed)',
        visible: node.visible,
        isSkinned: !!node.isSkinnedMesh,
        vertexCount: geo.attributes.position.count,
        boneCount: 0,
        sentinelCount: 0,
        zeroWeightCount: 0,
        validCount: 0,
        bone0DominantCount: 0,
        identityInverseCount: 0,
        topBones: [],
        hasSkinIdx: false,
        hasSkinWt: false
      };

      if (!node.isSkinnedMesh || !node.skeleton) {
        entry.validCount = entry.vertexCount;
        meshes.push(entry);
        return;
      }

      var skel    = node.skeleton;
      var skinIdx = geo.attributes.skinIndex;
      var skinWt  = geo.attributes.skinWeight;
      entry.boneCount = skel.bones ? skel.bones.length : 0;
      entry.hasSkinIdx = !!skinIdx;
      entry.hasSkinWt  = !!skinWt;

      if (!skinIdx) {
        entry.validCount = entry.vertexCount;
        meshes.push(entry);
        return;
      }

      var idxArr   = skinIdx.array;
      var wtArr    = skinWt ? skinWt.array : null;
      var numVerts = skinIdx.count;
      var numBones = entry.boneCount;
      var boneCounts = {};

      // Count identity boneInverses
      if (skel.boneInverses) {
        for (var bi = 0; bi < skel.boneInverses.length; bi++) {
          var ie = skel.boneInverses[bi].elements;
          var nearIdent = (
            Math.abs(ie[1])  < 0.01 && Math.abs(ie[2])  < 0.01 &&
            Math.abs(ie[4])  < 0.01 && Math.abs(ie[6])  < 0.01 &&
            Math.abs(ie[8])  < 0.01 && Math.abs(ie[9])  < 0.01 &&
            Math.abs(ie[12]) < 0.05 && Math.abs(ie[13]) < 0.05 && Math.abs(ie[14]) < 0.05
          );
          if (nearIdent) entry.identityInverseCount++;
        }
      }

      for (var vi = 0; vi < numVerts; vi++) {
        var b = vi * 4;
        var hasSentinel = (
          idxArr[b]   < 0 || idxArr[b]   >= numBones ||
          idxArr[b+1] < 0 || idxArr[b+1] >= numBones ||
          idxArr[b+2] < 0 || idxArr[b+2] >= numBones ||
          idxArr[b+3] < 0 || idxArr[b+3] >= numBones
        );

        if (hasSentinel) {
          entry.sentinelCount++;
          continue;
        }

        if (wtArr) {
          var wSum = wtArr[b] + wtArr[b+1] + wtArr[b+2] + wtArr[b+3];
          if (wSum < 0.0001) {
            entry.zeroWeightCount++;
            continue;
          }
          // Check bone 0 dominance
          if (idxArr[b] === 0 && wtArr[b] > 0.9) {
            entry.bone0DominantCount++;
          }
          // Track bone usage (primary bone = highest weight)
          var maxW = -1, maxBI = 0;
          for (var ch = 0; ch < 4; ch++) {
            if (wtArr[b + ch] > maxW) { maxW = wtArr[b + ch]; maxBI = idxArr[b + ch]; }
          }
          boneCounts[maxBI] = (boneCounts[maxBI] || 0) + 1;
        }
        entry.validCount++;
      }

      // Top 5 bones by vertex count
      var boneEntries = Object.keys(boneCounts).map(function(k) {
        var bi = parseInt(k);
        var boneName = (skel.bones[bi] && skel.bones[bi].name) || ('bone_' + bi);
        return { index: bi, name: boneName, count: boneCounts[k] };
      });
      boneEntries.sort(function(a, b) { return b.count - a.count; });
      entry.topBones = boneEntries.slice(0, 8);

      meshes.push(entry);
    });
    }); // end roots.forEach

    var preCensus = (characterRoot && characterRoot.userData && characterRoot.userData._preCensus) || null;
    var renormalized = (characterRoot && characterRoot.userData && characterRoot.userData._renormCount) || 0;
    var report = {
      meshCount: meshes.length,
      totalVerts: meshes.reduce(function(s, m) { return s + m.vertexCount; }, 0),
      totalSentinel: meshes.reduce(function(s, m) { return s + m.sentinelCount; }, 0),
      totalZeroWeight: meshes.reduce(function(s, m) { return s + m.zeroWeightCount; }, 0),
      totalValid: meshes.reduce(function(s, m) { return s + m.validCount; }, 0),
      totalBone0Dominant: meshes.reduce(function(s, m) { return s + m.bone0DominantCount; }, 0),
      totalRenormalized: renormalized,
      scaleApplied: !!(charTransform && charTransform.scaleFactor !== 1),
      scaleFactor: charTransform ? charTransform.scaleFactor : 1,
      preCensus: preCensus,
      meshes: meshes
    };
    console.log('[ThreeViewer] Skinning Diagnostic:', report);
    parent.postMessage({ type: 'SKINNING_REPORT', report: report }, '*');
  }

  // ── Mesh visibility toggle ────────────────────────────────────────────────
  function toggleMeshByIndex(idx) {
    if (!characterRoot) return;
    var mi = 0;
    var toggled = null;
    characterRoot.traverse(function(node) {
      if (!(node.isMesh || node.isSkinnedMesh)) return;
      if (!node.geometry || !node.geometry.attributes || !node.geometry.attributes.position) return;
      if (mi === idx) {
        node.visible = !node.visible;
        toggled = { index: idx, name: node.name, visible: node.visible };
      }
      mi++;
    });
    if (toggled) parent.postMessage({ type: 'MESH_TOGGLED', mesh: toggled }, '*');
  }

  // ── T-pose freeze ─────────────────────────────────────────────────────────
  var frozenTpose = false;
  function freezeTpose(enabled) {
    frozenTpose = !!enabled;
    if (frozenTpose) {
      // Stop single-character mixer
      if (mixer) mixer.stopAllAction();
      if (characterRoot && masterSkeleton && Object.keys(bindPoseStore).length > 0) {
        masterSkeleton.bones.forEach(function(bone) {
          var saved = bindPoseStore[bone.name];
          if (!saved) return;
          bone.position.copy(saved.pos);
          bone.quaternion.copy(saved.quat);
          bone.scale.copy(saved.scl);
        });
        characterRoot.updateMatrixWorld(true);
      }
      // Stop all multi-slot mixers
      Object.keys(characters).forEach(function(sid) {
        var ch = characters[sid];
        if (ch.mixer) ch.mixer.stopAllAction();
        ch.playing = false;
      });
      playing = false;
      slotsPlaying = false;
      currentTime = 0;
      parent.postMessage({ type: 'TPOSE_FROZEN', enabled: true }, '*');
    } else if (!frozenTpose) {
      rebuildMixer();
      parent.postMessage({ type: 'TPOSE_FROZEN', enabled: false }, '*');
    }
  }

  // ── Skinning on/off toggle ──────────────────────────────────────────────
  var skinningDisabled = false;
  function toggleSkinning() {
    skinningDisabled = !skinningDisabled;
    // Collect all roots: single character + all multi-slot characters
    var roots = [];
    if (characterRoot) roots.push(characterRoot);
    Object.keys(characters).forEach(function(sid) {
      if (characters[sid].root) roots.push(characters[sid].root);
    });
    if (roots.length === 0) return;
    roots.forEach(function(root) {
    root.traverse(function(node) {
      if (!node.geometry) return;
      if (skinningDisabled) {
        if (node.isSkinnedMesh) {
          node._wasSkinned = true;
          node.isSkinnedMesh = false;
        }
      } else {
        if (node._wasSkinned) {
          node.isSkinnedMesh = true;
          delete node._wasSkinned;
        }
      }
    });
    }); // end roots.forEach
    // Also check layers
    Object.keys(characterLayers).forEach(function(key) {
      var layer = characterLayers[key];
      if (!layer || layer === characterRoot) return;
      layer.traverse(function(node) {
        if (!node.geometry) return;
        if (skinningDisabled) {
          if (node.isSkinnedMesh) {
            node._wasSkinned = true;
            node.isSkinnedMesh = false;
          }
        } else {
          if (node._wasSkinned) {
            node.isSkinnedMesh = true;
            delete node._wasSkinned;
          }
        }
      });
    });
    parent.postMessage({ type: 'SKINNING_TOGGLED', disabled: skinningDisabled }, '*');
  }

  // ── postMessage handler ───────────────────────────────────────────────────
  window.addEventListener('message', function(evt) {
    var msg = evt.data;
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'LOAD_CHARACTER':
        loadCharacter(msg.name, msg.arrayBuffer, msg.format);
        break;
      case 'LOAD_CHARACTER_LAYER':
        loadCharacterLayer(msg.layerKey || 'layer', msg.name, msg.arrayBuffer, msg.format);
        break;
      case 'LOAD_ANIMATION':
        loadAnimation(msg.id, msg.name, msg.arrayBuffer, msg.slot);
        break;
      case 'LOAD_CHARACTER_SLOT':
        loadCharacterSlot(msg.slotId, msg.name, msg.arrayBuffer || msg.buffer, msg.format);
        break;
      case 'CLEAR_SLOT':
        clearSlot(msg.slotId);
        break;
      case 'LOAD_ANIMATION_SLOT':
        loadAnimationSlot(msg.slotId, msg.id, msg.name, msg.arrayBuffer || msg.buffer);
        break;
      case 'PLAY_ALL_SLOTS':
        playAllSlots();
        break;
      case 'SET_HOLODECK':
        if (msg.enabled) enableHolodeck(); else disableHolodeck();
        break;
      case 'SET_SOCKET_LAYOUT':
        console.log('[ThreeViewer:Socket] SET_SOCKET_LAYOUT received with', msg.sockets ? msg.sockets.length : 0, 'sockets');
        _pendingSocketLayout = msg.sockets;
        _socketLayoutApplied = false;
        applySocketLayout(msg.sockets);
        break;
      case 'PREVIEW_SOCKET_MARKERS':
        console.log('[ThreeViewer:Socket] PREVIEW_SOCKET_MARKERS received with', msg.sockets ? msg.sockets.length : 0, 'sockets');
        showSocketPreviewMarkers(msg.sockets);
        break;
      case 'CLEAR_SOCKET_MARKERS':
        console.log('[ThreeViewer:Socket] CLEAR_SOCKET_MARKERS received');
        clearSocketMarkers();
        break;
      case 'REMOVE_ANIMATION':
        removeAnimation(msg.id);
        break;
      case 'LOAD_PROP':
        loadProp(msg.id, msg.name, msg.arrayBuffer);
        break;
      case 'REMOVE_PROP':
        removeProp(msg.id);
        break;
      case 'SELECT_PROP':
        selectProp(msg.id);
        break;
      case 'PLAY':
        // If multi-slot characters are loaded, play those; otherwise single-character
        if (Object.keys(characters).some(function(sid) { return characters[sid].animQueue && characters[sid].animQueue.length > 0; })) {
          playAllSlots();
        } else {
          playAll();
        }
        break;
      case 'PAUSE':
        pausePlay();
        break;
      case 'STOP':
        stopPlay();
        break;
      case 'SEEK':
        seekTo(msg.time);
        break;
      case 'SET_TRANSFORM_MODE':
        transformCtrl.setMode(msg.mode);
        var el = document.getElementById('ov-mode');
        if (el) el.textContent = msg.mode;
        break;
      case 'SET_CAMERA':
        applyCamera(msg.preset);
        break;
      case 'SET_BG_COLOR':
        renderer.setClearColor(msg.color);
        if (scene.fog) scene.fog.color.set(msg.color);
        break;
      case 'TOGGLE_LAYER':
        var lk = msg.layerKey;
        var target = characterLayers[lk];
        if (target) {
          target.visible = !target.visible;
          parent.postMessage({ type: 'LAYER_TOGGLED', layerKey: lk, visible: target.visible }, '*');
        } else if (lk === 'body' && characterRoot) {
          characterRoot.visible = !characterRoot.visible;
          parent.postMessage({ type: 'LAYER_TOGGLED', layerKey: 'body', visible: characterRoot.visible }, '*');
        }
        break;
      case 'SELECT_CHARACTER':
        if (characterRoot) {
          transformCtrl.attach(characterRoot);
          selectedSlotId = null;
          selectedPropId = null;
          parent.postMessage({ type: 'CHARACTER_SELECTED' }, '*');
        } else {
          // Multi-slot: select first available slot root
          var firstSid = Object.keys(characters)[0];
          if (firstSid && characters[firstSid].root) {
            transformCtrl.attach(characters[firstSid].root);
            selectedSlotId = parseInt(firstSid, 10);
            selectedPropId = null;
            parent.postMessage({ type: 'SLOT_SELECTED', slotId: selectedSlotId }, '*');
          }
        }
        break;
      case 'SELECT_SLOT':
        selectSlot(msg.slotId);
        break;
      case 'DESELECT_ALL':
        transformCtrl.detach();
        selectedSlotId = null;
        selectedPropId = null;
        parent.postMessage({ type: 'ALL_DESELECTED' }, '*');
        break;
      case 'TOGGLE_SKELETON':
        if (skeletonHelper) {
          skeletonHelper.visible = !skeletonHelper.visible;
          parent.postMessage({ type: 'SKELETON_TOGGLED', visible: skeletonHelper.visible }, '*');
        }
        break;
      case 'START_RECORDING':
        startCanvasRecording();
        break;
      case 'STOP_RECORDING':
        stopCanvasRecordingManual();
        break;

      case 'SKINNING_DIAGNOSTIC':
        runSkinningDiagnostic();
        break;

      case 'TOGGLE_MESH':
        toggleMeshByIndex(msg.meshIndex);
        break;

      case 'FREEZE_TPOSE':
        freezeTpose(msg.enabled);
        break;

      case 'TOGGLE_SKINNING':
        toggleSkinning();
        break;

      case 'SET_VANILLA_MODE':
        vanillaMode = !!msg.enabled;
        parent.postMessage({ type: 'VANILLA_MODE_SET', enabled: vanillaMode }, '*');
        break;

      case 'DUMP_SKINNING_STATE':
        if (characterRoot) {
          dumpSkinningState(msg.label || 'manual');
        }
        if (Object.keys(characters).length > 0) {
          dumpSlotSkinningState(msg.label || 'manual');
        }
        if (!characterRoot && Object.keys(characters).length === 0) {
          parent.postMessage({ type: 'SKINNING_DEBUG', report: { label: msg.label || 'manual', note: 'No characters loaded' } }, '*');
        }
        break;
    }
  });

  // ── Render loop ───────────────────────────────────────────────────────────
  var frameCount = 0;
  function animate() {
    requestAnimationFrame(animate);
    var delta = clock.getDelta();
    controls.update();

    // Single-character playback
    if (playing && mixer && !frozenTpose) {
      if (!_rootBoneCache['single'] && characterRoot) _rootBoneCache['single'] = _findRootBone(characterRoot);

      mixer.update(delta);
      applyStitchFreezeAll();

      // Detect clip completion for single-character path
      var sActiveIdx = _slotActiveClipIdx['single'];
      if (sActiveIdx != null && animQueue && sActiveIdx < animQueue.length) {
        var sAid = animQueue[sActiveIdx];
        var sAnim = sAid ? animations[sAid] : null;
        if (sAnim && sAnim.action && sAnim.action.paused && sActiveIdx + 1 < animQueue.length) {
          _advanceClip('single', sActiveIdx, sActiveIdx + 1);
        }
        // Clean up faded-out clips from previous cross-fades
        animQueue.forEach(function(qid, qIdx) {
          if (qIdx === _slotActiveClipIdx['single']) return;
          var qa = animations[qid] && animations[qid].action;
          if (qa && !qa.enabled && qa.isRunning && qa.isRunning()) qa.stop();
        });
      }
      stitchRecorderCapture();
      stitchRecorderDump();
      currentTime += delta;
      checkTransitionBoundaries(currentTime);
      if (currentTime > totalDuration && totalDuration > 0) {
        currentTime = totalDuration;
        playing = false;
        if (canvasRecorder && canvasRecorder.state === 'recording') {
          try {
            if (canvasRecorder.requestData) canvasRecorder.requestData();
            canvasRecorder.stop();
          } catch (_) {}
        }
        parent.postMessage({ type: 'PLAYBACK_ENDED' }, '*');
      }
      frameCount++;
      if (frameCount % 3 === 0) {
        parent.postMessage({ type: 'TIME_UPDATE', time: currentTime }, '*');
        updateHUD();
      }
      if (_debugFirstAnimFrame) {
        _debugFirstAnimFrame = false;
        dumpAnimFirstFrame();
      }
    }

    // Multi-slot playback — update all slot mixers and track global time
    if (slotsPlaying && !frozenTpose) {
      var anyActive = false;

      Object.keys(characters).forEach(function(sid) {
        if (!_rootBoneCache[sid] && characters[sid].root) _rootBoneCache[sid] = _findRootBone(characters[sid].root);
      });

      Object.keys(characters).forEach(function(sid) {
        var ch = characters[sid];
        if (ch.mixer && ch.playing) {
          ch.mixer.update(delta);
          anyActive = true;
        }
      });
      applyStitchFreezeAll();

      // Detect clip completion: check if the active action is paused (clamped at end)
      Object.keys(characters).forEach(function(sid) {
        var ch = characters[sid];
        var activeIdx = _slotActiveClipIdx[sid];
        if (activeIdx == null || !ch.animQueue) return;
        var aid = ch.animQueue[activeIdx];
        if (!aid || !ch.animations[aid]) return;
        var activeAction = ch.animations[aid].action;
        if (!activeAction) return;
        if (activeAction.paused && activeIdx + 1 < ch.animQueue.length) {
          _advanceClip(sid, activeIdx, activeIdx + 1);
        }
        // Clean up faded-out clips from previous cross-fades
        ch.animQueue.forEach(function(qid, qIdx) {
          if (qIdx === _slotActiveClipIdx[sid]) return;
          var qa = ch.animations[qid] && ch.animations[qid].action;
          if (qa && !qa.enabled && qa.isRunning && qa.isRunning()) qa.stop();
        });
      });

      // Stitch frame recorder: capture AFTER all corrections so we see final rendered positions
      stitchRecorderCapture();
      stitchRecorderDump();

      // Periodic and ROOT-JUMP logs removed — stitch recorder provides
      // frame-by-frame root+pelvis data around each boundary.
      currentTime += delta;
      if (currentTime > totalDuration && totalDuration > 0) {
        currentTime = totalDuration;
        slotsPlaying = false;
        Object.keys(characters).forEach(function(sid) { characters[sid].playing = false; });
        if (canvasRecorder && canvasRecorder.state === 'recording') {
          try {
            if (canvasRecorder.requestData) canvasRecorder.requestData();
            canvasRecorder.stop();
          } catch (_) {}
        }
        parent.postMessage({ type: 'PLAYBACK_ENDED' }, '*');
      }
      frameCount++;
      if (frameCount % 3 === 0) {
        parent.postMessage({ type: 'TIME_UPDATE', time: currentTime }, '*');
        updateHUD();
      }
      // Auto-debug: first frame dump for multi-slot
      if (_debugFirstAnimFrame) {
        _debugFirstAnimFrame = false;
        dumpSlotAnimFirstFrame();
      }
      // Auto-debug: detect clip transition boundaries for stutter diagnosis
      checkTransitionBoundaries(currentTime);
    } else if (!slotsPlaying) {
      // Still let slot mixers run if individually playing (e.g. preview)
      Object.keys(characters).forEach(function(sid) {
        var ch = characters[sid];
        if (ch.mixer && ch.playing && !frozenTpose) ch.mixer.update(delta);
      });
    }

    if (holodeckEnabled && holodeckGroup && holodeckGroup._hogwartsAnim) {
      var ht = performance.now() * 0.001;
      var ha = holodeckGroup._hogwartsAnim;
      for (var hci = 0; hci < ha.candles.length; hci++) {
        var hc = ha.candles[hci];
        var bob = Math.sin(ht * hc.speed + hc.phase) * 0.025;
        var sway = Math.sin(ht * hc.speed * 0.7 + hc.phase + 1.3) * 0.008;
        hc.mesh.position.y = hc.baseY + bob;
        hc.mesh.position.x += sway * 0.5;
        hc.flame.position.y = hc.baseY + 0.145 + bob;
        hc.flame.position.x = hc.mesh.position.x;
        var fscale = 0.85 + Math.sin(ht * 6 + hc.phase) * 0.2;
        hc.flame.scale.set(fscale, 0.8 + Math.random() * 0.3, fscale);
        if (hc.flameOuter) {
          hc.flameOuter.position.copy(hc.flame.position);
          hc.flameOuter.position.y -= 0.005;
          hc.flameOuter.scale.set(fscale * 1.1, 0.7 + Math.random() * 0.4, fscale * 1.1);
        }
        if (hc.light) {
          hc.light.position.y = hc.baseY + 0.2 + bob;
          hc.light.intensity = hc.lightBase + Math.sin(ht * 3.7 + hc.phase) * 0.05 + Math.sin(ht * 7.1 + hc.phase * 1.5) * 0.03;
        }
      }
      for (var hti = 0; hti < ha.torches.length; hti++) {
        var htc = ha.torches[hti];
        htc.light.intensity = htc.base + Math.sin(ht * 5.3 + htc.phase) * 0.14 + Math.sin(ht * 8.7 + htc.phase * 2) * 0.08;
        var tscale = 0.88 + Math.sin(ht * 4.1 + htc.phase) * 0.15;
        htc.flame.scale.set(tscale, 0.75 + Math.random() * 0.45, tscale);
        if (htc.flameOuter) htc.flameOuter.scale.set(tscale * 1.2, 0.6 + Math.random() * 0.5, tscale * 1.2);
      }
      if (ha.dustGeo && ha.dustVelocities) {
        var dpos = ha.dustGeo.attributes.position.array;
        for (var ddi = 0; ddi < ha.dustCount; ddi++) {
          var ix = ddi * 3;
          dpos[ix] += ha.dustVelocities[ix] + Math.sin(ht * 0.3 + ddi) * 0.0003;
          dpos[ix + 1] += ha.dustVelocities[ix + 1];
          dpos[ix + 2] += ha.dustVelocities[ix + 2] + Math.cos(ht * 0.2 + ddi) * 0.0003;
          if (dpos[ix + 1] > 5.5) dpos[ix + 1] = 0.5;
          if (dpos[ix + 1] < 0.3) dpos[ix + 1] = 5.2;
          var ddist = Math.sqrt(dpos[ix] * dpos[ix] + dpos[ix + 2] * dpos[ix + 2]);
          if (ddist > 6.5) { dpos[ix] *= 0.95; dpos[ix + 2] *= 0.95; }
        }
        ha.dustGeo.attributes.position.needsUpdate = true;
      }
    }

    renderer.render(scene, camera);
  }

  // Version watermark for cache verification
  var _verDiv = document.createElement('div');
  _verDiv.textContent = 'v2.45.0';
  _verDiv.style.cssText = 'position:fixed;bottom:4px;right:8px;font:bold 11px monospace;color:#0ff;opacity:0.6;pointer-events:none;z-index:9999;text-shadow:0 0 4px #000';
  document.body.appendChild(_verDiv);

  setBar(100);
  setTimeout(function() {
    document.getElementById('loading').style.display = 'none';
    document.getElementById('empty').style.display = 'flex';
    animate();
    parent.postMessage({ type: 'READY' }, '*');
  }, 200);
}
`;
}

// ---------------------------------------------------------------------------
// React component
// ---------------------------------------------------------------------------
var ThreeViewer = memo(function ThreeViewer({
  // Callbacks
  onReady,
  onTimeUpdate,
  onDurationChange,
  onPlaybackEnded,
  onRecordingComplete,
  onRecordingError,
  // Ref to imperatively send messages to the iframe
  iframeRef: externalRef,
}) {
  var [status, setStatus] = useState('loading'); // 'loading' | 'ready' | 'error'
  var [loadMsg, setLoadMsg] = useState('Loading Three.js libraries…');
  var iframeRef = useRef(null);

  // Expose sendMsg so parent can imperatively post to the iframe.
  // ArrayBuffers are placed in the transferable list so WebView2 doesn't need to
  // deep-clone them — this prevents silent failures with large GLB files.
  useEffect(function() {
    if (externalRef) externalRef.current = {
      send: function(msg) {
        if (iframeRef.current && iframeRef.current.contentWindow) {
          var transferables = [];
          if (msg.arrayBuffer instanceof ArrayBuffer) transferables.push(msg.arrayBuffer);
          if (msg.buffer instanceof ArrayBuffer) transferables.push(msg.buffer);
          try {
            iframeRef.current.contentWindow.postMessage(msg, '*', transferables);
          } catch (_) {
            // Fallback: send without transfer list (structured clone) if transfer fails
            iframeRef.current.contentWindow.postMessage(msg, '*');
          }
        }
      },
    };
  }, [externalRef]);

  // Load Three.js libs from share as blob URLs, then build srcdoc
  var [srcdoc, setSrcdoc] = useState('');

  useEffect(function() {
    var cancelled = false;
    async function init() {
      try {
        setLoadMsg('Reading three.min.js (609 KB)…');
        var threeJs = await readShareFile('three.min.js');
        if (cancelled) return;
        setLoadMsg('Reading GLTFLoader.js…');
        var gltfJs = await readShareFile('GLTFLoader.js');
        if (cancelled) return;
        setLoadMsg('Reading fflate.min.js…');
        var fflateJs = await readShareFile('fflate.min.js');
        if (cancelled) return;
        setLoadMsg('Reading FBXLoader.js…');
        var fbxJs = await readShareFile('FBXLoader.js');
        if (cancelled) return;
        setLoadMsg('Reading OrbitControls.js…');
        var orbitJs = await readShareFile('OrbitControls.js');
        if (cancelled) return;
        setLoadMsg('Reading TransformControls.js…');
        var tcJs = await readShareFile('TransformControls.js');
        if (cancelled) return;

        setLoadMsg('Building scene…');
        // Inline the raw JS text directly into the srcdoc to avoid
        // Tauri WebView2's blob URL restriction inside iframe contexts.
        setSrcdoc(buildSrcdoc({
          three: threeJs,
          gltfLoader: gltfJs,
          fflate: fflateJs,
          fbxLoader: fbxJs,
          orbitControls: orbitJs,
          transformControls: tcJs,
        }));
      } catch (e) {
        if (cancelled) return;
        console.error('[ThreeViewer] lib load error', e);
        setStatus('error');
        setLoadMsg('Failed to load Three.js: ' + (e.message || e));
      }
    }
    init();
    return function() { cancelled = true; };
  }, []);

  // Listen for messages from the iframe
  useEffect(function() {
    function onMsg(evt) {
      var msg = evt.data;
      if (!msg || !msg.type) return;
      // Only handle messages from our iframe
      if (iframeRef.current && evt.source !== iframeRef.current.contentWindow) return;
      switch (msg.type) {
        case 'READY':
          setStatus('ready');
          if (onReady) onReady();
          break;
        case 'TIME_UPDATE':
          if (onTimeUpdate) onTimeUpdate(msg.time);
          break;
        case 'DURATION':
          if (onDurationChange) onDurationChange(msg.seconds);
          break;
        case 'PLAYBACK_ENDED':
          if (onPlaybackEnded) onPlaybackEnded();
          break;
        case 'RECORDING_COMPLETE':
          if (onRecordingComplete && msg.blob) onRecordingComplete(msg.blob, msg.mimeType);
          break;
        case 'RECORDING_ERROR':
          if (onRecordingError) onRecordingError(msg.message || 'Recording failed');
          break;
      }
    }
    window.addEventListener('message', onMsg);
    return function() { window.removeEventListener('message', onMsg); };
  }, [onReady, onTimeUpdate, onDurationChange, onPlaybackEnded, onRecordingComplete, onRecordingError]);

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', background: '#0d1117', borderRadius: 6, overflow: 'hidden' }}>
      {/* Loader overlay */}
      {status !== 'ready' && (
        <div style={{
          position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center',
          background: '#0d1117', color: status === 'error' ? '#f87171' : '#60a5fa',
          fontSize: 13, gap: 10, zIndex: 5,
        }}>
          {status === 'error'
            ? <span>⚠ {loadMsg}</span>
            : <>
                <span>{loadMsg}</span>
                <div style={{ width: 160, height: 3, background: '#1e293b', borderRadius: 2 }}>
                  <div style={{ height: '100%', background: '#3b82f6', borderRadius: 2, width: srcdoc ? '80%' : '30%', transition: 'width 0.4s' }} />
                </div>
              </>
          }
        </div>
      )}

      {/* The Three.js iframe */}
      {srcdoc && (
        <iframe
          ref={iframeRef}
          srcDoc={srcdoc}
          sandbox="allow-scripts"
          style={{
            width: '100%', height: '100%',
            border: 'none',
            opacity: status === 'ready' ? 1 : 0,
            transition: 'opacity 0.3s',
          }}
          title="3D Animation Viewer"
        />
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Helpers for the parent component to load GLBs into the viewer
// ---------------------------------------------------------------------------

// Read a binary file (GLB) as ArrayBuffer using PowerShell base64 bridge.
// marketplace_read_text_file is UTF-8 only and corrupts binary data.
// run_powershell returns { exit_code, stdout, stderr } — always extract .stdout
async function readGlbAsArrayBuffer(filePath) {
  var safe = filePath.replace(/'/g, "''");
  var script = "[Convert]::ToBase64String([System.IO.File]::ReadAllBytes('" + safe + "'))";
  var b64 = null;
  if (window.appAPI && window.appAPI.readLocalFileBase64) {
    // Host helper already handles the PowerShell call and .stdout extraction
    b64 = await window.appAPI.readLocalFileBase64(filePath);
  } else if (window.appAPI && window.appAPI.tauriInvoke) {
    var r = await window.appAPI.tauriInvoke('run_powershell', { script });
    // r is { exit_code, stdout, stderr } — extract stdout
    b64 = (r && r.stdout) ? r.stdout.trim() : null;
  } else {
    throw new Error('No binary file read API available');
  }
  if (!b64) throw new Error('Empty response reading ' + filePath);
  var bin = atob(b64);
  var arr = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr.buffer;
}

// Alias: readGlbAsArrayBuffer reads any binary file (GLB or FBX) via base64 bridge
var readFileAsArrayBuffer = readGlbAsArrayBuffer;
export { ThreeViewer, readGlbAsArrayBuffer, readFileAsArrayBuffer };
export default ThreeViewer;
