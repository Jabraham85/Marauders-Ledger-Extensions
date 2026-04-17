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

const PREFIXES = ['DA', 'ARK', 'SR'];

// All known station types (sit, stand, prone, slide variants, compound transitions).
// The parser does NOT reject unknown types — this list is used for display
// colour-coding and categorisation only.
const STATION_TYPES_SIT   = ['Sit', 'SitNormal', 'SitHigh', 'SitLow', 'SitMed',
                              'SitSlide', 'SitStepOver', 'SitLedge', 'SitStraddleL',
                              'SitStraddleR', 'SlideSit'];
const STATION_TYPES_STAND = ['Stand', 'StandFwd', 'StandBck', 'StandBckStand'];
const STATION_TYPES_PRONE = ['Prone', 'ProneLow'];

// Compound transition types (e.g. SitNormalSitLow = transition between the two)
const STATION_TYPES_COMPOUND = [
  'SitNormalSitLow', 'SitNormalStandFwd',
  'SitSlideSitHigh', 'SitSlideSitLow', 'SitSlideStandFwd',
];

// Convenience flat list for fast lookup
const ALL_KNOWN_STATION_TYPES = [
  ...STATION_TYPES_SIT, ...STATION_TYPES_STAND,
  ...STATION_TYPES_PRONE, ...STATION_TYPES_COMPOUND,
  'Portrait', 'FS',
];

function stationTypeCategory(t) {
  if (!t) return 'unknown';
  if (STATION_TYPES_SIT.includes(t) || t.startsWith('Sit') || t.startsWith('Slide'))
    return 'sit';
  if (STATION_TYPES_STAND.includes(t) || t.startsWith('Stand'))
    return 'stand';
  if (STATION_TYPES_PRONE.includes(t) || t.startsWith('Prone'))
    return 'prone';
  if (STATION_TYPES_COMPOUND.includes(t))
    return 'transition';
  return 'other';
}

const SLOT_CONFIGS = ['1P', '2P', '3P', '4P', '1x1P', '2x1P', '2x2P'];

const PROP_TYPES = [
  'Bench', 'ArmChair', 'Couch', 'Chair', 'Bed', 'Stairs',
  'WindowBench', 'Desk', 'Log', 'Bar', 'Table', 'Fire',
  'Broom', 'Elevator', 'MeatCart', 'Bookshelf', 'Cauldron',
  'Loom', 'Spinning', 'Telescope', 'Piano',
  'FS',  // Free Standing (no prop)
];

// Known character tags (non-human and special student/adult tags)
const CHARACTER_TAGS = [
  'STU', 'ADU', 'ER', 'GNT', 'KID',
  'GOB', 'ELF', 'KNE', 'CEN',          // non-human species
  'CHR',                                  // named character (followed by name token)
];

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
const UE_ASSET_PREFIXES_RE = /^(DA_|ARK_|SR_)/i;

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
 *
 * Accepts ALL station types (SitNormal, Stand, StandFwd, Prone, ProneLow,
 * SitStraddle, Portrait, compound transitions, etc.) — not just Sit variants.
 * Unknown types pass through and are labelled with stationTypeCategory().
 */
