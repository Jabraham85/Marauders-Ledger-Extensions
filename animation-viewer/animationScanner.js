/**
 * animationScanner.js
 * Recursively scans a UE Content directory for animation assets.
 * Parses station naming conventions, classifies _anm sub-animations,
 * groups into ARKs, and computes animation scores.
 *
 * Naming convention (from sundance-station-naming-conventions rule):
 *   <Prefix>_Station_<SitType>[Transition]_<SlotConfig>_<PropType>_[CharacterTag_]<BehaviorName>
 *
 * Uses: window.appAPI (marketplace_read_dir via callTauriCommand)
 */

// ---------------------------------------------------------------------------
// Constants from naming conventions
// ---------------------------------------------------------------------------

const PREFIXES = ['DA', 'VPAK', 'ARK', 'SR'];

const SIT_TYPES = [
  'SitNormal', 'SitHigh', 'SitLow', 'SitMed', 'SitSlide',
  'SitStepOver', 'SitLedge', 'FS',
];

const TRANSITION_SUFFIXES = ['SitHigh', 'SitLow', 'StandFwd'];

const SLOT_CONFIGS = ['1P', '2P', '3P', '4P', '1x1P', '2x1P', '2x2P'];

const PROP_TYPES = [
  'Bench', 'ArmChair', 'Couch', 'Chair', 'Bed', 'Stairs',
  'WindowBench', 'Desk', 'Log', 'FS',
];

const APPROACH_DIRS = ['F', 'FL', 'FR', 'L', 'R', 'B', 'BL', 'BR'];

// _anm sub-animation suffix classifiers
const ANM_TRANSITION_RE = /_TrIn_|_TrOut_/;
const ANM_ONESHOT_RE = /_1SH_/;
const ANM_ATTENTIVE_RE = /_ATT_/;
const ANM_ACTOR_RE = /_A\d+_/;
const ANM_VARIANT_RE = /_v(\d+)_/;

// Direction suffixes that indicate this is one directional variant of a root animation.
// E.g. _F_, _FL_, _FR_, _L_, _R_, _B_, _BL_, _BR_ when used as a standalone suffix
// at the end of the name (not gender markers — those are _Male_/_Female_/Human_M/Human_F).
const ANM_DIRECTION_RE = /_(F|FL|FR|L|R|B|BL|BR)(\.|_anm|$)/;

/**
 * Determine whether a sub-animation is likely "parented" (a child/variant
 * that derives from another animation) using naming heuristics.
 *
 * Rules (conservative — false-positives show too many, false-negatives hide real ones):
 *   PARENTED if:
 *     - Has _A2_, _A3_, _A4_ actor index  (actor 1 is often the "root" in 2P; A2+ are children)
 *     - Is a gender variant that also has a non-gendered sibling
 *       (Female versions are typically parented to the Male base in most pipelines)
 *
 *   NOT PARENTED (standalone) if:
 *     - Has _A1_ (first actor — usually the root/base in a multi-person animation)
 *     - Is a transition (_TrIn_, _TrOut_) — always standalone
 *     - Is a OneShot or Attentive event response — always standalone
 *     - Is an idle variant (_v01_, _v02_) — standalone, just shuffler variants
 *     - Has no actor index and no gender override marker → base animation, non-parented
 *     - Explicitly resolved as non-parented by UE query (see ueRemoteBridge.getArkAnimations)
 *
 * When UE is connected, this heuristic is replaced by the actual parent_asset check.
 */
function isLikelyParented(anmClassification) {
  // Actor index > 1 → parented child
  if (anmClassification.isActor) {
    var m = /_A(\d+)_/.exec(anmClassification.raw || '');
    if (m && parseInt(m[1], 10) > 1) return true;
  }
  // No indicators of being a child → treat as non-parented
  return false;
}

// Asset name prefixes that indicate UE station assets
const UE_ASSET_PREFIXES_RE = /^(DA_|VPAK_|ARK_|SR_)/i;

// ---------------------------------------------------------------------------
// Scoring tables (from animation-scoring.mdc)
// ---------------------------------------------------------------------------

const SCORE = {
  people: { 1: 1, 2: 1.75, 3: 2.5, 4: 3 },
  transition: { yes: 3.5, no: 0 },
  idles: { none: 0, one: 2.5, two: 4, three: 5.5 },
  eventResponse: { none: 0, attentive: 6, oneshot: 2.5, both: 8.5 },
  gender: { male: 1, female: 1, genderless: 1, both: 2 },
};