function parseAssetName(name) {
  const base = name.replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '');

  if (!UE_ASSET_PREFIXES_RE.test(base)) return null;

  const parts = base.split('_');
  if (parts.length < 3) return null;

  const result = {
    raw: base,
    prefix:      null,  // DA | VPAK | ARK | SR
    stationType: null,  // SitNormal | Stand | StandFwd | Prone | … (any token)
    category:    null,  // sit | stand | prone | transition | other
    slotConfig:  null,  // 1P | 2P | …
    propType:    null,  // Bench | FS | Bar | Broom | …
    characterTag: null, // STU | ADU | ER | GNT | GOB | ELF | CHR_X | …
    behaviorName: null, // FriendlyConvo | Cleaning-Bar | …
    gender:       null, // M | F
    isCharacterSpecific: false,
    // Keep sitType as alias for backward compat with display code
    get sitType() { return this.stationType; },
  };

  let idx = 0;

  // Optional gender prefix for _anm files: Human_F_ / Human_M_ / Adult_F_ / Adult_M_
  if ((parts[idx] === 'Human' || parts[idx] === 'Adult') &&
      (parts[idx + 1] === 'F' || parts[idx + 1] === 'M')) {
    result.gender = parts[idx + 1];
    idx += 2;
  }

  // Prefix: DA | VPAK | ARK | SR
  if (PREFIXES.includes(parts[idx])) {
    result.prefix = parts[idx++];
  } else {
    return null;
  }

  // Must have "Station"
  if (parts[idx] !== 'Station') return null;
  idx++;

  // Station type: accept any non-slot-config token.
  // Greedy: if the next two tokens form a known compound (e.g. SitNormal + SitLow)
  // keep both as one type string.
  if (!parts[idx]) return null;

  let stationType = parts[idx];
  // Try two-token compound match (e.g. 'SitNormal' + 'SitLow' → 'SitNormalSitLow')
  if (parts[idx + 1] && !SLOT_CONFIGS.includes(parts[idx + 1]) &&
      STATION_TYPES_COMPOUND.includes(parts[idx] + parts[idx + 1])) {
    stationType = parts[idx] + parts[idx + 1];
    idx += 2;
  } else {
    idx++;
  }
  result.stationType = stationType;
  result.category = stationTypeCategory(stationType);

  // Optional "Portrait" modifier after stand types
  if (parts[idx] === 'Portrait') idx++;

  // SlotConfig
  const slotMatch = SLOT_CONFIGS.find(s => parts[idx] === s);
  if (slotMatch) { result.slotConfig = slotMatch; idx++; }

  // PropType — check against known list; unknown tokens become part of behaviorName
  const propMatch = PROP_TYPES.find(p => parts[idx] === p);
  if (propMatch) { result.propType = propMatch; idx++; }

  // Character tag: STU | ADU | ER | GNT | KID | GOB | ELF | KNE | CEN | CHR
  if (CHARACTER_TAGS.includes(parts[idx])) {
    result.characterTag = parts[idx];
    result.isCharacterSpecific = true;
    idx++;
    if (result.characterTag === 'CHR' && parts[idx]) {
      result.characterTag = 'CHR_' + parts[idx++];
    }
  }

  // Gender detection from full name (if not already set from prefix)
  if (!result.gender) {
    if (/Human_M_|_Human_M\b|_M_med|_M\./.test(base)) result.gender = 'M';
    else if (/Human_F_|_Human_F\b|_F_med|_F\./.test(base)) result.gender = 'F';
  }

  // Everything remaining = behavior name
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
  const root = contentRoot.replace(/[\\/]$/, '');

  // -------------------------------------------------------------------------
  // Step 1: Scan ARK data assets from Gameplay\Stations\ARK_Files (recursive)
  // -------------------------------------------------------------------------
  progress('Scanning ARK data assets…', 5);

  const arkFilesPath = root + '\\Gameplay\\Stations\\ARK_Files';
  let arkAssetFiles = await listFilesRecursive(arkFilesPath);

  if (!arkAssetFiles.length) {
    // Fallback: try the raw Gameplay\Stations path
    progress('ARK_Files not found, trying Gameplay\\Stations…', 8);
    const stationsPath = root + '\\Gameplay\\Stations';
    arkAssetFiles = await listFilesRecursive(stationsPath);
  }

  // Filter to .uasset files that look like ARK / DA / VPAK assets.
  // Skip schema/category/template/TEMP noise that is not a real station ARK.
  const JUNK_PATTERNS = [
    /^ARK_Category/i, /^ARK_Schema/i, /TEMPLATE/i,
    /_TEMP\b/i, /-TEMP\b/i, /^ARK_InteractionType_/i,
    /^ARK_Category_/, /^ARK_Schema_/,
  ];
  const isJunk = (name) => JUNK_PATTERNS.some(re => re.test(name));

  const arkDataFiles = arkAssetFiles.filter(f => {
    const n = f.name || '';
    return n.endsWith('.uasset') && UE_ASSET_PREFIXES_RE.test(n) && !isJunk(n);
  });

  progress(`Found ${arkDataFiles.length} ARK data assets, parsing…`, 20);

  // -------------------------------------------------------------------------
  // Step 2: Scan _anm animation sequence files from Animation\Stations\Human
  // -------------------------------------------------------------------------
  progress('Scanning animation sequence files…', 25);

  const animStationsPath = root + '\\Animation\\Stations\\Human';
  let anmFiles = await listFilesRecursive(animStationsPath);

  if (!anmFiles.length) {
    // Fallback: check Animation\Stations directly
    const animStationsAlt = root + '\\Animation\\Stations';
    anmFiles = await listFilesRecursive(animStationsAlt);
  }

  const anmSeqFiles = anmFiles.filter(f => (f.name || '').endsWith('.uasset'));

  progress(`Found ${anmSeqFiles.length} animation sequence files…`, 35);

  // -------------------------------------------------------------------------
  // Step 3: Build ARK map from data assets
  // -------------------------------------------------------------------------
  const arkMap     = {}; // arkName -> { parsed, filePath, subAnims: [], ... }
  const behaviorMap = {};

  for (const f of arkDataFiles) {
    const baseName = f.name.replace(/\.uasset$/, '');
    const parsed = parseAssetName(baseName);
    if (!parsed) continue;

    if (parsed.prefix === 'ARK') {
      if (!arkMap[baseName]) {
        arkMap[baseName] = {
          name: baseName, parsed, filePath: f.path,
          subAnims: [], linkedDa: null,
        };
      }
    } else if (parsed.prefix === 'DA') {
      if (!behaviorMap[baseName]) {
        behaviorMap[baseName] = { name: baseName, parsed, filePath: f.path, arks: [] };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 4: Match _anm sequence files to their parent ARK
  //
  // Strategy: an _anm file belongs to an ARK if its base name starts with
  // the ARK name followed by '_' (exact prefix match, case-insensitive).
  // Fall back to longest-prefix match when an exact match isn't found.
  // -------------------------------------------------------------------------
  progress('Matching animations to ARKs…', 55);

  // Build a lookup: lowerArkName -> arkName (for case-insensitive matching)
  const arkNameLower = {};
  for (const arkName of Object.keys(arkMap)) {
    arkNameLower[arkName.toLowerCase()] = arkName;
  }

  // Sort ARK names longest-first so that more-specific ARKs are matched before
  // shorter names that share the same prefix.
  const arkNamesSorted = Object.keys(arkMap).sort((a, b) => b.length - a.length);

  for (const f of anmSeqFiles) {
    const base = f.name.replace(/\.uasset$/, '');
    const baseLower = base.toLowerCase();

    let matchedArk = null;
    for (const arkName of arkNamesSorted) {
      const arkLower = arkName.toLowerCase();
      if (baseLower === arkLower || baseLower.startsWith(arkLower + '_')) {
        matchedArk = arkName;
        break;
      }
    }

    if (matchedArk) {
      const classification = classifyAnm(base);
      classification.raw = base;
      classification.filePath = f.path;
      arkMap[matchedArk].subAnims.push(classification);
    }
  }

  progress('Computing scores…', 70);

  // Build ARK records with scores
  const arks = Object.values(arkMap).map(ark => {
    const score = ark.parsed ? scoreArk(ark) : null;

    const nonParentedAnims = ark.subAnims.filter(a => !a.isParented);
    const parentedAnims    = ark.subAnims.filter(a =>  a.isParented);

    const stationType = ark.parsed?.stationType || 'Unknown';

    return {
      ...ark,
      score,
      id: ark.name,
      nonParentedAnims,
      parentedAnims,
      stationType,
      category:     ark.parsed?.category || stationTypeCategory(stationType),
      slotConfig:   ark.parsed?.slotConfig || '?',
      propType:     ark.parsed?.propType || '',
      behaviorName: ark.parsed?.behaviorName || '',
      characterTag: ark.parsed?.characterTag || null,
      gender:       ark.parsed?.gender || null,
      isStaging:    ark.filePath ? ark.filePath.toLowerCase().includes('newbehaviors') : false,
      // Backward-compat alias used by display code
      get sitType() { return this.stationType; },
    };
  });

  // Sort by category, then stationType, then slotConfig, then name
  const CAT_ORDER = { sit: 0, stand: 1, prone: 2, transition: 3, other: 4, unknown: 5 };
  arks.sort((a, b) => {
    const co = (CAT_ORDER[a.category] || 4) - (CAT_ORDER[b.category] || 4);
    if (co !== 0) return co;
    const st = (a.stationType || '').localeCompare(b.stationType || '');
    if (st !== 0) return st;
    const sc = (a.slotConfig || '').localeCompare(b.slotConfig || '');
    if (sc !== 0) return sc;
    return a.name.localeCompare(b.name);
  });

  const behaviors = Object.values(behaviorMap);

  progress('Scan complete.', 100);

  const totalAssetCount = arkDataFiles.length + anmSeqFiles.length;

  return {
    arks,
    behaviors,
    allFiles: [...arkDataFiles, ...anmSeqFiles],
    assetCount: totalAssetCount,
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

// ---------------------------------------------------------------------------
// Slot ordering for sequencing Entry → Idles → Exit
// ---------------------------------------------------------------------------

const SLOT_ORDER = {
  entry: 0, trin: 0, 'transition in': 0,
  idle: 5,
  exit: 10, trout: 10, 'transition out': 10,
};

function slotSortKey(slotStr) {
  const s = (slotStr || '').toLowerCase().replace(/[^a-z]/g, '');
  for (const [k, v] of Object.entries(SLOT_ORDER)) {
    if (s.includes(k)) return v;
  }
  return 5; // default to idle-priority
}

// ---------------------------------------------------------------------------
// Behavior tag parsing — classify tagged animation entries from DA behaviors
// ---------------------------------------------------------------------------

const PHASE_TAG_MAP = {
  'enter': 'enter',
  'exit': 'exit',
  'transition_in': 'transition_in',
  'transitionin': 'transition_in',
  'trin': 'transition_in',
  'transition_out': 'transition_out',
  'transitionout': 'transition_out',
  'trout': 'transition_out',
  'idle': 'idle',
};

function parseBehaviorTags(tags) {
  const result = {
    phase: null,
    actorCount: null,
    gender: null,
    isSceneRig: false,
    isVatpak: false,
  };
  if (!Array.isArray(tags)) return result;

  for (const t of tags) {
    const tl = t.toLowerCase().replace(/\s+/g, '_');

    if (PHASE_TAG_MAP[tl]) {
      result.phase = PHASE_TAG_MAP[tl];
      continue;
    }

    const acm = /^actor_count_(\d+)$/i.exec(t);
    if (acm) {
      result.actorCount = parseInt(acm[1], 10);
      continue;
    }

    if (/^female$/i.test(t)) { result.gender = 'F'; continue; }
    if (/^male$/i.test(t)) { result.gender = 'M'; continue; }
    if (/scenerig/i.test(t)) { result.isSceneRig = true; continue; }
    if (/vatpak/i.test(t)) { result.isVatpak = true; continue; }
  }

  return result;
}

function applyBehaviorTaggedAnims(arks, behaviors, behaviorUeData) {
  if (!Array.isArray(behaviorUeData) || !behaviorUeData.length) return;

  const arkByName = {};
  for (const ark of arks) arkByName[ark.name] = ark;

  const behByName = {};
  for (const b of behaviors) behByName[b.name] = b;

  for (const bData of behaviorUeData) {
    const beh = behByName[bData.name];
    if (beh) {
      beh.behaviorNameFromUe = bData.behaviorName || '';
      beh.downstream = bData.downstream || '';
      beh.socketLayout = bData.socketLayout || '';
      beh.taggedEntries = (bData.entries || []).map(e => ({
        ...e,
        parsed: parseBehaviorTags(e.tags || []),
      }));

      beh.arks = [];
      for (const arkRef of (bData.arkRefs || [])) {
        if (arkByName[arkRef]) {
          beh.arks.push(arkByName[arkRef]);
          arkByName[arkRef].linkedDa = bData.name;
        }
      }

      for (const entry of beh.taggedEntries) {
        if (!entry.asset || entry.parsed.isSceneRig || entry.parsed.isVatpak) continue;
        for (const ark of beh.arks) {
          for (const anm of (ark.subAnims || [])) {
            if (anm.raw === entry.asset || (anm.raw && entry.asset && anm.raw.includes(entry.asset))) {
              anm.behaviorTags = entry.parsed;
              anm.behaviorTagsRaw = entry.tags;
            }
          }
          for (const anm of (ark.nonParentedAnims || [])) {
            if (anm.raw === entry.asset || (anm.raw && entry.asset && anm.raw.includes(entry.asset))) {
              anm.behaviorTags = entry.parsed;
              anm.behaviorTagsRaw = entry.tags;
            }
          }
        }
      }
    }
  }
}

function buildBehaviorMap(behaviors) {
  const map = {};
  if (!Array.isArray(behaviors)) return map;
  for (const b of behaviors) {
    if (b && b.name) map[b.name] = b;
  }
  return map;
}

// ---------------------------------------------------------------------------
// Phase helpers — classify animations by phase using behaviorTags + heuristics
// ---------------------------------------------------------------------------

function _isSceneRigOrVatpak(a) {
  if (a.behaviorTags && (a.behaviorTags.isSceneRig || a.behaviorTags.isVatpak)) return true;
  if (/^(SR_Station_|VPAK_Station_)/i.test(a.raw || '')) return true;
  return false;
}

function _matchesUeEnterSlot(slot) {
  const s = (slot || '').toLowerCase();
  return s === 'entry' || s === 'enter' || s.startsWith('entry ') || s.startsWith('enter ');
}

function _matchesUeExitSlot(slot) {
  const s = (slot || '').toLowerCase();
  return s === 'exit' || s.startsWith('exit ');
}

function _isEnterAnim(a) {
  if (a.behaviorTags && a.behaviorTags.phase) {
    return a.behaviorTags.phase === 'enter';
  }
  if (a.isUeConnection && _matchesUeEnterSlot(a.slot)) return true;
  if (a.isTransition && a.label === 'Enter') return true;
  const s = String(a.slot || '').toLowerCase();
  if (s === 'entry' || s === 'enter' || s.startsWith('entry ')) return true;
  return false;
}

function _isTransitionInAnim(a) {
  if (a.behaviorTags && a.behaviorTags.phase) {
    return a.behaviorTags.phase === 'transition_in';
  }
  if (/_TrIn_|_Tr_Base2Sit_/i.test(a.raw || '')) return true;
  const s = String(a.slot || '').toLowerCase();
  if (s.includes('transition in') || s === 'trin') return true;
  return false;
}

function _isTransitionOutAnim(a) {
  if (a.behaviorTags && a.behaviorTags.phase) {
    return a.behaviorTags.phase === 'transition_out';
  }
  if (/_TrOut_|_Tr_Sit2Base_/i.test(a.raw || '')) return true;
  const s = String(a.slot || '').toLowerCase();
  if (s.includes('transition out') || s === 'trout') return true;
  return false;
}

function _isExitAnim(a) {
  if (a.behaviorTags && a.behaviorTags.phase) {
    return a.behaviorTags.phase === 'exit';
  }
  if (a.isUeConnection && _matchesUeExitSlot(a.slot)) return true;
  if (a.isTransition && a.label === 'Exit') return true;
  const s = String(a.slot || '').toLowerCase();
  if (s === 'exit' || s.startsWith('exit ')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Actor extraction and grouping
// ---------------------------------------------------------------------------

function extractActorIndex(animName, slot) {
  const s = String(animName || '');
  const m = /_A([1-4])(?:_|$|\b)/i.exec(s);
  if (m) return parseInt(m[1], 10);
  if (slot) {
    const sm = /\bA([1-4])\b/i.exec(String(slot));
    if (sm) return parseInt(sm[1], 10);
  }
  return 0;
}

function groupAnimsByActor(anims) {
  const out = {};
  for (const a of anims || []) {
    const idx = extractActorIndex(a.raw, a.slot);
    if (!out[idx]) out[idx] = [];
    out[idx].push(a);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Idle collection and parent transition resolution
// ---------------------------------------------------------------------------

function _collectNonTransitionNonParentedIdles(ark, excludeRaws) {
  const pool =
    ark.subAnims && ark.subAnims.length
      ? ark.subAnims
      : ark.nonParentedAnims || [];
  const excl = excludeRaws instanceof Set ? excludeRaws : new Set(excludeRaws || []);
  return pool.filter(a => !a.isTransition && !a.isParented && !excl.has(a.raw) && !_isSceneRigOrVatpak(a));
}

function _findBehaviorForArk(ark, behaviorMap) {
  if (!behaviorMap || !ark) return null;
  if (ark.linkedDa && behaviorMap[ark.linkedDa]) return behaviorMap[ark.linkedDa];
  for (const beh of Object.values(behaviorMap)) {
    if (Array.isArray(beh.arks) && beh.arks.some(a => a.name === ark.name)) return beh;
  }
  return null;
}

function resolveParentTransitions(ark, behaviorMap) {
  function walk(a, visited) {
    var empty = { enters: [], transitionsIn: [], idles: [], transitionsOut: [], exits: [] };
    if (!a || !a.name) {
      empty.idles = _collectNonTransitionNonParentedIdles(ark || {}, []);
      return empty;
    }
    if (visited.has(a.name)) {
      empty.idles = _collectNonTransitionNonParentedIdles(ark, []);
      return empty;
    }
    visited.add(a.name);

    const pool = (a.nonParentedAnims || []).concat(
      (a.subAnims || []).filter(s => !(a.nonParentedAnims || []).some(n => n.raw === s.raw))
    );

    let enters = pool.filter(_isEnterAnim);
    let transitionsIn = pool.filter(_isTransitionInAnim);
    let transitionsOut = pool.filter(_isTransitionOutAnim);
    let exits = pool.filter(_isExitAnim);

    const classifiedRaws = new Set(
      enters.concat(transitionsIn, transitionsOut, exits).map(x => x.raw)
    );

    if (enters.length === 0 && exits.length === 0 && behaviorMap) {
      const beh = _findBehaviorForArk(a, behaviorMap);
      const parArks = beh && Array.isArray(beh.arks) ? beh.arks : [];
      for (const pa of parArks) {
        if (!pa || pa.name === a.name) continue;
        const sub = walk(pa, visited);
        if (sub.enters.length || sub.exits.length) {
          sub.enters.forEach(x => classifiedRaws.add(x.raw));
          sub.transitionsIn.forEach(x => classifiedRaws.add(x.raw));
          sub.transitionsOut.forEach(x => classifiedRaws.add(x.raw));
          sub.exits.forEach(x => classifiedRaws.add(x.raw));
          return {
            enters: sub.enters,
            transitionsIn: transitionsIn.length > 0 ? transitionsIn : sub.transitionsIn,
            idles: _collectNonTransitionNonParentedIdles(ark, classifiedRaws),
            transitionsOut: transitionsOut.length > 0 ? transitionsOut : sub.transitionsOut,
            exits: sub.exits,
          };
        }
      }
    }

    return {
      enters,
      transitionsIn,
      idles: _collectNonTransitionNonParentedIdles(ark, classifiedRaws),
      transitionsOut,
      exits,
    };
  }

  return walk(ark, new Set());
}

/**
 * Take the raw result from `bridge.getArksByCategory()` and apply the
 * connection data to the ARK records already in a scan result.
 *
 * Each UE ARK record looks like:
 *   { name: 'ARK_Station_...', package: '/Game/...', connections: [{slot, name, path}] }
 *
 * The connections are mapped to `nonParentedAnims` in the same format that
 * the rest of the UI expects.  Any ARK not found in the UE data keeps its
 * existing (filesystem-derived) sub-animations.
 *
 * Also merges ARKs that exist in UE data but not in the filesystem scan
 * (e.g. freshly-created assets not yet saved to disk).
 *
 * @param {Array}  arks     - array from scanAnimations().arks (mutated in-place)
 * @param {Array}  ueData   - array from bridge.getArksByCategory()
 * @returns {Array}  updated arks array
 */
function applyArkConnectionsData(arks, ueData) {
  if (!Array.isArray(ueData) || !ueData.length) return arks;

  // Build a map from ark name → UE record for fast lookup
  const ueMap = {};
  for (const rec of ueData) {
    if (rec && rec.name) ueMap[rec.name] = rec;
  }

  // Apply to existing ARK records
  for (const ark of arks) {
    const ueRec = ueMap[ark.name];
    if (!ueRec) continue;

    // Sort connections: Entry first, then Idles, then Exit
    const sortedConns = [...(ueRec.connections || [])].sort(
      (a, b) => slotSortKey(a.slot) - slotSortKey(b.slot)
    );

    // Map each connection to the anm classification shape the UI expects
    const connectedAnims = sortedConns.map((c, idx) => {
      const cl = classifyAnm(c.name);
      return {
        ...cl,
        raw: c.name,
        filePath: null,
        uePath: c.path,
        slot: c.slot,
        slotIndex: idx,
        isParented: false,        // connections are always non-parented (they ARE the ARK)
        isUeConnection: true,
      };
    });

    ark.nonParentedAnims = connectedAnims;
    ark.parentedAnims    = [];    // connections don't have parented children from this query
    ark.subAnims         = connectedAnims;
    ark.ueResolved       = true;
    ark.uePackage        = ueRec.package;

    // Remove from map so we can find new-in-UE ARKs below
    delete ueMap[ark.name];
  }

  // Merge ARKs that exist in UE but were not found in the filesystem scan
  for (const [name, ueRec] of Object.entries(ueMap)) {
    const parsed = parseAssetName(name);
    const stationType = parsed?.stationType || 'Unknown';
    const sortedConns = [...(ueRec.connections || [])].sort(
      (a, b) => slotSortKey(a.slot) - slotSortKey(b.slot)
    );
    const connectedAnims = sortedConns.map((c, idx) => {
      const cl = classifyAnm(c.name);
      return { ...cl, raw: c.name, filePath: null, uePath: c.path, slot: c.slot, slotIndex: idx, isParented: false, isUeConnection: true };
    });
    arks.push({
      name, id: name, parsed, filePath: null,
      subAnims: connectedAnims,
      nonParentedAnims: connectedAnims,
      parentedAnims: [],
      stationType, category: stationTypeCategory(stationType),
      slotConfig:   parsed?.slotConfig || '?',
      propType:     parsed?.propType   || '',
      behaviorName: parsed?.behaviorName || '',
      characterTag: parsed?.characterTag || null,
      gender:       parsed?.gender || null,
      isStaging: false, ueResolved: true, uePackage: ueRec.package,
      score: null,
      get sitType() { return this.stationType; },
    });
  }

  return arks;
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
  applyArkConnectionsData,
  stationTypeCategory,
  STATION_TYPES_SIT,
  STATION_TYPES_STAND,
  STATION_TYPES_PRONE,
  ALL_KNOWN_STATION_TYPES,
  parseBehaviorTags,
  applyBehaviorTaggedAnims,
  buildBehaviorMap,
  resolveParentTransitions,
  extractActorIndex,
  groupAnimsByActor,
  _isEnterAnim,
  _isExitAnim,
  _isTransitionInAnim,
  _isTransitionOutAnim,
  _isSceneRigOrVatpak,
};