// ---------------------------------------------------------------------------
// Asset name parser
// ---------------------------------------------------------------------------

/**
 * Parse an asset filename (no extension) into structured segments.
 * Returns null if it doesn't match station asset patterns.
 */
function parseAssetName(name) {
  // Strip path, take only the filename without extension
  const base = name.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');

  if (!UE_ASSET_PREFIXES_RE.test(base)) return null;

  const parts = base.split('_');
  if (parts.length < 3) return null;

  const result = {
    raw: base,
    prefix: null,       // DA | VPAK | ARK | SR
    sitType: null,       // SitNormal | SitHigh | ...
    transition: null,    // SitHigh | SitLow | StandFwd (optional)
    slotConfig: null,    // 1P | 2P | ...
    propType: null,      // Bench | Chair | ...
    characterTag: null,  // CHR_X | STU | ER | GNT | KID (optional)
    behaviorName: null,  // Default | FriendlyConvo | ...
    gender: null,        // M | F (from token like _M_ or Human_M_)
    isCharacterSpecific: false,
  };

  let idx = 0;

  // Prefix
  if (PREFIXES.includes(parts[idx])) {
    result.prefix = parts[idx++];
  } else {
    return null;
  }

  // Must have "Station"
  if (parts[idx] !== 'Station') return null;
  idx++;

  // SitType
  const sitMatch = SIT_TYPES.find(s => parts[idx] === s);
  if (!sitMatch) return null;
  result.sitType = sitMatch;
  idx++;

  // Optional transition suffix
  const transMatch = TRANSITION_SUFFIXES.find(t => parts[idx] === t);
  if (transMatch) {
    result.transition = transMatch;
    idx++;
  }

  // SlotConfig
  const slotMatch = SLOT_CONFIGS.find(s => parts[idx] === s);
  if (slotMatch) {
    result.slotConfig = slotMatch;
    idx++;
  }

  // PropType
  const propMatch = PROP_TYPES.find(p => parts[idx] === p);
  if (propMatch) {
    result.propType = propMatch;
    idx++;
  }

  // Optional CharacterTag (CHR_X / STU / ER / GNT / KID)
  if (parts[idx] === 'CHR' || parts[idx] === 'STU' || parts[idx] === 'ER' || parts[idx] === 'GNT' || parts[idx] === 'KID') {
    result.characterTag = parts[idx];
    result.isCharacterSpecific = true;
    idx++;
    // CHR_Name takes two tokens
    if (result.characterTag === 'CHR' && parts[idx]) {
      result.characterTag = 'CHR_' + parts[idx];
      idx++;
    }
  }

  // Gender detection from remaining tokens and full name
  if (/\bHuman_M\b|_M_|_Male_/.test(base)) result.gender = 'M';
  else if (/\bHuman_F\b|_F_|_Female_/.test(base)) result.gender = 'F';

  // BehaviorName = everything remaining joined
  result.behaviorName = parts.slice(idx).join('_') || 'Default';

  return result;
}

// ---------------------------------------------------------------------------
// _anm sub-animation classifier
// ---------------------------------------------------------------------------

/**
 * Classify a sub-animation file name (the _anm suffix patterns).
 * Returns { isTransition, isOneShot, isAttentive, isActor, variantNum, isLikelyParented, label }
 *
 * isLikelyParented: heuristic — overridden by actual UE data when available.
 * label: human-readable type label for display in the viewer.
 */
function classifyAnm(filename) {
  const base = filename.replace(/\.[^.]+$/, '');
  const result = {
    isTransition: ANM_TRANSITION_RE.test(base),
    isOneShot: ANM_ONESHOT_RE.test(base),
    isAttentive: ANM_ATTENTIVE_RE.test(base),
    isActor: ANM_ACTOR_RE.test(base),
    variantNum: (() => { const m = ANM_VARIANT_RE.exec(base); return m ? parseInt(m[1], 10) : null; })(),
    isParented: false,       // resolved: set by UE query; falls back to heuristic
    parentedHeuristic: false, // heuristic only (offline)
    label: '',
  };

  // Direction suffix (for display)
  var dirMatch = ANM_DIRECTION_RE.exec(base);
  result.direction = dirMatch ? dirMatch[1] : null;

  // Build human-readable label
  if (result.isTransition) result.label = base.includes('TrIn') ? 'Enter' : 'Exit';
  else if (result.isOneShot) result.label = 'OneShot';
  else if (result.isAttentive) result.label = 'Attentive';
  else if (result.variantNum !== null) result.label = 'Idle v' + String(result.variantNum).padStart(2, '0');
  else if (result.isActor) {
    var am = /_A(\d+)_/.exec(base);
    result.label = am ? 'Actor ' + am[1] : 'Actor';
  } else {
    result.label = 'Idle';
  }

  // Apply heuristic for parentage
  result.parentedHeuristic = isLikelyParented(result);
  result.isParented = result.parentedHeuristic; // overridden when UE data arrives

  return result;
}

/**
 * After receiving real parentage data from UE (via getArkAnimations), apply it
 * to a set of already-classified sub-animations to replace heuristic values.
 * ueAnimMap: { animName: { isParented: bool, parentName: string|null, ... } }
 */
function applyUeParentageData(subAnims, ueAnimMap) {
  for (const anm of subAnims) {
    const baseName = (anm.raw || '').replace(/\.uasset$/, '');
    if (ueAnimMap[baseName] !== undefined) {
      anm.isParented = ueAnimMap[baseName].isParented;
      anm.parentName = ueAnimMap[baseName].parentName || null;
      anm.ueResolved = true;
    }
  }
}

// ---------------------------------------------------------------------------
// ARK scoring
// ---------------------------------------------------------------------------

/**
 * Given an ARK asset record with its classified sub-animations, compute
 * People × Gender × (Transition + Idles + EventResponse) score.
 *
 * @param {object} ark  - { parsed, subAnims: [...classifyAnm results] }
 * @returns {object} scoreBreakdown
 */
function scoreArk(ark) {
  const { parsed, subAnims } = ark;

  // People multiplier from slotConfig
  const peopleCount = parsed.slotConfig ? parseInt(parsed.slotConfig.replace(/[^0-9]/g, '')[0], 10) || 1 : 1;
  const peopleMult = SCORE.people[peopleCount] || 1;

  // Gender multiplier
  let genderMult = 1;
  const hasMale = subAnims.some(a => /Human_M|_M_|_Male_/.test(a.raw || ''));
  const hasFemale = subAnims.some(a => /Human_F|_F_|_Female_/.test(a.raw || ''));
  if (hasMale && hasFemale) genderMult = SCORE.gender.both;
  else if (parsed.gender === 'M') genderMult = SCORE.gender.male;
  else if (parsed.gender === 'F') genderMult = SCORE.gender.female;
  else genderMult = SCORE.gender.genderless;

  // Transition
  const hasTransition = subAnims.some(a => a.isTransition);
  const transitionScore = hasTransition ? SCORE.transition.yes : SCORE.transition.no;

  // Idles — exclude transition, oneShot, attentive, actor files; count unique variant numbers
  const idleAnims = subAnims.filter(a => !a.isTransition && !a.isOneShot && !a.isAttentive && !a.isActor);
  const variantNums = new Set(idleAnims.map(a => a.variantNum).filter(n => n !== null));
  // If no v## tokens but base anm exists, treat as one idle
  const idleCount = variantNums.size || (idleAnims.length > 0 ? 1 : 0);
  let idleScore = SCORE.idles.none;
  if (idleCount === 1) idleScore = SCORE.idles.one;
  else if (idleCount === 2) idleScore = SCORE.idles.two;
  else if (idleCount >= 3) idleScore = SCORE.idles.three;

  // Event Response
  const hasOneShot = subAnims.some(a => a.isOneShot);
  const hasAttentive = subAnims.some(a => a.isAttentive);
  let erScore = SCORE.eventResponse.none;
  if (hasOneShot && hasAttentive) erScore = SCORE.eventResponse.both;
  else if (hasAttentive) erScore = SCORE.eventResponse.attentive;
  else if (hasOneShot) erScore = SCORE.eventResponse.oneshot;

  const base = transitionScore + idleScore + erScore;
  const total = base * peopleMult * genderMult;

  return {
    total: Math.round(total * 100) / 100,
    peopleCount,
    peopleMult,
    genderMult,
    genderLabel: hasMale && hasFemale ? 'Both' : parsed.gender === 'M' ? 'Male' : parsed.gender === 'F' ? 'Female' : 'Genderless',
    hasTransition,
    idleCount,
    hasOneShot,
    hasAttentive,
    breakdown: { transition: transitionScore, idles: idleScore, eventResponse: erScore, base },
  };
}

// ---------------------------------------------------------------------------
// Filesystem scanner
// ---------------------------------------------------------------------------

async function readDir(path) {
  try {
    const api = window.appAPI;
    if (api && api.callTauriCommand) {
      return await api.callTauriCommand('marketplace_read_dir', { path });
    }
    // Fallback: try direct invoke
    if (window.__TAURI__) {
      return await window.__TAURI__.core.invoke('marketplace_read_dir', { path });
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Recursively list all files under a directory.
 * Returns array of { name, path, isDir }
 */
async function listFilesRecursive(dirPath, maxDepth = 12, currentDepth = 0) {
  if (currentDepth > maxDepth) return [];
  const entries = await readDir(dirPath);
  if (!entries || !Array.isArray(entries)) return [];

  const results = [];
  for (const entry of entries) {
    const fullPath = entry.path || (dirPath.replace(/[\\/]$/, '') + '\\' + entry.name);
    if (entry.is_dir) {
      const children = await listFilesRecursive(fullPath, maxDepth, currentDepth + 1);
      results.push(...children);
    } else {
      results.push({ name: entry.name, path: fullPath, isDir: false });
    }
  }
  return results;
}

/**
 * Main scan function. Scans the UE Content directory and returns structured
 * animation data grouped by ARK.
 *
 * @param {string} contentRoot  - e.g. "D:\Sundance\Content"
 * @param {function} onProgress - optional callback(message, pct)
 * @returns {object} { arks, behaviors, allFiles, scannedAt, contentRoot }
 */
async function scanAnimations(contentRoot, onProgress) {
  const progress = onProgress || (() => {});

  progress('Scanning directory tree…', 5);

  // Scan under Stations subfolder if available, else full Content
  const stationsPath = contentRoot.replace(/[\\/]$/, '') + '\\Gameplay\\Stations';
  let files = await listFilesRecursive(stationsPath);

  // If Stations not found, try full Content scan
  if (!files.length) {
    progress('Stations folder not found, scanning full Content tree…', 8);
    files = await listFilesRecursive(contentRoot);
  }

  progress(`Found ${files.length} files, parsing…`, 20);

  // Filter to UE asset files (uasset or just named files with station naming)
  const assetFiles = files.filter(f => {
    const name = f.name || '';
    return UE_ASSET_PREFIXES_RE.test(name) || name.endsWith('.uasset');
  });

  progress(`Identified ${assetFiles.length} potential animation assets…`, 35);

  // Group by ARK name (strip extension)
  const arkMap = {};      // arkName -> { parsed, filePath, subAnims: [], linkedVpak, linkedDa }
  const behaviorMap = {}; // daName -> { parsed, filePath, vpaks: [], arks: [] }
  const orphans = [];

  for (const f of assetFiles) {
    const baseName = f.name.replace(/\.uasset$/, '');
    const parsed = parseAssetName(baseName);
    if (!parsed) continue;

    if (parsed.prefix === 'ARK') {
      if (!arkMap[baseName]) {
        arkMap[baseName] = { name: baseName, parsed, filePath: f.path, subAnims: [], linkedVpak: null, linkedDa: null };
      }
    } else if (parsed.prefix === 'DA') {
      if (!behaviorMap[baseName]) {
        behaviorMap[baseName] = { name: baseName, parsed, filePath: f.path, vpaks: [], arks: [] };
      }
    } else if (parsed.prefix === 'VPAK') {
      // VPAK links to ARK with same suffix
      const arkEquiv = baseName.replace(/^VPAK_/, 'ARK_');
      if (!arkMap[arkEquiv]) {
        arkMap[arkEquiv] = { name: arkEquiv, parsed: parseAssetName(arkEquiv), filePath: null, subAnims: [], linkedVpak: null, linkedDa: null };
      }
      arkMap[arkEquiv].linkedVpak = f.path;
    }
  }

  // Second pass: scan for _anm sub-files that belong to an ARK
  // Pattern: they live in the same folder and their name contains the ARK name as a prefix
  for (const f of files) {
    const base = f.name.replace(/\.uasset$/, '');
    // Find which ARK this _anm belongs to
    for (const arkName of Object.keys(arkMap)) {
      if (base.startsWith(arkName + '_') || base === arkName) {
        const classification = classifyAnm(base);
        classification.raw = base;
        classification.filePath = f.path;
        arkMap[arkName].subAnims.push(classification);
        break;
      }
    }
  }

  progress('Computing scores…', 70);

  // Build ARK records with scores
  const arks = Object.values(arkMap).map(ark => {
    const score = ark.parsed ? scoreArk(ark) : null;

    // Split sub-animations into non-parented (primary/viewable) and parented (children/variants)
    const nonParentedAnims = ark.subAnims.filter(a => !a.isParented);
    const parentedAnims    = ark.subAnims.filter(a =>  a.isParented);

    return {
      ...ark,
      score,
      id: ark.name,
      // Primary viewable animations within this ARK (non-parented)
      nonParentedAnims,
      parentedAnims,
      // Extract display-friendly fields
      sitType:      ark.parsed?.sitType || 'Unknown',
      slotConfig:   ark.parsed?.slotConfig || '?',
      propType:     ark.parsed?.propType || 'Unknown',
      behaviorName: ark.parsed?.behaviorName || '',
      characterTag: ark.parsed?.characterTag || null,
      gender:       ark.parsed?.gender || null,
      isStaging:    ark.filePath ? ark.filePath.includes('NewBehaviors') : false,
    };
  });

  // Sort by sitType, then slotConfig, then name
  arks.sort((a, b) => {
    const st = (a.sitType || '').localeCompare(b.sitType || '');
    if (st !== 0) return st;
    const sc = (a.slotConfig || '').localeCompare(b.slotConfig || '');
    if (sc !== 0) return sc;
    return a.name.localeCompare(b.name);
  });

  const behaviors = Object.values(behaviorMap);

  progress('Scan complete.', 100);

  return {
    arks,
    behaviors,
    allFiles: files,
    assetCount: assetFiles.length,
    scannedAt: new Date().toISOString(),
    contentRoot,
  };
}

/**
 * Fuzzy-match a video filename to an animation asset name.
 * Returns a score 0–1; higher = better match.
 */
function matchVideoToAnim(videoFilename, animName) {
  const vBase = videoFilename.replace(/\.(mp4|webm|mov|avi)$/i, '').toLowerCase();
  const aBase = animName.toLowerCase();

  if (vBase === aBase) return 1.0;

  // Strip ARK_ prefix for comparison
  const aStripped = aBase.replace(/^ark_/, '');
  if (vBase === aStripped) return 0.95;
  if (vBase.includes(aStripped) || aStripped.includes(vBase)) return 0.7;

  // Partial token match
  const vTokens = vBase.split(/[_\s-]+/);
  const aTokens = aStripped.split(/[_\s-]+/);
  const shared = vTokens.filter(t => t.length > 2 && aTokens.includes(t));
  if (shared.length > 0) return 0.4 + (shared.length / Math.max(vTokens.length, aTokens.length)) * 0.3;

  return 0;
}

/**
 * Given a list of video files and a list of ARK records, build a map
 * animName -> best matching videoPath (only if score >= threshold)
 */
function matchVideosToArks(videoFiles, arks, threshold = 0.5) {
  const matchMap = {};
  for (const ark of arks) {
    let bestScore = 0;
    let bestPath = null;
    for (const vf of videoFiles) {
      const score = matchVideoToAnim(vf.name, ark.name);
      if (score > bestScore) {
        bestScore = score;
        bestPath = vf.path;
      }
    }
    if (bestScore >= threshold) {
      matchMap[ark.id] = { path: bestPath, score: bestScore };
    }
  }
  return matchMap;
}

/**
 * Scan a folder for video files (.mp4, .webm, .mov).
 */
async function scanVideoFolder(folderPath) {
  if (!folderPath) return [];
  const entries = await readDir(folderPath);
  if (!Array.isArray(entries)) return [];
  return entries.filter(e => !e.is_dir && /\.(mp4|webm|mov|avi)$/i.test(e.name || ''));
}

export {
  scanAnimations,
  scanVideoFolder,
  matchVideosToArks,
  matchVideoToAnim,
  parseAssetName,
  classifyAnm,
  scoreArk,
  isLikelyParented,
  applyUeParentageData,
};
