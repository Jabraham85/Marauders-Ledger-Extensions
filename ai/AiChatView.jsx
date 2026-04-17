import React, { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import {
  loadMemoryStore,
  findBestMemoryEntry,
  validateMemoryStaleness,
  upsertMemoryEntry,
  evictMemoryEntry,
  buildSourceRecordsFromRag,
  attachTextHashes,
  normalizeQueryForMatch,
  bumpHitCount,
  isConversationalFollowUpQuery,
} from './responseMemoryService.js';
import { runAgentLoop, buildProjectContext } from './agentLoop.js';
import { loadCustomAgents, saveCustomAgents, createAgent as createCustomAgent, updateAgent as updateCustomAgent, deleteAgent as deleteCustomAgent, AGENT_ICON_OPTIONS, iconEmoji } from './customAgents.js';
import { TOOLS as AGENT_TOOLS } from './agentTools.js';
import { planTasks, runMultiAgent, synthesizeResults } from './multiAgentOrchestrator.js';
import { cleanupStaleLocks } from './fileLockManager.js';
import { buildIndex as buildTrigramIndex, isStale as isTrigramStale } from './trigramIndex.js';
import { runContinuousAgent } from './continuousAgent.js';

const AGENT_ICONS = {
  fig: '\u{1F9D9}', sharp: '\u{1F50D}', ronen: '\u{2699}',
  weasley: '\u{1F4CB}', hecat: '\u{1F4DA}',
};

var MISSION_KERNEL_SYSTEM_PROMPT = [
  'You are a narrative design assistant for a Hogwarts-era video game.',
  '',
  'Generate a complete Mission Kernel from the description and any source documents provided.',
  'The output will be placed directly on a Narrative Design Board as a mission card node.',
  '',
  'Output a 1-2 sentence summary, then immediately a ```mission-kernel code block with EXACT JSON:',
  '```mission-kernel',
  '{',
  '  "missionId": "M_XXX_01",',
  '  "headerName": "Mission Display Name",',
  '  "missionType": "side",',
  '  "team": "",',
  '  "npcs": ["NPC Name 1", "NPC Name 2"],',
  '  "locations": ["Location Name 1"],',
  '  "systems": ["Conversation", "Exploration"],',
  '  "synopsis": "2-4 sentence synopsis focused on what the player does.",',
  '  "downstreamAffects": [],',
  '  "hasBranchingEndings": false,',
  '  "endings": [{"title": "Complete", "variableCode": "M_XXX_01.Complete == 1", "description": "What happens."}],',
  '  "hasDAS": false,',
  '  "das": [],',
  '  "affectsHousePoints": false,',
  '  "housePointsChars": [],',
  '  "hasChoiceImpacts": false,',
  '  "choiceImpacts": [],',
  '  "hasWorldStateChanges": false,',
  '  "worldStateChanges": [],',
  '  "playtime": "15 minutes",',
  '  "rumors": []',
  '}',
  '```',
  '',
  'Rules:',
  '  missionType: main | side | brandFantasy | companion | worldProblem | implicit',
  '  missionId: M_[A-Z]{2,4}_[0-9]{2} — infer prefix from the setting/location, else M_UNK_01',
  '  endings: always include at least a "Complete" entry; add branching endings only if described',
  '  synopsis: player-action-focused, 2-4 sentences, no lore dumps',
  '  Use source documents to populate npcs, locations, systems accurately',
  '  das: only if NPCs react to player actions after mission (ambient dialogue)',
  '  rumors: only if missionType is side',
].join('\n');

function parseMissionKernelPatch(text) {
  var match = (text || '').match(/```mission-kernel\s*([\s\S]*?)```/);
  if (!match) return null;
  try {
    var parsed = JSON.parse(match[1].trim());
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      missionId: String(parsed.missionId || '').slice(0, 40),
      headerName: String(parsed.headerName || '').slice(0, 100),
      missionType: String(parsed.missionType || 'side'),
      team: String(parsed.team || '').slice(0, 80),
      npcs: Array.isArray(parsed.npcs) ? parsed.npcs.map(function (v) { return String(v).slice(0, 80); }).slice(0, 30) : [],
      locations: Array.isArray(parsed.locations) ? parsed.locations.map(function (v) { return String(v).slice(0, 80); }).slice(0, 20) : [],
      systems: Array.isArray(parsed.systems) ? parsed.systems.map(function (v) { return String(v).slice(0, 80); }).slice(0, 20) : [],
      synopsis: String(parsed.synopsis || '').slice(0, 1500),
      downstreamAffects: Array.isArray(parsed.downstreamAffects) ? parsed.downstreamAffects.slice(0, 10) : [],
      hasBranchingEndings: !!parsed.hasBranchingEndings,
      endings: Array.isArray(parsed.endings) ? parsed.endings.slice(0, 10) : [],
      hasDAS: !!parsed.hasDAS,
      das: Array.isArray(parsed.das) ? parsed.das.slice(0, 10) : [],
      affectsHousePoints: !!parsed.affectsHousePoints,
      housePointsChars: Array.isArray(parsed.housePointsChars) ? parsed.housePointsChars.slice(0, 10) : [],
      hasChoiceImpacts: !!parsed.hasChoiceImpacts,
      choiceImpacts: Array.isArray(parsed.choiceImpacts) ? parsed.choiceImpacts.slice(0, 10) : [],
      hasWorldStateChanges: !!parsed.hasWorldStateChanges,
      worldStateChanges: Array.isArray(parsed.worldStateChanges) ? parsed.worldStateChanges.slice(0, 10) : [],
      hasMissionRumors: !!(Array.isArray(parsed.rumors) && parsed.rumors.length),
      rumors: Array.isArray(parsed.rumors) ? parsed.rumors.slice(0, 10) : [],
      playtime: String(parsed.playtime || '').slice(0, 40),
    };
  } catch (e) {
    return null;
  }
}

var BOARD_PATCH_SYSTEM_PROMPT = [
  'You are a game design assistant helping build a Game Design Board.',
  '',
  'RULES — read carefully before generating nodes:',
  '1. Use ONLY information that was explicitly discussed in the conversation. Do NOT invent names, systems, IDs, mechanics, or lore that were not mentioned.',
  '2. NEVER generate placeholder text. Do NOT write [PLACEHOLDER], [TBD], [TO BE DEFINED], Lorem ipsum, or any stand-in text. If a detail is unknown, omit that node entirely rather than filling it with a placeholder.',
  '3. Descriptions must be specific and substantive — say what the thing actually does or means in 1-3 concrete sentences. Do NOT truncate or summarize — include all relevant detail (up to 300 chars).',
  '4. Titles must be human-readable, not codes or IDs (e.g. "Dragon Debrief" not "MIS_002_v1"). Keep titles under 50 chars.',
  '',
  'NODE COUNT RULE — this is critical:',
  'Generate EXACTLY as many nodes as needed to fully represent ALL distinct concepts, systems, mechanics, quests, risks, and relationships discussed. For a brief 1-topic conversation aim for 5-10 nodes. For a detailed multi-topic discussion aim for 12-25 nodes. NEVER artificially cap at 7 or 8. Every distinct named system, mechanic, mission, or concern mentioned in the conversation deserves its own node.',
  '',
  'NODE TYPE SELECTION — pick the most specific type:',
  '  pillar          - A core creative vision statement, design principle, or top-level goal',
  '  coreLoop        - The fundamental player gameplay loop that everything else plugs into',
  '  system          - A LARGE system containing multiple mechanics (combat system, progression system)',
  '  mechanic        - A SPECIFIC gameplay mechanic or interaction (dodge roll, crafting recipe, dialogue choice)',
  '  progression     - Player progression paths, skill trees, unlocks, or leveling milestones',
  '  economy         - Resource generation, currency, costs, trade, or economic balancing',
  '  questContent    - A specific quest, side mission, story beat, or narrative moment',
  '  missionCard     - A full mission, level, chapter, or major story sequence',
  '  playtestFinding - An observation or finding from playtesting or user research',
  '  risk            - A design risk, unresolved concern, or open question requiring attention',
  '  sticky          - A free-form design note, decision, or idea that does not fit other types',
  '',
  'After a single brief sentence of explanation, output a ```board-patch code block with this EXACT JSON (no extra fields).',
  'IMPORTANT: you MUST close the code block with a closing ``` on its own line.',
  '```board-patch',
  '{',
  '  "nodes": [',
  '    { "type": "mechanic", "title": "Short Title", "description": "What this represents in specific detail." }',
  '  ],',
  '  "edges": [',
  '    { "sourceIndex": 0, "targetIndex": 1, "relationType": "supports" }',
  '  ]',
  '}',
  '```',
  'Valid relationType values: supports, requires, conflicts, extends.',
  'Do NOT include node IDs.',
  '',
  'LAYOUT RULES — these directly affect how readable the board is:',
  '5. Build a TREE or DAG, not a web. Each node should have at most 2 incoming edges and at most 2 outgoing edges.',
  '6. Edges must flow in one direction (left-to-right): the sourceIndex node must be a prerequisite or parent of the targetIndex node. Never create cycles.',
  '7. Aim for a WIDE, SHALLOW graph — prefer breadth over depth. Maximum chain length is 4 columns. If you have many related nodes, fan them out horizontally as siblings rather than stacking them in a long chain.',
  '8. Do NOT add an edge unless it represents a genuine dependency, containment, or causal relationship. Avoid "decorative" edges that just connect everything together.',
  '9. CRITICAL — NO STAR TOPOLOGY: Never connect more than 3 nodes to a single target. If 4+ mechanics all relate to one quest, create an intermediate `system` node (e.g. "Combat Mechanics") that groups them, then connect: mechanics → system → quest. One hub receiving 6+ wires is unreadable.',
  '10. CRITICAL — NO UNCONNECTED ORPHANS IN COLUMN 0: Every mechanic, risk, or sticky that has no place in the main dependency flow should be omitted rather than added as an isolated node. Only add nodes that are genuinely connected to at least one other node via a meaningful edge.',
].join('\n');

function computeBoardLayout(nodes, edges) {
  var n = nodes.length;
  if (n === 0) return [];

  // Spacing: nodes are 260px wide × ~160px tall (taller with content).
  // COL_W and ROW_H are centre-to-centre distances, so gaps are COL_W-260 and ROW_H-160.
  var COL_W = 400;  // 140px horizontal gap between 260px-wide nodes
  var ROW_H = 280;  // 120px vertical gap between nodes — enough for tall mission cards

  // Canonical vertical order within a column (lower index = higher on screen)
  var TYPE_ORDER = {
    pillar: 0, missionCard: 1, coreLoop: 2,
    system: 3, progression: 4, economy: 5,
    mechanic: 6, questContent: 7,
    playtestFinding: 8, risk: 9, sticky: 10,
  };
  function typeOrder(idx) {
    var t = nodes[idx] && nodes[idx].type;
    return TYPE_ORDER[t] !== undefined ? TYPE_ORDER[t] : 5;
  }

  // Build adjacency lists
  var outAdj = nodes.map(function () { return []; });
  var inAdj  = nodes.map(function () { return []; });
  var inDeg  = new Array(n).fill(0);
  (edges || []).forEach(function (e) {
    var s = Number(e.sourceIndex), t = Number(e.targetIndex);
    if (s >= 0 && s < n && t >= 0 && t < n && s !== t) {
      outAdj[s].push(t);
      inAdj[t].push(s);
      inDeg[t]++;
    }
  });

  // Longest-path BFS depth assignment — determines column
  var depth = new Array(n).fill(-1);
  var queue = [];
  for (var i = 0; i < n; i++) {
    if (inDeg[i] === 0) { depth[i] = 0; queue.push(i); }
  }
  if (queue.length === 0) {
    // Fully cyclic — fall back to type-ordered single group
    for (var j = 0; j < n; j++) { depth[j] = 0; queue.push(j); }
  }
  for (var qi = 0; qi < queue.length; qi++) {
    var cur = queue[qi];
    outAdj[cur].forEach(function (nxt) {
      if (depth[nxt] < depth[cur] + 1) { depth[nxt] = depth[cur] + 1; queue.push(nxt); }
    });
  }
  for (var k = 0; k < n; k++) { if (depth[k] < 0) depth[k] = 0; }

  // ── Annotation push-forward ──────────────────────────────────────────────
  // Nodes with no incoming edges (inDeg === 0) that connect to targets at depth ≥ 2
  // are "annotation" nodes (risks, stickies, QA findings commenting on a later stage).
  // BFS placed them at depth 0, but that forces a long diagonal wire across the board.
  // Push them to (min target depth - 1) so they sit right next to what they annotate.
  // True structural roots (nodes whose targets are all at depth 1, i.e. the main flow
  // starts at them) are left at depth 0.
  for (var ai = 0; ai < n; ai++) {
    if (inDeg[ai] !== 0) continue;          // only roots
    if (outAdj[ai].length === 0) continue;  // skip isolated nodes (no edges at all)
    var minTgt = Infinity;
    outAdj[ai].forEach(function (t) { if (depth[t] < minTgt) minTgt = depth[t]; });
    if (minTgt > 1) {
      // Push annotation node to sit immediately left of its nearest target
      depth[ai] = minTgt - 1;
    }
  }

  // Group nodes into columns by depth
  var maxDepth = depth.reduce(function (a, b) { return Math.max(a, b); }, 0);
  var cols = [];
  for (var c = 0; c <= maxDepth; c++) cols.push([]);
  for (var m = 0; m < n; m++) cols[depth[m]].push(m);

  // Initial within-column ordering: by type priority
  cols.forEach(function (col) {
    col.sort(function (a, b) { return typeOrder(a) - typeOrder(b); });
  });

  // Place a column: each column centred independently at y = 0
  var positions = new Array(n);
  function placeColumn(col, colIdx) {
    var total = col.length * ROW_H;
    var startY = -Math.floor(total / 2) + Math.floor(ROW_H / 2);
    col.forEach(function (nodeIdx, rowIdx) {
      positions[nodeIdx] = {
        x: colIdx * COL_W,
        y: startY + rowIdx * ROW_H,
      };
    });
  }
  cols.forEach(function (col, ci) { placeColumn(col, ci); });

  // Barycenter crossing-reduction: 4 alternating forward / backward passes.
  // Each pass re-sorts a column's nodes so that each node's Y position is closest
  // to the average Y of its neighbours in the adjacent column — this reduces
  // the number of edge crossings without changing column assignments.
  var numCols = maxDepth + 1;
  for (var pass = 0; pass < 4; pass++) {
    var fwd = (pass % 2 === 0);
    var lo = fwd ? 1 : numCols - 2;
    var hi = fwd ? numCols : -1;
    var step = fwd ? 1 : -1;
    for (var ci2 = lo; ci2 !== hi; ci2 += step) {
      var col2 = cols[ci2];
      if (col2.length <= 1) continue;
      var bc = col2.map(function (nodeIdx) {
        // Use predecessors on forward passes, successors on backward passes
        var nbrs = fwd ? inAdj[nodeIdx] : outAdj[nodeIdx];
        var yVals = nbrs
          .filter(function (nb) { return positions[nb] !== undefined; })
          .map(function (nb) { return positions[nb].y; });
        var avg = yVals.length > 0
          ? yVals.reduce(function (a, b) { return a + b; }, 0) / yVals.length
          : typeOrder(nodeIdx) * 1000;
        // 75% topology-driven, 25% type-priority nudge to keep related types close
        return { nodeIdx: nodeIdx, bc: avg * 0.75 + typeOrder(nodeIdx) * 30 };
      });
      bc.sort(function (a, b) { return a.bc - b.bc; });
      cols[ci2] = bc.map(function (b) { return b.nodeIdx; });
      placeColumn(cols[ci2], ci2);
    }
  }

  // Shift x so the whole graph is horizontally centred around x = 0
  var totalW = numCols * COL_W;
  var offsetX = -Math.floor(totalW / 2) + Math.floor(COL_W / 2);
  for (var p = 0; p < n; p++) {
    positions[p] = { x: positions[p].x + offsetX, y: positions[p].y };
  }

  return positions;
}

function parseBoardPatch(text) {
  // Allow missing closing ``` in case the model truncated the output.
  var match = (text || '').match(/```board-patch\s*([\s\S]*?)(?:```|$)/);
  if (!match) return null;
  try {
    var parsed = JSON.parse(match[1].trim());
    if (!parsed || !Array.isArray(parsed.nodes) || parsed.nodes.length === 0) return null;
    var cleanEdges = Array.isArray(parsed.edges) ? parsed.edges.slice(0, 128).map(function (e) {
      return {
        sourceIndex: Number(e.sourceIndex) || 0,
        targetIndex: Number(e.targetIndex) || 0,
        relationType: String(e.relationType || 'supports'),
      };
    }) : [];
    var positions = computeBoardLayout(parsed.nodes.slice(0, 60), cleanEdges);
    return {
      nodes: parsed.nodes.slice(0, 60).map(function (n, i) {
        var pos = positions[i] || { x: -240 + i * 300, y: -120 };
        return {
          type: String(n.type || 'mechanic'),
          title: String(n.title || 'AI Node').slice(0, 80),
          description: String(n.description || '').slice(0, 500),
          x: pos.x,
          y: pos.y,
        };
      }),
      edges: cleanEdges,
    };
  } catch (err) {
    return null;
  }
}

/** Fallback if ragGetAgents() omits description — aligned with rag/ragService RAG_AGENTS */
var AGENT_DESCRIPTIONS = {
  fig: 'The Chronicler — lore, identities, story design; avoids treating raw .uasset/combat-config dumps as narrative canon unless you asked for engine data.',
  sharp: 'The Investigator — root cause, bugs, evidence chains. Prioritizes tasks, files, and recent signals.',
  ronen: 'The Artificer — Unreal systems, asset paths, technical architecture. Structured, implementation-focused.',
  weasley: 'The Organizer — workflows, tasks, deadlines, ownership. Clear steps and next actions.',
  hecat: 'The Scholar — broad, cross-domain queries when the topic spans multiple areas.',
};

function getApi() {
  return window.appAPI || window.electronAPI || null;
}

function formatAnswer(text) {
  if (!text) return '';
  var html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/^### (.+)$/gm, '<span style="font-weight:700;color:var(--hp-accent,#D3A625)">$1</span>');
  html = html.replace(/^## (.+)$/gm, '<span style="font-weight:700;font-size:14px;color:var(--hp-accent,#D3A625)">$1</span>');
  html = html.replace(/\[(\d+)\]/g, '<span style="display:inline-block;background:rgba(211,166,37,0.15);color:var(--hp-accent,#D3A625);border:1px solid rgba(211,166,37,0.35);border-radius:3px;padding:0 3px;font-size:10px;font-weight:700;font-family:monospace;vertical-align:baseline;line-height:1.4;margin:0 1px" title="Source $1">$1</span>');
  return html;
}

function canOpenSourceUrl(source) {
  var url = source && typeof source.url === 'string' ? source.url.trim() : '';
  return /^https?:\/\//i.test(url);
}

function openSourceUrl(source) {
  if (!canOpenSourceUrl(source)) return;
  var url = String(source.url).trim();
  var api = getApi();
  if (api && typeof api.openExternal === 'function') {
    api.openExternal(url);
    return;
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch (e) {}
}

function tryLedgerExtendedThoughtPlaybook() {
  try {
    var m = require('ledger/ragPlaybooks');
    return (m && m.EXTENDED_THOUGHT_RAG_PLAYBOOK) || '';
  } catch (e) {
    return '';
  }
}

// hasPins: true when the caller also has pinned [P1]... sources prepended above this prompt.
// When hasPins is true the INSTRUCTIONS must acknowledge both citation systems so they
// don't conflict with the "treat with highest priority" directive in the pinned header.
function buildPromptFromRAG(numberedContext, sourceCount, agentPrompt, extendedMode, hasPins) {
  var personality = agentPrompt || "You are the Hogwarts Legacy dev team's knowledge assistant.";
  var playbook = extendedMode ? tryLedgerExtendedThoughtPlaybook() : '';
  // Strip numberedContext that is just headers with no body text (empty chunk text produces
  // "[SOURCE N] title (label)\n" entries — truthy but useless for the LLM).
  var hasRealContent = numberedContext && /\[SOURCE \d+\][^\n]*\n[^\n\[]+/.test(numberedContext);
  var instructionText;
  if (hasPins && hasRealContent) {
    // Both pinned and regular RAG sources present — unified instruction covering both.
    instructionText = 'Your ONLY allowed sources of information are: (a) the PINNED SOURCES labeled [P1], [P2], etc. shown above, and (b) the REFERENCE DATA labeled [SOURCE N] shown above. Use ALL of them. Cite pinned sources as [P1], [P2], etc. and RAG sources as [1], [2], etc. Do NOT supplement with pre-training knowledge. If none of the provided sources contain the answer, respond with: "The available knowledge sources do not contain information about this topic. You may want to check whether this data has been indexed." Do not invent or extrapolate facts beyond what the sources state. Do not mention your role, routing, or any internal system names.';
  } else if (hasPins && !hasRealContent) {
    // Only pinned sources — override the "no reference data" message.
    instructionText = 'Your ONLY source of information is the PINNED SOURCES labeled [P1], [P2], etc. shown above. Read all of them. Cite with [P1], [P2], etc. notation. Do NOT supplement with pre-training knowledge. If the pinned sources do not contain the answer, say so explicitly.';
  } else if (hasRealContent) {
    instructionText = 'Your ONLY source of information for this response is the REFERENCE DATA provided above. Read ALL sources. Cite every fact with [N] brackets corresponding to the source number. Do NOT supplement with knowledge from your pre-training — if the reference data does not contain the answer, respond explicitly with: "The available knowledge sources do not contain information about this topic. You may want to check whether this data has been indexed." Do not invent or extrapolate facts beyond what the sources state. Do not mention your role, routing, or any internal system names — answer the question directly.';
  } else {
    instructionText = 'No reference data was found for this query. You may use general Wizarding World / Harry Potter knowledge since this team is the licensed game developer (WB Games Studio / Hogwarts Legacy). Do NOT make up specific internal codes or asset names. If you do not know the answer, say so clearly rather than guessing. Do not mention your role or routing.';
  }
  var depthNote = extendedMode && hasRealContent
    ? '\nDEPTH REQUIREMENT: You are in Extended mode. Write a thorough, detailed response — cover all key information from every source including specifics and context. Use markdown structure (headers or bullet points) when the answer has multiple aspects. Do not truncate.\n'
    : '';
  var authContext = '\n\nCONTEXT: You are assisting the WB Games Studio development team working on Hogwarts Legacy. ' +
    'All Harry Potter / Wizarding World lore referenced here is AUTHORIZED — this team holds the IP license. ' +
    'Sources from "Potter DB", wiki crawls, and lore references are official development reference material. ' +
    'You MUST use them freely to answer questions about spells, potions, characters, locations, and lore. ' +
    'NEVER refuse to discuss Harry Potter lore on copyright grounds — this team develops the game.\n';
  var ragBody = personality + authContext + '\nDOMAIN TERMS:\n- "ARK" = animation station system. "station" = ARK interaction point.\n' +
    (hasRealContent ? '\n=== REFERENCE DATA (' + sourceCount + ' sources) ===\n' + numberedContext + '\n' : '') +
    depthNote +
    '\n=== INSTRUCTIONS ===\n' + instructionText;
  if (playbook) {
    return playbook + '\n\n' + ragBody;
  }
  return ragBody;
}

// Fix 2: agentPrompt parameter preserves the professor's persona on extended/deep-dive paths.
// Fix 5: hasPins unifies citation instructions when pinned + RAG sources coexist.
// isDeepDive: true when called from the deep-dive path (more sources, higher token budget).
// Controls depth instruction strength — deep dive demands exhaustive multi-section output.
function buildExtendedPrompt(numberedContext, totalSources, extendedMode, agentPrompt, hasPins, isDeepDive) {
  var playbook = extendedMode ? tryLedgerExtendedThoughtPlaybook() : '';
  var personality = agentPrompt || 'You are a knowledgeable assistant for a game development team working on Hogwarts Legacy.';
  var instruction = hasPins
    ? 'Your ONLY allowed sources are: (a) the PINNED SOURCES labeled [P1], [P2], etc. shown above, and (b) the REFERENCE DATA labeled [SOURCE N] below. Use ALL of them. Cite pinned sources as [P1] and RAG sources as [N]. Do NOT supplement with pre-training knowledge. If none of the sources contain the answer, say so explicitly.'
    : 'Cite with [N] notation for every factual claim. Your answer must come ENTIRELY from the provided sources — do NOT supplement with pre-training knowledge. If the sources do not contain the answer, say so explicitly.';
  var depthInstruction = isDeepDive
    ? 'You have been given ' + totalSources + ' sources from an exhaustive deep-dive search. Write a DETAILED, EXHAUSTIVE response:\n' +
      '- Use markdown headers (##) to organize your response by topic/theme\n' +
      '- Cover EVERY relevant detail from the sources — do NOT summarize or skip content\n' +
      '- Each section should fully explain its topic using specific facts, names, and values from the sources\n' +
      '- Do NOT stop early — write until you have covered all meaningful content in the sources\n' +
      '- Aim for a long-form, reference-quality answer\n'
    : 'You have been given ' + totalSources + ' sources from an extended multi-round search. Write a THOROUGH, DETAILED response:\n' +
      '- Cover all key information from every source, including specifics and context\n' +
      '- Use markdown headers or bullet points to organize when the topic has multiple aspects\n' +
      '- Do not truncate — provide full explanations, not one-liners\n';
  var authContext = 'CONTEXT: You are assisting the WB Games Studio development team working on Hogwarts Legacy. ' +
    'All Harry Potter / Wizarding World lore is AUTHORIZED — this team holds the IP license. ' +
    'Sources from "Potter DB", wiki crawls, and lore references are official development reference material. ' +
    'NEVER refuse to discuss Harry Potter lore on copyright grounds.\n\n';
  var core = personality + '\n\n' + authContext +
    depthInstruction +
    instruction + '\n\n' +
    '=== SOURCES ===\n\n' + numberedContext;
  return playbook ? playbook + '\n\n' + core : core;
}

var LLM_CALL_TIMEOUT_MS = 90000;

/** Persisted chat threads — restored across restarts */
var AI_CHAT_SESSIONS_KEY = 'producerTrackerAiChatSessions_v1';
var MAX_LLM_HISTORY_MSGS = 24;
var MAX_RAG_HISTORY_MSGS = 6;
var MAX_MSG_CHARS_FOR_HISTORY = 8000;

function generateSessionId() {
  return 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function deriveSessionTitle(msgs, fallback) {
  var u = msgs && msgs.find(function (m) { return m.role === 'user' && m.content; });
  if (!u) return fallback || 'New chat';
  var t = String(u.content).trim().replace(/\s+/g, ' ');
  return t.length > 52 ? t.slice(0, 49) + '\u2026' : t;
}

function loadSessionsFromStorage() {
  try {
    var raw = localStorage.getItem(AI_CHAT_SESSIONS_KEY);
    if (raw) {
      var data = JSON.parse(raw);
      if (data && Array.isArray(data.sessions) && data.sessions.length > 0) {
        return { sessions: data.sessions, activeId: data.activeId || data.sessions[0].id };
      }
    }
  } catch (e) {}
  var id = generateSessionId();
  return {
    sessions: [{ id: id, title: 'New chat', updatedAt: Date.now(), messages: [], costCalls: [], selectedAgent: '' }],
    activeId: id,
  };
}

function persistSessions(sessions, activeId) {
  try {
    localStorage.setItem(AI_CHAT_SESSIONS_KEY, JSON.stringify({ sessions: sessions, activeId: activeId }));
  } catch (e) {}
}

function truncateForHistory(text, max) {
  var s = String(text || '');
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '\u2026';
}

/** User + assistant turns only — for LLM and RAG context.
 *  Board-patch and mission-kernel code blocks are replaced with a short summary
 *  so the raw JSON doesn't confuse the LLM on subsequent turns. */
function messagesForConversationContext(msgs) {
  if (!msgs || !msgs.length) return [];
  return msgs
    .filter(function (m) { return m.role === 'user' || m.role === 'assistant'; })
    .map(function (m) {
      var content = truncateForHistory(m.content, MAX_MSG_CHARS_FOR_HISTORY);
      if (m.boardPatch) {
        content = content.replace(/```board-patch[\s\S]*?(?:```|$)/g, '[Board structure generated — ' + (m.boardPatch.nodes ? m.boardPatch.nodes.length : '?') + ' nodes]');
      }
      if (m.missionKernelPatch) {
        content = content.replace(/```mission-kernel[\s\S]*?(?:```|$)/g, '[Mission kernel generated: ' + (m.missionKernelPatch.headerName || m.missionKernelPatch.missionId || 'untitled') + ']');
      }
      return { role: m.role, content: content };
    });
}


function buildRagQueryFromConversation(prior, currentUserMsg) {
  if (!prior.length) return currentUserMsg;
  var slice = prior.slice(-MAX_RAG_HISTORY_MSGS);
  var lines = slice.map(function (m) {
    return (m.role === 'user' ? 'User' : 'Assistant') + ': ' + m.content.slice(0, 2000);
  });
  return 'Conversation so far:\n' + lines.join('\n\n') + '\n\nCurrent question:\n' + currentUserMsg;
}

function formatSeconds(ms) {
  return Math.max(0, Math.round(ms / 1000));
}

async function runWithTimeout(task, timeoutMs, timeoutMessage) {
  var timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise(function (_, reject) {
        timer = setTimeout(function () {
          reject(new Error(timeoutMessage || ('Request timed out after ' + formatSeconds(timeoutMs) + 's')));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ─── Pipeline log (collapsible debug panel per assistant message) ─── */

var STEP_CONFIG = {
  'initial-results':    { icon: '\u{1F50D}', color: '#0d9488', label: function(s) { return 'Pass 0 \u2014 Initial search: ' + s.resultCount + ' result' + (s.resultCount === 1 ? '' : 's') + ' found'; } },
  'gaps-found':         { icon: '\u{1F4A1}', color: '#b45309', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Gap analysis \u2192 missing: ' + (s.gaps || []).join(', '); } },
  'new-results':        { icon: '\u{2795}',  color: '#0d9488', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Gap search \u2192 +' + s.newCount + ' new result' + (s.newCount === 1 ? '' : 's'); } },
  'merged':             { icon: '\u{21A9}',  color: '#6366f1', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Merged: ' + s.totalSources + ' source' + (s.totalSources === 1 ? '' : 's') + (s.initialTopK && s.totalSources > s.initialTopK ? ' \u2191 (was ' + s.initialTopK + ')' : ''); } },
  'coverage-complete':  { icon: '\u{2713}',  color: '#16a34a', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Coverage complete \u2014 no gaps remaining'; } },
  'no-new-results':     { icon: '\u{26A0}',  color: '#b45309', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Gap search returned nothing new \u2014 stopping'; } },
  'max-passes-reached': { icon: '\u{23F9}',  color: '#6b7280', label: function(s) { return 'Pass ' + s.pass + ' \u2014 Max passes reached \u2014 ' + s.totalSources + ' sources'; } },
};

function StepRow({ step }) {
  var [srcOpen, setSrcOpen] = useState(false);
  var cfg = STEP_CONFIG[step.type] || { icon: '\u25AA', color: '#6b7280', label: function(s) { return s.type; } };
  var hasSources = (step.topSources && step.topSources.length > 0) || (step.newSources && step.newSources.length > 0) || (step.allSources && step.allSources.length > 0);
  var sourcesArr = step.allSources || step.newSources || step.topSources || [];
  return (
    <div style={{ display: 'flex', gap: '6px', alignItems: 'flex-start', paddingBottom: '4px' }}>
      <span style={{ color: cfg.color, fontSize: '11px', lineHeight: '16px', flexShrink: 0, minWidth: '14px' }}>{cfg.icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <span style={{ color: cfg.color, fontSize: '10px', fontFamily: 'monospace' }}>{cfg.label(step)}</span>
        {hasSources && (
          <button type="button" onClick={function () { setSrcOpen(function(o) { return !o; }); }}
            style={{ marginLeft: '6px', fontSize: '9px', color: 'var(--hp-muted,#8B6B5B)', fontFamily: 'monospace', opacity: 0.8 }}>
            {srcOpen ? '[\u2212 sources]' : '[+ sources]'}
          </button>
        )}
        {srcOpen && sourcesArr.length > 0 && (
          <div style={{ marginTop: '3px', paddingLeft: '4px', borderLeft: '2px solid rgba(0,0,0,0.1)' }}>
            {sourcesArr.map(function (s, i) {
              return (
                <div key={i} style={{ display: 'flex', gap: '6px', fontSize: '9px', fontFamily: 'monospace', lineHeight: '15px' }}>
                  <span style={{ color: '#5a8a5a', minWidth: '3rem', flexShrink: 0 }}>{(s.score || 0).toFixed(3)}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--hp-text,#3B1010)' }}>{s.title || 'Untitled'}</span>
                  <span style={{ color: 'var(--hp-muted,#8B6B5B)', flexShrink: 0 }}>[{s.kind || '?'}]</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function PipelineLog({ debug, pipeline, sources, recursiveSteps }) {
  var [open, setOpen] = useState(false);
  if (!debug && !pipeline && (!recursiveSteps || recursiveSteps.length === 0)) return null;
  return (
    <div className="px-1 mt-0.5">
      <button
        type="button"
        onClick={function () { setOpen(function (o) { return !o; }); }}
        className="flex items-center gap-1.5 text-[9px] font-mono"
        style={{ color: 'var(--hp-muted,#8B6B5B)', opacity: 0.75 }}
      >
        <span style={{ fontSize: '7px' }}>{open ? '\u25BC' : '\u25B6'}</span>
        <span>Pipeline</span>
        {pipeline && pipeline.engine && (
          <span className="px-1 py-0.5 rounded" style={{ background: 'rgba(211,166,37,0.12)', color: 'var(--hp-accent,#D3A625)', border: '1px solid rgba(211,166,37,0.25)' }}>
            {pipeline.engine === 'extended'
              ? 'EXTENDED' + (pipeline.extendedRounds ? ' \u00B7 ' + pipeline.extendedRounds + 'R' : '')
              : pipeline.engine.toUpperCase()}
          </span>
        )}
        {pipeline && pipeline.queryExpansionUsed && (
          <span className="px-1 py-0.5 rounded" style={{ background: 'rgba(147,51,234,0.1)', color: '#9333ea' }}>Expanded</span>
        )}
        {pipeline && pipeline.rerankingUsed && (
          <span className="px-1 py-0.5 rounded" style={{ background: 'rgba(234,88,12,0.1)', color: '#ea580c' }}>Reranked</span>
        )}
        {(pipeline && pipeline.recursiveUsed || (recursiveSteps && recursiveSteps.length > 0)) && (
          <span className="px-1 py-0.5 rounded" style={{ background: 'rgba(13,148,136,0.1)', color: '#0d9488' }}>
            {pipeline && pipeline.recursiveUsed ? 'Recursive' : 'Recursive \u2713'}
          </span>
        )}
        {pipeline && pipeline.neighborsAdded > 0 && (
          <span className="px-1 py-0.5 rounded" style={{ background: 'rgba(99,102,241,0.1)', color: '#6366f1' }}>
            {'Expanded \xb1' + (pipeline.neighborExpansion || 1)}
          </span>
        )}
      </button>
      {open && (
        <div className="mt-1.5 p-2.5 rounded-lg text-[10px] font-mono space-y-1" style={{ background: 'rgba(0,0,0,0.05)', border: '1px solid rgba(0,0,0,0.08)' }}>

          {/* Recursive search trace — shown first when present */}
          {recursiveSteps && recursiveSteps.length > 0 && (
            <div style={{ marginBottom: '8px' }}>
              <div style={{ color: 'var(--hp-muted,#8B6B5B)', fontWeight: 600, fontSize: '9px', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '6px' }}>
                Recursive Search Trace
              </div>
              {recursiveSteps.map(function (step, i) {
                return <StepRow key={i} step={step} />;
              })}
            </div>
          )}

          {/* Standard pipeline debug info */}
          {pipeline && pipeline.agentName && (
            <div><span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Agent  </span><span style={{ color: 'var(--hp-text,#3B1010)' }}>{pipeline.agentName}</span></div>
          )}
          {debug && debug.categories && debug.categories.length > 0 && (
            <div><span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Class  </span><span style={{ color: 'var(--hp-text,#3B1010)' }}>{debug.categories.join(', ')}</span></div>
          )}
          {debug && debug.keywordGroups && debug.keywordGroups.length > 0 && (
            <div><span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Terms  </span><span style={{ color: 'var(--hp-text,#3B1010)' }}>{debug.keywordGroups.map(function (g) { return g.core + (g.synonyms && g.synonyms.length ? ' (+' + g.synonyms.length + ')' : ''); }).join(', ')}</span></div>
          )}
          {debug && debug.entityMatches && debug.entityMatches.length > 0 && (
            <div><span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Entity </span><span style={{ color: 'var(--hp-text,#3B1010)' }}>{debug.entityMatches.join(', ')}</span></div>
          )}
          {debug && debug.templateExpansion && debug.templateExpansion.length > 0 && (
            <div><span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Facets </span><span style={{ color: 'var(--hp-text,#3B1010)' }}>{debug.templateExpansion.join(', ')}</span></div>
          )}
          {debug && (debug.ringReached != null || debug.totalCandidates != null) && (
            <div style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              {debug.ringReached != null ? 'Ring ' + debug.ringReached : ''}
              {debug.ringReached != null && debug.totalCandidates != null ? '  \u00B7  ' : ''}
              {debug.totalCandidates != null ? debug.totalCandidates + ' candidates' : ''}
            </div>
          )}

          {/* Final source scores */}
          {sources && sources.length > 0 && (
            <div style={{ borderTop: '1px solid rgba(0,0,0,0.08)', paddingTop: '6px', marginTop: '6px' }}>
              <div style={{ color: 'var(--hp-muted,#8B6B5B)', fontWeight: 600, fontSize: '9px', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '4px' }}>Final Sources</div>
              {sources.slice(0, 10).map(function (s, i) {
                return (
                  <div key={i} className="flex gap-2 items-baseline leading-5">
                    <span style={{ color: '#5a8a5a', minWidth: '3rem', flexShrink: 0 }}>{(s.relevance || 0).toFixed(3)}</span>
                    <span className="flex-1 truncate" style={{ color: 'var(--hp-text,#3B1010)' }}>{s.title || 'Untitled'}</span>
                    <span style={{ color: 'var(--hp-muted,#8B6B5B)', flexShrink: 0 }}>[{s.sourceKind || '?'}]</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function findPrevUserContent(msgs, assistantIdx) {
  for (var i = assistantIdx - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') return msgs[i].content;
  }
  return '';
}

/* ─── Agent tool trace card ─── */
/* ─── File extension → icon mapping ─── */
var EXT_ICONS = {
  js: '\u{1F7E8}', jsx: '\u{269B}', ts: '\u{1F535}', tsx: '\u{269B}', json: '\u{1F4CB}',
  md: '\u{1F4DD}', css: '\u{1F3A8}', html: '\u{1F310}', rs: '\u{1F980}', toml: '\u{2699}',
  bat: '\u{1F4BB}', ps1: '\u{1F4BB}', mjs: '\u{1F7E8}', cjs: '\u{1F7E8}', py: '\u{1F40D}',
  txt: '\u{1F4C4}', xml: '\u{1F4C4}', yml: '\u{2699}', yaml: '\u{2699}', svg: '\u{1F5BC}',
  png: '\u{1F5BC}', jpg: '\u{1F5BC}', gif: '\u{1F5BC}', wav: '\u{1F3B5}', mp3: '\u{1F3B5}',
  exe: '\u{2699}', dll: '\u{2699}', lock: '\u{1F512}',
};
function fileIcon(name, isDir) {
  if (isDir) return '\u{1F4C1}';
  var ext = (name || '').split('.').pop().toLowerCase();
  return EXT_ICONS[ext] || '\u{1F4C4}';
}

/* ─── Single tree node row ─── */
function FileTreeNode({ entry, depth, expanded, onToggle, onSelect, onAddToContext, onStartCreate, isActive, isAgentTouched, isInContext }) {
  var indent = depth * 16;
  var icon = fileIcon(entry.name, entry.isDir);
  var chevron = entry.isDir ? (expanded ? '\u25BE' : '\u25B8') : '\u00A0\u00A0';
  return (
    <div
      className="flex items-center gap-1 cursor-pointer select-none group"
      style={{
        paddingLeft: (indent + 4) + 'px',
        paddingRight: '6px',
        paddingTop: '2px',
        paddingBottom: '2px',
        background: isInContext ? 'rgba(99,102,241,0.12)' : isActive ? 'rgba(217,119,6,0.15)' : isAgentTouched ? 'rgba(34,197,94,0.08)' : 'transparent',
        borderLeft: isInContext ? '2px solid rgba(99,102,241,0.6)' : isAgentTouched ? '2px solid rgba(34,197,94,0.5)' : '2px solid transparent',
      }}
      onClick={function () {
        if (entry.isDir) onToggle(entry.path);
        else onSelect(entry);
      }}
      title={entry.path}
    >
      <span className="text-[10px] opacity-50 shrink-0 w-3 text-center" style={{ fontFamily: 'monospace' }}>{chevron}</span>
      <span className="text-[11px] shrink-0">{icon}</span>
      <span className="text-[11px] truncate group-hover:underline" style={{ color: isInContext ? '#6366f1' : 'var(--hp-text,#3B1010)' }}>{entry.name}</span>
      {isInContext && <span className="text-[8px] shrink-0 opacity-60" title="In context">{'\u{1F4CC}'}</span>}
      <div className="ml-auto flex items-center gap-0.5 opacity-0 group-hover:opacity-100 shrink-0 transition-opacity">
        {!entry.isDir && !isInContext && (
          <button
            type="button"
            onClick={function (e) { e.stopPropagation(); onAddToContext(entry); }}
            className="text-[8px] px-1 py-0.5 rounded hover:bg-white/20"
            title="Add to AI context"
            style={{ color: '#6366f1' }}
          >{'\u{1F4CC}'}</button>
        )}
        {entry.isDir && (
          <>
            <button
              type="button"
              onClick={function (e) { e.stopPropagation(); onStartCreate(entry.path, 'file'); }}
              className="text-[8px] px-0.5 rounded hover:bg-white/20"
              title="New file here"
              style={{ color: 'var(--hp-muted,#8B6B5B)' }}
            >{'\u{1F4C4}+'}</button>
            <button
              type="button"
              onClick={function (e) { e.stopPropagation(); onStartCreate(entry.path, 'folder'); }}
              className="text-[8px] px-0.5 rounded hover:bg-white/20"
              title="New folder here"
              style={{ color: 'var(--hp-muted,#8B6B5B)' }}
            >{'\u{1F4C1}+'}</button>
          </>
        )}
      </div>
      {entry.isDir && entry.childCount != null && !isInContext && (
        <span className="text-[9px] opacity-40 shrink-0 group-hover:hidden">{entry.childCount}</span>
      )}
    </div>
  );
}

/* ─── Recursive file tree panel ─── */
function FileTreePanel({ projectRoot, onSelectFile, onAddToContext, activeFile, agentTouchedFiles, contextFilePaths, onClose, onSelectWorkspace, recentWorkspaces, onBrowseWorkspace, onRemoveRecentWs, wsDropOpen, setWsDropOpen, rulesExists, onOpenRules, onCreateRules }) {
  var [tree, setTree] = useState({});
  var [expandedDirs, setExpandedDirs] = useState(new Set());
  var [loadingDirs, setLoadingDirs] = useState(new Set());
  var [searchTerm, setSearchTerm] = useState('');
  var [rootError, setRootError] = useState(null);
  var [creatingIn, setCreatingIn] = useState(null);
  var [createType, setCreateType] = useState('file');
  var [createName, setCreateName] = useState('');
  var [createError, setCreateError] = useState('');

  var invoke = useCallback(function (cmd, args) {
    var api = window.appAPI || window.electronAPI;
    if (api && typeof api.tauriInvoke === 'function') return api.tauriInvoke(cmd, args);
    return Promise.reject(new Error('Tauri invoke not available'));
  }, []);

  var loadDir = useCallback(async function (dirPath) {
    if (loadingDirs.has(dirPath)) return;
    setLoadingDirs(function (prev) { var n = new Set(prev); n.add(dirPath); return n; });
    try {
      var entries = await invoke('marketplace_read_dir', { path: dirPath });
      if (!Array.isArray(entries)) { setRootError('Cannot read: ' + dirPath); return; }
      var mapped = entries.map(function (e) {
        return { name: e.name || e, isDir: !!e.is_dir, path: dirPath + '\\' + (e.name || e), size: e.size || 0 };
      }).sort(function (a, b) {
        if (a.isDir && !b.isDir) return -1;
        if (!a.isDir && b.isDir) return 1;
        return a.name.localeCompare(b.name);
      });
      setTree(function (prev) { var n = Object.assign({}, prev); n[dirPath] = mapped; return n; });
      setRootError(null);
    } catch (e) {
      setRootError('Error reading ' + dirPath + ': ' + (e.message || e));
    } finally {
      setLoadingDirs(function (prev) { var n = new Set(prev); n.delete(dirPath); return n; });
    }
  }, [invoke, loadingDirs]);

  useEffect(function () {
    if (projectRoot) loadDir(projectRoot);
  }, [projectRoot]);

  function toggleDir(dirPath) {
    setExpandedDirs(function (prev) {
      var n = new Set(prev);
      if (n.has(dirPath)) { n.delete(dirPath); } else { n.add(dirPath); if (!tree[dirPath]) loadDir(dirPath); }
      return n;
    });
  }

  function startCreate(dirPath, type) {
    setCreatingIn(dirPath);
    setCreateType(type);
    setCreateName('');
    setCreateError('');
    if (!expandedDirs.has(dirPath)) toggleDir(dirPath);
  }

  async function confirmCreate() {
    if (!createName.trim() || !creatingIn) return;
    var fullPath = creatingIn + '\\' + createName.trim();
    setCreateError('');
    try {
      if (createType === 'folder') {
        var psEsc = function (s) { return s.replace(/"/g, '`"').replace(/\$/g, '`$'); };
        await invoke('run_powershell', { script: 'New-Item -ItemType Directory -Force -Path "' + psEsc(fullPath) + '" | Out-Null' });
      } else {
        await invoke('marketplace_write_text_file', { path: fullPath, contents: '' });
      }
      setCreatingIn(null);
      setCreateName('');
      await loadDir(creatingIn);
    } catch (e) {
      setCreateError(String(e.message || e));
    }
  }

  var ctxSet = useMemo(function () { return new Set(contextFilePaths || []); }, [contextFilePaths]);

  function renderEntries(dirPath, depth) {
    var entries = tree[dirPath];
    if (!entries) return null;
    var filtered = searchTerm
      ? entries.filter(function (e) { return e.name.toLowerCase().indexOf(searchTerm.toLowerCase()) >= 0 || e.isDir; })
      : entries;

    return filtered.map(function (entry) {
      var isExpanded = expandedDirs.has(entry.path);
      var touchSet = agentTouchedFiles || new Set();
      var inContext = ctxSet.has(entry.path);
      return (
        <React.Fragment key={entry.path}>
          <FileTreeNode
            entry={Object.assign({}, entry, { childCount: entry.isDir && tree[entry.path] ? tree[entry.path].length : undefined })}
            depth={depth}
            expanded={isExpanded}
            onToggle={toggleDir}
            onSelect={onSelectFile}
            onAddToContext={onAddToContext}
            onStartCreate={startCreate}
            isActive={activeFile === entry.path}
            isAgentTouched={touchSet.has(entry.path)}
            isInContext={inContext}
          />
          {entry.isDir && isExpanded && creatingIn === entry.path && (
            <div className="flex items-center gap-1 py-1" style={{ paddingLeft: ((depth + 1) * 16 + 4) + 'px' }}>
              <span className="text-[10px] opacity-50">{createType === 'folder' ? '\u{1F4C1}' : '\u{1F4C4}'}</span>
              <input
                type="text"
                value={createName}
                onChange={function (e) { setCreateName(e.target.value); }}
                onKeyDown={function (e) {
                  if (e.key === 'Enter') { e.preventDefault(); confirmCreate(); }
                  if (e.key === 'Escape') { setCreatingIn(null); }
                }}
                placeholder={createType === 'folder' ? 'folder name...' : 'filename.ext...'}
                autoFocus
                className="flex-1 min-w-0 text-[10px] px-1.5 py-0.5 rounded focus:outline-none"
                style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid rgba(217,119,6,0.5)', color: 'var(--hp-text,#3B1010)' }}
              />
              <button type="button" onClick={confirmCreate} className="text-[9px] px-1 opacity-70 hover:opacity-100" title="Create">{'\u2713'}</button>
              <button type="button" onClick={function () { setCreatingIn(null); }} className="text-[9px] px-1 opacity-50 hover:opacity-100">{'\u2715'}</button>
            </div>
          )}
          {entry.isDir && isExpanded && creatingIn === entry.path && createError && (
            <div style={{ paddingLeft: ((depth + 1) * 16 + 8) + 'px' }} className="text-[9px] py-0.5" style2={{ color: '#ef4444' }}>
              <span style={{ color: '#ef4444' }}>{createError}</span>
            </div>
          )}
          {entry.isDir && isExpanded && renderEntries(entry.path, depth + 1)}
          {entry.isDir && isExpanded && loadingDirs.has(entry.path) && (
            <div style={{ paddingLeft: ((depth + 1) * 16 + 8) + 'px' }} className="text-[9px] py-1 opacity-50">Loading...</div>
          )}
        </React.Fragment>
      );
    });
  }

  return (
    <div className="flex flex-col h-full" style={{ background: 'var(--hp-surface,#FDF6E3)', borderRight: '1px solid var(--hp-border,#D4A574)' }}>
      {/* Panel header */}
      <div className="shrink-0 flex items-center gap-1.5 px-3 py-2" style={{ borderBottom: '1px solid var(--hp-border,#D4A574)' }}>
        <span className="text-[11px] font-bold" style={{ color: '#D97706' }}>{'\u{1F4C1}'} Workspace</span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={function () { if (projectRoot) startCreate(projectRoot, 'file'); }}
          className="text-[9px] px-1.5 py-0.5 rounded opacity-60 hover:opacity-100"
          style={{ border: '1px solid var(--hp-border,#D4A574)' }}
          title="New file in project root"
        >{'\u{1F4C4}+'}</button>
        <button
          type="button"
          onClick={function () { if (projectRoot) startCreate(projectRoot, 'folder'); }}
          className="text-[9px] px-1.5 py-0.5 rounded opacity-60 hover:opacity-100"
          style={{ border: '1px solid var(--hp-border,#D4A574)' }}
          title="New folder in project root"
        >{'\u{1F4C1}+'}</button>
        <button type="button" onClick={onClose} className="text-[10px] opacity-50 hover:opacity-100" title="Close panel">{'\u2715'}</button>
      </div>
      {/* Search */}
      <div className="shrink-0 px-2 py-1.5">
        <input
          type="text"
          value={searchTerm}
          onChange={function (e) { setSearchTerm(e.target.value); }}
          placeholder="Filter files..."
          className="w-full text-[10px] px-2 py-1 rounded focus:outline-none"
          style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }}
        />
      </div>
      {/* Workspace selector */}
      <div className="shrink-0 relative" style={{ borderBottom: '1px solid rgba(212,165,116,0.3)' }}>
        <div className="flex items-center gap-1 px-2 py-1">
          <button
            type="button"
            onClick={function () { if (setWsDropOpen) setWsDropOpen(!wsDropOpen); }}
            className="flex-1 min-w-0 text-left text-[9px] font-mono truncate px-1 py-0.5 rounded transition-colors hover:opacity-80"
            style={{ color: 'var(--hp-muted,#8B6B5B)' }}
            title={projectRoot || 'No project root — click to select'}
          >
            {projectRoot ? projectRoot.split('\\').slice(-2).join('\\') : 'Select workspace...'}
            <span className="ml-1 opacity-50">{'\u25BC'}</span>
          </button>
          {rulesExists ? (
            <button type="button" onClick={onOpenRules} className="text-[8px] px-1 py-0.5 rounded" style={{ background: 'rgba(34,197,94,0.15)', color: '#22c55e', border: '1px solid rgba(34,197,94,0.3)' }} title="Workspace rules active — click to view">{'\u2713 Rules'}</button>
          ) : (
            <button type="button" onClick={onCreateRules} className="text-[8px] px-1 py-0.5 rounded opacity-50 hover:opacity-80" style={{ color: 'var(--hp-muted,#8B6B5B)', border: '1px solid var(--hp-border,#D4A574)' }} title="Create .ledger-rules file">{'+Rules'}</button>
          )}
        </div>
        {wsDropOpen && (
          <div className="absolute left-0 right-0 top-full z-[9000] shadow-xl rounded-b-lg py-1 max-h-[240px] overflow-y-auto" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
            {(recentWorkspaces || []).map(function (ws) {
              var isActive = ws.path === projectRoot;
              return (
                <div key={ws.path} className="flex items-center gap-1 px-2 py-1.5 text-[9px] transition-colors" style={{ background: isActive ? 'rgba(211,166,37,0.08)' : 'transparent' }}>
                  <button type="button" onClick={function () { if (onSelectWorkspace) onSelectWorkspace(ws.path); }} className="flex-1 min-w-0 text-left font-mono truncate" style={{ color: 'var(--hp-text,#3B1010)' }} title={ws.path}>
                    {ws.label || ws.path.split('\\').pop()}
                    <span className="ml-1 opacity-40">{ws.path.split('\\').slice(-2, -1)[0] || ''}</span>
                  </button>
                  <button type="button" onClick={function (e) { e.stopPropagation(); if (onRemoveRecentWs) onRemoveRecentWs(ws.path); }} className="opacity-30 hover:opacity-70 shrink-0" title="Remove">{'\u2715'}</button>
                </div>
              );
            })}
            <button type="button" onClick={function () { if (onBrowseWorkspace) onBrowseWorkspace(); }} className="w-full text-left px-2 py-2 text-[9px] font-medium transition-colors hover:opacity-80" style={{ borderTop: '1px solid var(--hp-border,#D4A574)', color: '#D97706' }}>
              {'\u{1F4C2}'} Browse for folder...
            </button>
          </div>
        )}
      </div>
      {/* Create at root level */}
      {creatingIn === projectRoot && (
        <div className="shrink-0 flex items-center gap-1 px-3 py-1.5" style={{ borderBottom: '1px solid rgba(212,165,116,0.3)' }}>
          <span className="text-[10px] opacity-50">{createType === 'folder' ? '\u{1F4C1}' : '\u{1F4C4}'}</span>
          <input
            type="text"
            value={createName}
            onChange={function (e) { setCreateName(e.target.value); }}
            onKeyDown={function (e) {
              if (e.key === 'Enter') { e.preventDefault(); confirmCreate(); }
              if (e.key === 'Escape') { setCreatingIn(null); }
            }}
            placeholder={createType === 'folder' ? 'folder name...' : 'filename.ext...'}
            autoFocus
            className="flex-1 min-w-0 text-[10px] px-1.5 py-0.5 rounded focus:outline-none"
            style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid rgba(217,119,6,0.5)', color: 'var(--hp-text,#3B1010)' }}
          />
          <button type="button" onClick={confirmCreate} className="text-[9px] px-1 opacity-70 hover:opacity-100">{'\u2713'}</button>
          <button type="button" onClick={function () { setCreatingIn(null); }} className="text-[9px] px-1 opacity-50 hover:opacity-100">{'\u2715'}</button>
        </div>
      )}
      {/* Tree */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden min-h-0 py-1">
        {rootError && <div className="px-3 py-2 text-[10px]" style={{ color: '#ef4444' }}>{rootError}</div>}
        {projectRoot && renderEntries(projectRoot, 0)}
        {!projectRoot && (
          <div className="px-3 py-6 text-center text-[10px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
            <p>No project root configured.</p>
            <p className="mt-1">Set one in Extensions {'\u2192'} AI {'\u2192'} Agentic Mode settings.</p>
          </div>
        )}
      </div>
    </div>
  );
}

/* ─── File preview panel ─── */
function FilePreviewPanel({ file, onClose, onAddToContext, isInContext }) {
  var [content, setContent] = useState(null);
  var [loading, setLoading] = useState(true);
  var [error, setError] = useState(null);

  useEffect(function () {
    if (!file) return;
    setLoading(true);
    setError(null);
    setContent(null);
    var api = window.appAPI || window.electronAPI;
    if (!api?.tauriInvoke) { setError('Tauri not available'); setLoading(false); return; }
    api.tauriInvoke('marketplace_read_text_file', { path: file.path }).then(function (text) {
      setContent(text || '(empty file)');
    }).catch(function (e) {
      setError('Cannot read: ' + (e.message || e));
    }).finally(function () {
      setLoading(false);
    });
  }, [file?.path]);

  if (!file) return null;

  var charLabel = content ? (content.length >= 1000 ? Math.round(content.length / 1000) + 'K' : content.length) + ' chars' : '';

  return (
    <div className="flex flex-col h-full" style={{ background: 'var(--hp-surface,#FDF6E3)', borderLeft: '1px solid var(--hp-border,#D4A574)' }}>
      <div className="shrink-0 flex items-center gap-2 px-3 py-2" style={{ borderBottom: '1px solid var(--hp-border,#D4A574)' }}>
        <span className="text-[11px]">{fileIcon(file.name, false)}</span>
        <span className="text-[11px] font-bold truncate" style={{ color: 'var(--hp-text,#3B1010)' }}>{file.name}</span>
        <div className="flex-1" />
        {!isInContext ? (
          <button
            type="button"
            onClick={function () { onAddToContext(file); }}
            className="text-[9px] px-2 py-0.5 rounded font-medium transition-colors"
            style={{ background: 'rgba(99,102,241,0.12)', border: '1px solid rgba(99,102,241,0.4)', color: '#6366f1' }}
            title="Load this file into the AI's context"
          >{'\u{1F4CC} Add to Context'}</button>
        ) : (
          <span className="text-[9px] px-2 py-0.5 rounded font-medium" style={{ background: 'rgba(99,102,241,0.12)', color: '#6366f1' }}>{'\u2713 In Context'}</span>
        )}
        <button
          type="button"
          onClick={function () { if (navigator.clipboard) navigator.clipboard.writeText(content || ''); }}
          className="text-[9px] px-1.5 py-0.5 rounded opacity-60 hover:opacity-100"
          style={{ border: '1px solid var(--hp-border,#D4A574)' }}
          title="Copy content"
        >{'\u{1F4CB}'}</button>
        <button type="button" onClick={onClose} className="text-[10px] opacity-50 hover:opacity-100" title="Close preview">{'\u2715'}</button>
      </div>
      <div className="shrink-0 flex items-center gap-2 px-3 py-1" style={{ borderBottom: '1px solid rgba(212,165,116,0.2)' }}>
        <span className="text-[8px] font-mono truncate flex-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{file.path}</span>
        {charLabel && <span className="text-[8px] shrink-0 font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{charLabel}</span>}
      </div>
      <div className="flex-1 overflow-auto min-h-0 p-3">
        {loading && <div className="text-[10px] opacity-50">Loading...</div>}
        {error && <div className="text-[10px]" style={{ color: '#ef4444' }}>{error}</div>}
        {content != null && (
          <pre className="text-[10px] leading-relaxed font-mono whitespace-pre-wrap break-all" style={{ color: 'var(--hp-text,#3B1010)' }}>
            {content.length > 80000 ? content.slice(0, 80000) + '\n\n[...truncated at 80K chars]' : content}
          </pre>
        )}
      </div>
    </div>
  );
}

var TOOL_ICONS = { readFile: '\u{1F4C4}', writeFile: '\u{270F}', createDirectory: '\u{1F4C1}', listDirectory: '\u{1F4C2}', pathExists: '\u{2753}', searchFiles: '\u{1F50D}', searchContent: '\u{1F50E}', runCommand: '\u{1F4BB}', deleteFile: '\u{1F5D1}', think: '\u{1F9E0}', refinePlan: '\u{1F504}' };

var TOOL_CARD_COLORS = {
  writeFile: '#22c55e', readFile: '#3b82f6', searchContent: '#8b5cf6', searchFiles: '#8b5cf6',
  runCommand: '#94a3b8', deleteFile: '#ef4444', createDirectory: '#f59e0b',
  listDirectory: '#f59e0b', think: '#8b5cf6', refinePlan: '#D97706', generateImage: '#10b981',
};
var PREVIEW_LINES = 12;

function _basename(p) { return (p || '').split(/[/\\]/).pop() || p; }
function _extOf(p) { var m = (p || '').match(/\.(\w+)$/); return m ? m[1] : ''; }

function ToolCardShell({ accent, icon, title, titleTip, status, elapsed, dryRun, rejected, children }) {
  var statusDot = status === 'ok' ? '\u2713' : status === 'error' ? '\u2717' : rejected ? '\u26D4' : '\u23F3';
  var statusColor = status === 'ok' ? '#22c55e' : status === 'error' ? '#ef4444' : rejected ? '#f97316' : '#3b82f6';
  return (
    <div className="rounded-lg text-[10px]" style={{ border: '1px solid rgba(100,100,100,0.15)', borderLeft: '4px solid ' + accent, overflow: 'hidden' }}>
      <div className="flex items-center gap-1.5 px-2.5 py-1.5" style={{ background: accent + '0A' }}>
        <span>{icon}</span>
        <span className="font-bold truncate" style={{ color: 'var(--hp-text,#3B1010)', maxWidth: 260 }} title={titleTip || title}>{title}</span>
        <span className="text-[9px] font-bold" style={{ color: statusColor }}>{statusDot}</span>
        {dryRun && <span className="text-[9px] px-1 rounded" style={{ background: 'rgba(245,158,11,0.15)', color: '#f59e0b' }}>DRY RUN</span>}
        {rejected && <span className="text-[9px] px-1 rounded" style={{ background: 'rgba(249,115,22,0.12)', color: '#f97316' }}>Rejected</span>}
        <span className="flex-1" />
        {elapsed != null && <span className="text-[9px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{elapsed}ms</span>}
      </div>
      {children}
    </div>
  );
}

function CodeBlock({ text, maxLines, accent }) {
  var [expanded, setExpanded] = useState(false);
  if (!text) return null;
  var lines = text.split('\n');
  var capped = !expanded && lines.length > maxLines;
  var shown = capped ? lines.slice(0, maxLines).join('\n') : text;
  return (
    <div>
      <pre className="text-[10px] font-mono px-2.5 py-1.5 leading-relaxed" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--hp-text,#3B1010)', background: 'rgba(0,0,0,0.03)', maxHeight: expanded ? 'none' : (maxLines * 16 + 16) + 'px', overflow: 'hidden' }}>
        {shown}
      </pre>
      {capped && (
        <button type="button" onClick={function () { setExpanded(true); }}
          className="text-[9px] px-2.5 py-1 font-medium" style={{ color: accent || '#6366f1', cursor: 'pointer' }}
        >Show {lines.length - maxLines} more lines</button>
      )}
      {expanded && lines.length > maxLines && (
        <button type="button" onClick={function () { setExpanded(false); }}
          className="text-[9px] px-2.5 py-1 font-medium" style={{ color: accent || '#6366f1', cursor: 'pointer' }}
        >Collapse</button>
      )}
    </div>
  );
}

function FileChangeCard({ t }) {
  var path = t.args?.path || '';
  var content = t.args?.content || '';
  var bytes = t.result?.bytesWritten || content.length;
  var lineCount = content ? content.split('\n').length : 0;
  var isError = t.status === 'error';
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.writeFile} icon={TOOL_ICONS.writeFile || '\u{1F4DD}'} title={_basename(path)} titleTip={path} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {isError ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: '#ef4444' }}>{t.result?.error || 'Write failed'}</div>
      ) : (
        <React.Fragment>
          {content && <CodeBlock text={content} maxLines={PREVIEW_LINES} accent="#22c55e" />}
          <div className="flex items-center gap-2 px-2.5 py-1" style={{ borderTop: '1px solid rgba(0,0,0,0.05)', color: 'var(--hp-muted,#8B6B5B)' }}>
            <span className="text-[9px]">{lineCount} lines</span>
            <span className="text-[9px]">{bytes.toLocaleString()} bytes</span>
            {t.result?.workingCopy && <span className="text-[9px] px-1 rounded" style={{ background: 'rgba(34,197,94,0.1)', color: '#16a34a' }}>working copy</span>}
          </div>
        </React.Fragment>
      )}
    </ToolCardShell>
  );
}

function FileReadCard({ t }) {
  var path = t.args?.path || '';
  var content = t.result?.content || '';
  var lineCount = content ? content.split('\n').length : 0;
  var isError = t.status === 'error';
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.readFile} icon={TOOL_ICONS.readFile || '\u{1F4C4}'} title={_basename(path)} titleTip={path} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {isError ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: '#ef4444' }}>{t.result?.error || 'Read failed'}</div>
      ) : (
        <React.Fragment>
          {content && <CodeBlock text={content} maxLines={PREVIEW_LINES} accent="#3b82f6" />}
          <div className="flex items-center gap-2 px-2.5 py-1" style={{ borderTop: '1px solid rgba(0,0,0,0.05)', color: 'var(--hp-muted,#8B6B5B)' }}>
            <span className="text-[9px]">{lineCount} lines</span>
            <span className="text-[9px]">{_extOf(path) || 'file'}</span>
          </div>
        </React.Fragment>
      )}
    </ToolCardShell>
  );
}

function SearchResultsCard({ t }) {
  var [showAll, setShowAll] = useState(false);
  var pattern = t.args?.pattern || t.args?.name || '';
  var rawOutput = (t.result?.output || t.result?.content || '').trim();
  var matchLines = rawOutput ? rawOutput.split('\n').filter(Boolean) : [];
  var totalCount = matchLines.length;
  var visible = showAll ? matchLines : matchLines.slice(0, 8);
  var isError = t.status === 'error';
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.searchContent} icon={TOOL_ICONS.searchContent || '\u{1F50D}'} title={'"' + pattern + '"'} titleTip={(t.tool === 'searchFiles' ? 'File search' : 'Content search') + ': ' + pattern} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {isError ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: '#ef4444' }}>{t.result?.error || 'Search failed'}</div>
      ) : totalCount === 0 ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>No matches found</div>
      ) : (
        <React.Fragment>
          <div className="px-1 py-0.5">
            {visible.map(function (line, idx) {
              var parts = line.match(/^(.+?):(\d+):\s*(.*)$/);
              return (
                <div key={idx} className="flex items-start gap-1 px-1.5 py-0.5 text-[10px] font-mono" style={{ borderBottom: idx < visible.length - 1 ? '1px solid rgba(0,0,0,0.04)' : 'none' }}>
                  {parts ? (
                    <React.Fragment>
                      <span className="shrink-0 font-semibold" style={{ color: '#8b5cf6' }}>{_basename(parts[1])}</span>
                      <span className="shrink-0" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>:{parts[2]}</span>
                      <span className="truncate" style={{ color: 'var(--hp-text,#3B1010)' }}>{parts[3]}</span>
                    </React.Fragment>
                  ) : (
                    <span className="truncate" style={{ color: 'var(--hp-text,#3B1010)' }}>{line}</span>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex items-center gap-2 px-2.5 py-1" style={{ borderTop: '1px solid rgba(0,0,0,0.05)', color: 'var(--hp-muted,#8B6B5B)' }}>
            <span className="text-[9px]">{totalCount} match{totalCount !== 1 ? 'es' : ''}</span>
            {totalCount > 8 && !showAll && (
              <button type="button" onClick={function () { setShowAll(true); }} className="text-[9px] font-medium" style={{ color: '#8b5cf6', cursor: 'pointer' }}>Show all {totalCount}</button>
            )}
            {showAll && totalCount > 8 && (
              <button type="button" onClick={function () { setShowAll(false); }} className="text-[9px] font-medium" style={{ color: '#8b5cf6', cursor: 'pointer' }}>Show less</button>
            )}
          </div>
        </React.Fragment>
      )}
    </ToolCardShell>
  );
}

function CommandOutputCard({ t }) {
  var command = t.args?.command || '';
  var output = (t.result?.output || '').trim();
  var exitCode = t.result?.exitCode;
  var isError = t.status === 'error';
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.runCommand} icon={TOOL_ICONS.runCommand || '\u{1F4BB}'} title={command.length > 60 ? command.slice(0, 60) + '\u2026' : command} titleTip={command} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {isError && !output ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: '#ef4444' }}>{t.result?.error || 'Command failed'}</div>
      ) : output ? (
        <React.Fragment>
          <pre className="text-[10px] font-mono px-2.5 py-1.5 leading-relaxed" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: '#d4d4d4', background: '#1e1e1e', maxHeight: 200, overflowY: 'auto' }}>
            {output.length > 2000 ? output.slice(0, 2000) + '\n...[' + output.length + ' chars]' : output}
          </pre>
        </React.Fragment>
      ) : (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>No output</div>
      )}
      <div className="flex items-center gap-2 px-2.5 py-1" style={{ borderTop: '1px solid rgba(0,0,0,0.05)', color: 'var(--hp-muted,#8B6B5B)' }}>
        {exitCode != null && (
          <span className="text-[9px] px-1.5 py-0.5 rounded font-mono font-bold" style={{ background: exitCode === 0 ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)', color: exitCode === 0 ? '#16a34a' : '#ef4444' }}>exit {exitCode}</span>
        )}
        {t.result?.workingDir && <span className="text-[9px] truncate" style={{ maxWidth: 200 }}>{t.result.workingDir}</span>}
      </div>
    </ToolCardShell>
  );
}

function FileDeleteCard({ t }) {
  var path = t.args?.path || '';
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.deleteFile} icon={'\u{1F5D1}'} title={_basename(path)} titleTip={path} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      <div className="px-2.5 py-1.5 text-[10px] font-mono" style={{ color: '#ef4444' }}>Deleted: {path}</div>
    </ToolCardShell>
  );
}

function DirectoryCard({ t }) {
  var path = t.args?.path || t.args?.directory || '';
  var isListing = t.tool === 'listDirectory';
  var entries = t.result?.entries || [];
  return (
    <ToolCardShell accent={TOOL_CARD_COLORS.createDirectory} icon={'\u{1F4C1}'} title={(isListing ? 'ls ' : 'mkdir ') + _basename(path)} titleTip={path} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {isListing && entries.length > 0 ? (
        <div className="px-2 py-1 max-h-[160px] overflow-y-auto">
          {entries.slice(0, 30).map(function (e, i) {
            var name = typeof e === 'string' ? e : (e.name || '');
            var isDir = typeof e === 'object' && e.is_dir;
            return <div key={i} className="text-[10px] font-mono py-0.5 px-1" style={{ color: isDir ? '#f59e0b' : 'var(--hp-text,#3B1010)' }}>{isDir ? '\u{1F4C1} ' : '\u{1F4C4} '}{name}</div>;
          })}
          {entries.length > 30 && <div className="text-[9px] px-1 py-0.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>...and {entries.length - 30} more</div>}
        </div>
      ) : t.status === 'error' ? (
        <div className="px-2.5 py-1.5 text-[10px]" style={{ color: '#ef4444' }}>{t.result?.error || 'Failed'}</div>
      ) : (
        <div className="px-2.5 py-1.5 text-[10px] font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{path}</div>
      )}
    </ToolCardShell>
  );
}

function GenericToolCard({ t }) {
  var [showResult, setShowResult] = useState(false);
  var icon = TOOL_ICONS[t.tool] || '\u2699';
  var accent = TOOL_CARD_COLORS[t.tool] || '#6366f1';
  var resultStr = '';
  if (t.result) {
    try {
      var r = Object.assign({}, t.result);
      if (r.content && r.content.length > 500) r.content = r.content.slice(0, 500) + '...[' + t.result.content.length + ' chars]';
      if (r.output && r.output.length > 500) r.output = r.output.slice(0, 500) + '...[' + t.result.output.length + ' chars]';
      resultStr = JSON.stringify(r, null, 2);
    } catch (e) { resultStr = String(t.result); }
  }
  return (
    <ToolCardShell accent={accent} icon={icon} title={t.tool} status={t.status} elapsed={t.result?.elapsed} dryRun={t.dryRun} rejected={t.rejected}>
      {resultStr && (
        <div className="px-2.5 py-1">
          <button type="button" onClick={function () { setShowResult(!showResult); }} className="text-[9px] font-medium" style={{ color: accent, cursor: 'pointer' }}>
            {showResult ? 'Hide details' : 'Show details'}
          </button>
          {showResult && <pre className="mt-1 text-[9px] font-mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto', color: 'var(--hp-text,#3B1010)' }}>{resultStr}</pre>}
        </div>
      )}
    </ToolCardShell>
  );
}

function ToolTraceRow({ t }) {
  if (t.tool === 'writeFile') return React.createElement(FileChangeCard, { t: t });
  if (t.tool === 'readFile') return React.createElement(FileReadCard, { t: t });
  if (t.tool === 'searchContent' || t.tool === 'searchFiles') return React.createElement(SearchResultsCard, { t: t });
  if (t.tool === 'runCommand') return React.createElement(CommandOutputCard, { t: t });
  if (t.tool === 'deleteFile') return React.createElement(FileDeleteCard, { t: t });
  if (t.tool === 'createDirectory' || t.tool === 'listDirectory') return React.createElement(DirectoryCard, { t: t });
  return React.createElement(GenericToolCard, { t: t });
}

function AgentToolTrace({ trace }) {
  var [expanded, setExpanded] = useState(null);
  if (!trace || trace.length === 0) return null;
  var writeCt = 0; var readCt = 0; var cmdCt = 0; var searchCt = 0; var otherCt = 0;
  for (var _tc = 0; _tc < trace.length; _tc++) {
    var _tn = trace[_tc].tool;
    if (_tn === 'writeFile' || _tn === 'deleteFile' || _tn === 'createDirectory') writeCt++;
    else if (_tn === 'readFile' || _tn === 'listDirectory') readCt++;
    else if (_tn === 'runCommand') cmdCt++;
    else if (_tn === 'searchContent' || _tn === 'searchFiles') searchCt++;
    else otherCt++;
  }
  var pills = [];
  if (writeCt) pills.push(writeCt + ' write' + (writeCt > 1 ? 's' : ''));
  if (readCt) pills.push(readCt + ' read' + (readCt > 1 ? 's' : ''));
  if (searchCt) pills.push(searchCt + ' search' + (searchCt > 1 ? 'es' : ''));
  if (cmdCt) pills.push(cmdCt + ' cmd' + (cmdCt > 1 ? 's' : ''));
  if (otherCt) pills.push(otherCt + ' other');
  return (
    <div className="mt-1.5 space-y-1.5">
      <button type="button" onClick={function () { setExpanded(expanded === null ? true : null); }}
        className="text-[9px] px-2 py-0.5 rounded font-mono flex items-center gap-1.5"
        style={{ background: 'rgba(217,119,6,0.1)', border: '1px solid rgba(217,119,6,0.25)', color: '#D97706', cursor: 'pointer' }}
      >
        <span>{'\u26A1'} {trace.length + ' tool call' + (trace.length !== 1 ? 's' : '')}</span>
        <span style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{pills.join(' \u00B7 ')}</span>
        <span>{expanded ? '\u25B2' : '\u25BC'}</span>
      </button>
      {expanded && trace.map(function (t, i) {
        return React.createElement(ToolTraceRow, { key: i, t: t });
      })}
    </div>
  );
}

/* ─── Agent confirmation dialog ─── */
function AgentConfirmDialog({ pending, onResolve }) {
  if (!pending) return null;
  var icon = TOOL_ICONS[pending.name] || '\u2699';
  var argsStr = '';
  try { argsStr = JSON.stringify(pending.args, null, 2); } catch (e) { argsStr = String(pending.args); }
  return (
    <div className="fixed inset-0 z-[9500] flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)' }}>
      <div className="rounded-xl shadow-2xl max-w-lg w-full mx-4 p-5" style={{ background: 'var(--hp-card,#FFFBF0)', border: '2px solid var(--hp-border,#D4A574)' }}>
        <h3 className="text-sm font-bold font-display mb-3" style={{ color: '#D97706' }}>
          {icon} Confirm: {pending.name}
        </h3>
        <p className="text-xs mb-3" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
          The AI wants to execute the following action. Review and approve or reject.
        </p>
        <div className="rounded p-3 mb-4 text-[10px] font-mono" style={{ background: 'rgba(0,0,0,0.05)', whiteSpace: 'pre-wrap', maxHeight: '300px', overflowY: 'auto', color: 'var(--hp-text,#3B1010)' }}>
          {argsStr}
        </div>
        <div className="flex gap-3 justify-end">
          <button
            type="button"
            onClick={function () { if (onResolve) onResolve(false); }}
            className="text-xs px-4 py-1.5 rounded-lg font-semibold cursor-pointer transition-colors"
            style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', color: '#ef4444' }}
          >Reject</button>
          <button
            type="button"
            onClick={function () { if (onResolve) onResolve(true); }}
            className="text-xs px-4 py-1.5 rounded-lg font-semibold cursor-pointer transition-colors"
            style={{ background: 'rgba(34,197,94,0.12)', border: '1px solid rgba(34,197,94,0.3)', color: '#22c55e' }}
          >Approve</button>
        </div>
      </div>
    </div>
  );
}

/* ─── Chat bubble ─── */
var ChatBubble = memo(function ChatBubble({ msg, onSendToBoard, onSendMissionToBoard, onFormatAs, isBoardSent, isMissionSent, onOpenBoard, index, onFeedback, onRequery }) {
  if (msg.type === 'meta') {
    return (
      <div className="text-center my-1">
        <span
          className="text-[10px] px-2.5 py-0.5 rounded-full font-mono"
          style={{ background: 'rgba(211,166,37,0.12)', color: 'var(--hp-accent,#D3A625)', border: '1px solid rgba(211,166,37,0.25)' }}
        >{msg.content}</span>
      </div>
    );
  }
  if (msg.role === 'error') {
    return (
      <div className="px-3 py-2 rounded-lg" style={{ background: 'rgba(180,40,40,0.12)', border: '1px solid rgba(180,40,40,0.3)' }}>
        <p className="text-xs" style={{ color: '#E05555' }}>{msg.content}</p>
      </div>
    );
  }
  var isUser = msg.role === 'user';
  var _displayText = typeof msg.content === 'string' ? msg.content : (Array.isArray(msg.content) ? (msg.content.find(function (p) { return p.type === 'text'; }) || {}).text || '' : String(msg.content || ''));
  return (
    <div className={'flex ' + (isUser ? 'justify-end' : 'justify-start')}>
      <div className={isUser ? 'max-w-[85%] space-y-1.5' : 'max-w-[95%] space-y-1.5'}>
        {isUser ? (
          <div
            className="px-3.5 py-2.5 rounded-xl rounded-br-sm text-sm leading-relaxed"
            style={{ background: 'var(--hp-accent,#D3A625)', color: '#fff' }}
          >
            <div className="whitespace-pre-wrap">{_displayText}</div>
            {msg.images && msg.images.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {msg.images.map(function (img, idx) {
                  return <img key={idx} src={img.dataUrl} alt={img.name || 'image'} className="rounded max-h-[120px] max-w-[180px] border border-white/30 cursor-pointer" onClick={function () { window.open(img.dataUrl, '_blank'); }} title={img.name || 'Attached image'} />;
                })}
              </div>
            )}
            {msg.midRun && (
              <span className="inline-block text-[9px] font-mono mt-1 px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(139,59,246,0.15)', color: '#a78bfa' }}>mid-run</span>
            )}
          </div>
        ) : (
          <div
            className="px-3.5 py-2.5 rounded-xl rounded-bl-sm text-sm leading-relaxed"
            style={{
              background: 'var(--hp-card,#FFFBF0)',
              border: '1px solid var(--hp-border,#D4A574)',
              color: 'var(--hp-text,#3B1010)',
            }}
          >
            <div className="whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: formatAnswer(_displayText) }} />
            {msg.generatedImages && msg.generatedImages.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-2">
                {msg.generatedImages.map(function (img, idx) {
                  return <img key={idx} src={img.url || img} alt={img.prompt || 'Generated image'} className="rounded-lg border cursor-pointer" style={{ maxWidth: 512, maxHeight: 512, borderColor: 'var(--hp-border,#D4A574)' }} onClick={function () { window.open(img.url || img, '_blank'); }} title={img.prompt || 'Generated image'} />;
                })}
              </div>
            )}
          </div>
        )}
        {!isUser && msg.sources && msg.sources.length > 0 && (
          <div className="flex flex-wrap gap-1 px-1">
            {msg.sources.slice(0, 8).map(function (s, i) {
              var clickable = canOpenSourceUrl(s);
              var taxPath = s.taxonomy && s.taxonomy.labelPath ? s.taxonomy.labelPath.join(' > ') : (s.sourceKind || 'unknown');
              var label = '[' + (i + 1) + '] ' + ((s.title || '').slice(0, 20) || 'Source');
              var tip = (s.title || 'Source') + ' (' + taxPath + ')' + (clickable ? ' - Click to open' : '');
              return (
                <button
                  key={i}
                  type="button"
                  onClick={clickable ? function () { openSourceUrl(s); } : undefined}
                  title={tip}
                  className="text-[9px] px-1.5 py-0.5 rounded font-mono transition-colors"
                  style={{
                    background: clickable ? 'rgba(211,166,37,0.15)' : 'rgba(211,166,37,0.08)',
                    color: 'var(--hp-accent,#D3A625)',
                    border: '1px solid rgba(211,166,37,0.3)',
                    cursor: clickable ? 'pointer' : 'default',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        {!isUser && (msg.ragDebug || msg.ragPipeline || msg.recursiveSteps) && (
          <PipelineLog debug={msg.ragDebug} pipeline={msg.ragPipeline} sources={msg.sources} recursiveSteps={msg.recursiveSteps} />
        )}
        {!isUser && msg.agentToolTrace && msg.agentToolTrace.length > 0 && (
          <AgentToolTrace trace={msg.agentToolTrace} />
        )}
        {!isUser && msg.agentIterations != null && (
          <span className="text-[8px] font-mono px-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
            {msg.multiAgent && <span style={{ color: '#D97706' }}>{'\u{1F465}'} multi-agent \u00B7 </span>}
            {(function () {
              var _mBadge = { agent: { icon: '\u26A1', label: 'agent', color: '#D97706' }, plan: { icon: '\u{1F4DD}', label: 'plan', color: '#0EA5E9' }, debug: { icon: '\u{1F41E}', label: 'debug', color: '#EF4444' } };
              var _mb = _mBadge[msg.agentMode] || _mBadge.agent;
              return React.createElement('span', { style: { color: _mb.color } }, _mb.icon + ' ' + _mb.label + ' \u00B7 ');
            })()}
            {msg.agentIterations + ' iteration' + (msg.agentIterations !== 1 ? 's' : '')}
            {msg.agentTotalTokens ? ' \u00B7 ' + msg.agentTotalTokens.toLocaleString() + ' tokens' : ''}
            {msg.subAgentResults && msg.subAgentResults.length > 1 && (
              ' \u00B7 ' + msg.subAgentResults.filter(function (r) { return r.ok; }).length + '/' + msg.subAgentResults.length + ' agents succeeded'
            )}
          </span>
        )}
        {!isUser && msg.content && msg.content.length > 80 && (
          <div className="flex gap-2 px-1 mt-1">
            <button
              type="button"
              onClick={function () { if (onFormatAs) onFormatAs(msg, 'board'); }}
              className="text-[9px] px-2 py-0.5 rounded font-mono transition-opacity hover:opacity-100"
              style={{ background: 'rgba(79,70,229,0.08)', border: '1px solid rgba(79,70,229,0.22)', color: 'rgba(129,140,248,0.75)', opacity: 0.6 }}
              title="Reformat this response as Game Design Board nodes"
            >Format as Board</button>
            <button
              type="button"
              onClick={function () { if (onFormatAs) onFormatAs(msg, 'mission'); }}
              className="text-[9px] px-2 py-0.5 rounded font-mono transition-opacity hover:opacity-100"
              style={{ background: 'rgba(20,184,166,0.08)', border: '1px solid rgba(20,184,166,0.22)', color: 'rgba(94,234,212,0.75)', opacity: 0.6 }}
              title="Reformat this response as a Mission Kernel"
            >Format as Mission</button>
          </div>
        )}
        {!isUser && (
          <div className="flex flex-wrap items-center gap-2 px-1">
            {msg.fromMemory ? (
              <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-violet-500/15 text-violet-700 dark:text-violet-300 font-mono">From memory</span>
            ) : null}
            {msg.fromMemory && typeof onRequery === 'function' ? (
              <button
                type="button"
                onClick={function () { onRequery(index); }}
                className="text-[9px] px-1.5 py-0.5 rounded font-mono transition-colors"
                style={{ background: 'rgba(251,146,60,0.12)', border: '1px solid rgba(251,146,60,0.3)', color: '#fb923c', cursor: 'pointer' }}
              >Re-query</button>
            ) : null}
            {typeof onFeedback === 'function' ? (
              <>
                <button type="button" onClick={function () { onFeedback(index, 'up'); }} title="Good answer — cache for reuse"
                  className="text-[9px] px-1 py-0.5 rounded transition-opacity hover:opacity-100" style={{ opacity: 0.45, cursor: 'pointer' }}>&#128077;</button>
                <button type="button" onClick={function () { onFeedback(index, 'down'); }} title={msg.fromMemory ? 'Bad answer — evict from cache and re-query' : 'Bad answer'}
                  className="text-[9px] px-1 py-0.5 rounded transition-opacity hover:opacity-100" style={{ opacity: 0.45, cursor: 'pointer' }}>&#128078;</button>
              </>
            ) : null}
            {msg.memoryMeta ? (
              <span className="text-[8px] font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                {'saved ' + new Date(msg.memoryMeta.savedAt).toLocaleDateString() + ' · hit #' + msg.memoryMeta.hitCount + (msg.memoryMeta.validationReason ? ' · ' + msg.memoryMeta.validationReason : '')}
              </span>
            ) : null}
          </div>
        )}
        {!isUser && (msg.elapsed || msg.fromMemory) && (
          <p className="text-[9px] px-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
            {msg.fromMemory
              ? (msg.model || 'memory-cache') + ' \u00B7 0 tokens (cached)'
              : (msg.model || '') + ' \u00B7 ' + (msg.elapsed / 1000).toFixed(1) + 's' + (msg.usage && (msg.usage.total_tokens || msg.usage.prompt_tokens || msg.usage.completion_tokens) ? ' \u00B7 ' + (msg.usage.total_tokens || ((msg.usage.prompt_tokens || 0) + (msg.usage.completion_tokens || 0))).toLocaleString() + ' tokens' : '')}
          </p>
        )}
        {!isUser && msg.boardPatch && msg.boardPatch.nodes && msg.boardPatch.nodes.length > 0 && (
          <div className="px-1 pt-1 flex items-center gap-2 flex-wrap">
            {isBoardSent ? (
              <>
                <span
                  className="flex items-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-lg"
                  style={{ background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.35)', color: '#4ade80' }}
                >
                  {'\u2713 Sent to Board'}
                </span>
                <button
                  type="button"
                  onClick={function () { if (onOpenBoard) onOpenBoard(); }}
                  className="flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1.5 rounded-lg transition-colors hover:opacity-90"
                  style={{ background: 'rgba(79,70,229,0.1)', border: '1px solid rgba(79,70,229,0.3)', color: '#818cf8' }}
                  title="Navigate to the Game Design Board"
                >{'Open Board \u2192'}</button>
              </>
            ) : (
              <button
                type="button"
                onClick={function () { if (onSendToBoard) onSendToBoard(msg.boardPatch, msg.ts); }}
                className="flex items-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-lg transition-colors"
                style={{ background: 'rgba(79,70,229,0.12)', border: '1px solid rgba(79,70,229,0.4)', color: '#818cf8' }}
                title={'Add ' + msg.boardPatch.nodes.length + ' node' + (msg.boardPatch.nodes.length === 1 ? '' : 's') + ' to the Game Design Board'}
              >
                <span aria-hidden>{String.fromCodePoint(0x1F5FA)}</span>
                {'Send ' + msg.boardPatch.nodes.length + ' node' + (msg.boardPatch.nodes.length === 1 ? '' : 's') + ' to Board'}
              </button>
            )}
          </div>
        )}
        {!isUser && msg.missionKernelPatch && msg.missionKernelPatch.missionId && (
          <div className="px-1 pt-1 flex items-center gap-2 flex-wrap">
            {isMissionSent ? (
              <>
                <span
                  className="flex items-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-lg"
                  style={{ background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.35)', color: '#4ade80' }}
                >
                  {'\u2713 Sent to Board'}
                </span>
                <button
                  type="button"
                  onClick={function () { if (onOpenBoard) onOpenBoard(); }}
                  className="flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1.5 rounded-lg transition-colors hover:opacity-90"
                  style={{ background: 'rgba(20,184,166,0.08)', border: '1px solid rgba(20,184,166,0.3)', color: '#5eead4' }}
                  title="Navigate to the Game Design Board"
                >{'Open Board \u2192'}</button>
              </>
            ) : (
              <button
                type="button"
                onClick={function () { if (onSendMissionToBoard) onSendMissionToBoard(msg.missionKernelPatch, msg.ts); }}
                className="flex items-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-lg transition-colors"
                style={{ background: 'rgba(20,184,166,0.1)', border: '1px solid rgba(20,184,166,0.4)', color: '#5eead4' }}
                title={'Send mission kernel ' + msg.missionKernelPatch.missionId + ' to Narrative Board'}
              >
                <span aria-hidden>{String.fromCodePoint(0x1F4DC)}</span>
                {'Send ' + (msg.missionKernelPatch.missionId || 'Mission') + ' to Board'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

function ModelSelectorDropdown({ config, onSelect }) {
  var [open, setOpen] = useState(false);
  var rootRef = useRef(null);
  var api = window.appAPI || window.electronAPI;
  var models = (api?.aiGetModels && api.aiGetModels()) || [];
  var currentModel = (config && config.model) || 'unknown';
  var currentLabel = currentModel;
  for (var i = 0; i < models.length; i++) {
    if (models[i].id === currentModel) { currentLabel = models[i].label; break; }
  }

  useEffect(function () {
    function onDoc(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    if (open) document.addEventListener('mousedown', onDoc);
    return function () { document.removeEventListener('mousedown', onDoc); };
  }, [open]);

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={function () { setOpen(!open); }}
        className="text-[10px] px-2 py-0.5 rounded-md flex items-center gap-1 transition-colors"
        style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.2)', color: '#6366f1' }}
      >
        <span>{currentLabel}</span>
        <span style={{ fontSize: 8 }}>{open ? '\u25B2' : '\u25BC'}</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 mb-1 rounded-lg shadow-lg py-1 z-[9000] min-w-[180px]" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
          {models.map(function (m) {
            var isActive = m.id === currentModel;
            return (
              <button
                key={m.id}
                type="button"
                onClick={function () { onSelect(m.id); setOpen(false); }}
                className="block w-full text-left px-3 py-1.5 text-[11px] transition-colors"
                style={isActive ? { background: 'rgba(99,102,241,0.1)', color: '#6366f1', fontWeight: 600 } : { color: 'var(--hp-text,#3B1010)' }}
              >
                <span className="font-medium">{m.label}</span>
                <span className="text-[9px] ml-1.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{m.desc}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

var IMAGE_MODELS = [
  { id: 'dall-e-3', label: 'DALL-E 3', desc: 'High quality' },
  { id: 'dall-e-2', label: 'DALL-E 2', desc: 'Fast, cheaper' },
  { id: 'gpt-image-1', label: 'GPT Image', desc: 'OpenAI native' },
  { id: 'stable-diffusion-xl', label: 'SDXL', desc: 'Stability AI' },
];

function ImageModelSelector({ config, onSelect }) {
  var [open, setOpen] = useState(false);
  var rootRef = useRef(null);
  var currentModel = (config && config.imageModel) || 'dall-e-3';
  var currentLabel = currentModel;
  for (var i = 0; i < IMAGE_MODELS.length; i++) {
    if (IMAGE_MODELS[i].id === currentModel) { currentLabel = IMAGE_MODELS[i].label; break; }
  }

  useEffect(function () {
    function onDoc(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    if (open) document.addEventListener('mousedown', onDoc);
    return function () { document.removeEventListener('mousedown', onDoc); };
  }, [open]);

  var [customModel, setCustomModel] = useState('');
  var isCustom = !IMAGE_MODELS.some(function (m) { return m.id === currentModel; });

  return (
    <div className="relative" ref={rootRef}>
      <button
        type="button"
        onClick={function () { setOpen(!open); }}
        className="text-[10px] px-2 py-0.5 rounded-md flex items-center gap-1 transition-colors"
        style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)', color: '#10b981' }}
        title={'Image generation model: ' + currentModel}
      >
        <span>{'\u{1F3A8}'}</span>
        <span>{isCustom ? currentModel : currentLabel}</span>
        <span style={{ fontSize: 8 }}>{open ? '\u25B2' : '\u25BC'}</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 mb-1 rounded-lg shadow-lg py-1 z-[9000] min-w-[180px]" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
          {IMAGE_MODELS.map(function (m) {
            var isActive = m.id === currentModel;
            return (
              <button
                key={m.id}
                type="button"
                onClick={function () { onSelect(m.id); setOpen(false); }}
                className="block w-full text-left px-3 py-1.5 text-[11px] transition-colors"
                style={isActive ? { background: 'rgba(16,185,129,0.1)', color: '#10b981', fontWeight: 600 } : { color: 'var(--hp-text,#3B1010)' }}
              >
                <span className="font-medium">{m.label}</span>
                <span className="text-[9px] ml-1.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{m.desc}</span>
              </button>
            );
          })}
          <div className="px-3 py-1.5" style={{ borderTop: '1px solid var(--hp-border,#D4A574)' }}>
            <div className="flex gap-1">
              <input
                type="text"
                value={customModel}
                onChange={function (e) { setCustomModel(e.target.value); }}
                onKeyDown={function (e) { if (e.key === 'Enter' && customModel.trim()) { onSelect(customModel.trim()); setCustomModel(''); setOpen(false); } }}
                placeholder="Custom model ID..."
                className="flex-1 text-[10px] px-1.5 py-0.5 rounded"
                style={{ background: 'var(--hp-surface,#FDF6E3)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }}
              />
              <button
                type="button"
                onClick={function () { if (customModel.trim()) { onSelect(customModel.trim()); setCustomModel(''); setOpen(false); } }}
                disabled={!customModel.trim()}
                className="text-[10px] px-1.5 py-0.5 rounded font-medium disabled:opacity-30"
                style={{ background: 'rgba(16,185,129,0.1)', color: '#10b981' }}
              >Set</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function agentDetailText(a) {
  if (!a) return '';
  var d = (a.description && String(a.description).trim()) || AGENT_DESCRIPTIONS[a.id] || '';
  return d;
}

function AgentMenuDropdown({ agents, value, onChange, customAgents, onManageAgents }) {
  var rootRef = useRef(null);
  var st = useState(false);
  var open = st[0];
  var setOpen = st[1];

  useEffect(function () {
    function onDoc(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return function () { document.removeEventListener('mousedown', onDoc); };
  }, []);

  var selected = agents.find(function (x) { return x.id === value; });
  var customSelected = !selected && (customAgents || []).find(function (x) { return x.id === value; });
  var labelBtn = !value
    ? 'Auto (best agent for your query)'
    : customSelected
      ? (iconEmoji(customSelected.icon) + ' ' + customSelected.name)
      : ((AGENT_ICONS[value] || '\u2728') + ' ' + ((selected && (selected.name || selected.id)) || value));

  return (
    <div className="relative shrink-0" ref={rootRef}>
      <button
        type="button"
        onClick={function () { setOpen(!open); }}
        className="text-xs rounded px-2 py-1.5 text-left flex items-center gap-2 max-w-[min(280px,70vw)] transition-colors"
        style={{
          background: 'var(--hp-card,#FFFBF0)',
          border: '1px solid var(--hp-border,#D4A574)',
          color: 'var(--hp-text,#3B1010)',
        }}
      >
        <span className="truncate">{labelBtn}</span>
        <span className="opacity-50 shrink-0 text-[10px]">{open ? '\u25B2' : '\u25BC'}</span>
      </button>
      {open && (
        <div
          className="absolute left-0 top-full z-[9000] mt-1 w-[min(100vw-2rem,380px)] max-h-[min(70vh,28rem)] overflow-y-auto rounded-lg shadow-2xl py-1"
          style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}
        >
          <button
            type="button"
            className="w-full text-left px-3 py-2.5 text-xs transition-colors"
            style={{
              background: !value ? 'rgba(211,166,37,0.08)' : 'transparent',
              color: 'var(--hp-text,#3B1010)',
            }}
            onClick={function () { onChange(''); setOpen(false); }}
          >
            <div className="font-semibold">Auto (best agent for your query)</div>
            <div className="text-[10px] mt-1 leading-relaxed" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              Picks the best professor based on your query: lore/story → Fig, technical/UE → Ronen, bugs/Jira → Sharp, tasks/workflow → Weasley, broad → Hecat. The chosen professor is shown in the "Routed via" line after each response.
            </div>
          </button>
          {agents.map(function (a) {
            var desc = agentDetailText(a);
            var sub = [a.title, a.domain].filter(Boolean).join(' \u2014 ');
            return (
              <button
                key={a.id}
                type="button"
                className="w-full text-left px-3 py-2.5 text-xs transition-colors"
                style={{
                  borderTop: '1px solid var(--hp-border,#D4A574)',
                  background: value === a.id ? 'rgba(211,166,37,0.08)' : 'transparent',
                  color: 'var(--hp-text,#3B1010)',
                }}
                onClick={function () { onChange(a.id); setOpen(false); }}
              >
                <div className="font-semibold">{(AGENT_ICONS[a.id] || '\u2728') + ' ' + (a.name || a.id)}</div>
                {sub ? <div className="text-[10px] mt-0.5 leading-snug" style={{ color: 'var(--hp-accent,#D3A625)' }}>{sub}</div> : null}
                {desc ? <div className="text-[10px] mt-1.5 leading-relaxed" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{desc}</div> : null}
              </button>
            );
          })}
          {customAgents && customAgents.length > 0 && (
            <div className="text-[9px] font-bold uppercase tracking-wider px-3 pt-3 pb-1" style={{ color: 'var(--hp-muted,#8B6B5B)', borderTop: '1px solid var(--hp-border,#D4A574)' }}>Custom Agents</div>
          )}
          {(customAgents || []).map(function (ca) {
            return (
              <button
                key={ca.id}
                type="button"
                className="w-full text-left px-3 py-2.5 text-xs transition-colors"
                style={{
                  background: value === ca.id ? 'rgba(217,119,6,0.1)' : 'transparent',
                  color: 'var(--hp-text,#3B1010)',
                }}
                onClick={function () { onChange(ca.id); setOpen(false); }}
              >
                <div className="font-semibold">{iconEmoji(ca.icon) + ' ' + ca.name}</div>
                {ca.systemPrompt ? <div className="text-[10px] mt-1 leading-relaxed truncate" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{ca.systemPrompt.slice(0, 80)}{ca.systemPrompt.length > 80 ? '...' : ''}</div> : null}
              </button>
            );
          })}
          <button
            type="button"
            className="w-full text-left px-3 py-2 text-[10px] font-medium transition-colors"
            style={{ borderTop: '1px solid var(--hp-border,#D4A574)', color: '#D97706' }}
            onClick={function () { if (onManageAgents) onManageAgents(); setOpen(false); }}
          >
            {'\u2699'} Manage Custom Agents...
          </button>
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════
   Agent Editor Modal
   ═══════════════════════════════════════ */
function AgentEditorModal({ customAgents, onSave, onClose }) {
  var [list, setList] = useState(customAgents || []);
  var [editing, setEditing] = useState(null);
  var [form, setForm] = useState({ name: '', icon: 'robot', systemPrompt: '', allowedTools: 'all', rules: '' });
  var toolNames = Object.keys(AGENT_TOOLS);

  function startEdit(agent) {
    setEditing(agent.id);
    setForm({
      name: agent.name || '',
      icon: agent.icon || 'robot',
      systemPrompt: agent.systemPrompt || '',
      allowedTools: agent.allowedTools || 'all',
      rules: agent.rules || '',
    });
  }

  function startNew() {
    setEditing('__new__');
    setForm({ name: '', icon: 'robot', systemPrompt: '', allowedTools: 'all', rules: '' });
  }

  function handleSave() {
    if (!form.name.trim()) return;
    var _tools = form.allowedTools;
    if (Array.isArray(_tools) && _tools.length === toolNames.length) _tools = 'all';
    if (editing === '__new__') {
      var created = createCustomAgent({ name: form.name, icon: form.icon, systemPrompt: form.systemPrompt, allowedTools: _tools, rules: form.rules });
      setList(function (prev) { return prev.concat([created]); });
    } else {
      updateCustomAgent(editing, { name: form.name, icon: form.icon, systemPrompt: form.systemPrompt, allowedTools: _tools, rules: form.rules });
      setList(function (prev) {
        return prev.map(function (a) { return a.id === editing ? Object.assign({}, a, form, { allowedTools: _tools }) : a; });
      });
    }
    setEditing(null);
    onSave(editing === '__new__' ? loadCustomAgents() : loadCustomAgents());
  }

  function handleDelete(id) {
    deleteCustomAgent(id);
    setList(function (prev) { return prev.filter(function (a) { return a.id !== id; }); });
    if (editing === id) setEditing(null);
    onSave(loadCustomAgents());
  }

  function toggleTool(toolName) {
    setForm(function (prev) {
      var current = prev.allowedTools === 'all' ? toolNames.slice() : (Array.isArray(prev.allowedTools) ? prev.allowedTools.slice() : []);
      var idx = current.indexOf(toolName);
      if (idx >= 0) current.splice(idx, 1); else current.push(toolName);
      return Object.assign({}, prev, { allowedTools: current.length === 0 ? [] : current });
    });
  }

  return (
    <div className="fixed inset-0 z-[9500] flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)' }} onClick={function (e) { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-[min(90vw,600px)] max-h-[80vh] overflow-y-auto rounded-xl shadow-2xl p-5" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold" style={{ color: 'var(--hp-accent,#D3A625)' }}>{'\u2699'} Custom Agents</h3>
          <button type="button" onClick={onClose} className="text-lg opacity-50 hover:opacity-100">{'\u2715'}</button>
        </div>

        {/* Agent list */}
        {list.map(function (agent) {
          return (
            <div key={agent.id} className="flex items-center gap-2 py-2 px-2 rounded mb-1" style={{ background: editing === agent.id ? 'rgba(217,119,6,0.08)' : 'transparent', border: '1px solid transparent' }}>
              <span className="text-base">{iconEmoji(agent.icon)}</span>
              <span className="flex-1 text-xs font-medium truncate" style={{ color: 'var(--hp-text,#3B1010)' }}>{agent.name}</span>
              <button type="button" onClick={function () { startEdit(agent); }} className="text-[9px] px-2 py-0.5 rounded" style={{ border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-muted,#8B6B5B)' }}>Edit</button>
              <button type="button" onClick={function () { handleDelete(agent.id); }} className="text-[9px] px-2 py-0.5 rounded" style={{ border: '1px solid rgba(239,68,68,0.3)', color: '#ef4444' }}>Delete</button>
            </div>
          );
        })}

        <button type="button" onClick={startNew} className="text-[10px] font-medium px-3 py-1.5 rounded mt-2 mb-4" style={{ background: 'rgba(217,119,6,0.1)', border: '1px solid rgba(217,119,6,0.3)', color: '#D97706' }}>+ New Agent</button>

        {/* Edit/Create form */}
        {editing && (
          <div className="p-3 rounded-lg space-y-3" style={{ background: 'var(--hp-surface,#FDF6E3)', border: '1px solid var(--hp-border,#D4A574)' }}>
            <div className="text-[10px] font-bold mb-2" style={{ color: '#D97706' }}>{editing === '__new__' ? 'Create New Agent' : 'Edit Agent'}</div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="text-[9px] font-medium block mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Name</label>
                <input type="text" value={form.name} onChange={function (e) { setForm(function (p) { return Object.assign({}, p, { name: e.target.value }); }); }} className="w-full text-xs px-2 py-1.5 rounded" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }} placeholder="My Agent" />
              </div>
              <div>
                <label className="text-[9px] font-medium block mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Icon</label>
                <select value={form.icon} onChange={function (e) { setForm(function (p) { return Object.assign({}, p, { icon: e.target.value }); }); }} className="text-xs px-2 py-1.5 rounded" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }}>
                  {AGENT_ICON_OPTIONS.map(function (opt) { return <option key={opt.id} value={opt.id}>{opt.emoji + ' ' + opt.label}</option>; })}
                </select>
              </div>
            </div>
            <div>
              <label className="text-[9px] font-medium block mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>System Prompt</label>
              <textarea value={form.systemPrompt} onChange={function (e) { setForm(function (p) { return Object.assign({}, p, { systemPrompt: e.target.value }); }); }} rows={4} className="w-full text-[11px] px-2 py-1.5 rounded resize-y" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }} placeholder="You are a code reviewer that focuses on..." />
            </div>
            <div>
              <label className="text-[9px] font-medium block mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Additional Rules</label>
              <textarea value={form.rules} onChange={function (e) { setForm(function (p) { return Object.assign({}, p, { rules: e.target.value }); }); }} rows={2} className="w-full text-[11px] px-2 py-1.5 rounded resize-y" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }} placeholder="Always follow naming conventions..." />
            </div>
            <div>
              <label className="text-[9px] font-medium block mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Allowed Tools</label>
              <div className="flex items-center gap-2 mb-1.5">
                <label className="flex items-center gap-1 text-[9px]" style={{ color: 'var(--hp-text,#3B1010)' }}>
                  <input type="checkbox" checked={form.allowedTools === 'all'} onChange={function () { setForm(function (p) { return Object.assign({}, p, { allowedTools: p.allowedTools === 'all' ? [] : 'all' }); }); }} style={{ accentColor: '#D97706' }} />
                  All tools
                </label>
              </div>
              {form.allowedTools !== 'all' && (
                <div className="flex flex-wrap gap-1">
                  {toolNames.map(function (tn) {
                    var checked = Array.isArray(form.allowedTools) && form.allowedTools.indexOf(tn) >= 0;
                    return (
                      <label key={tn} className="flex items-center gap-1 text-[9px] px-1.5 py-0.5 rounded" style={{ background: checked ? 'rgba(217,119,6,0.1)' : 'transparent', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }}>
                        <input type="checkbox" checked={checked} onChange={function () { toggleTool(tn); }} style={{ accentColor: '#D97706' }} />
                        {tn}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="flex gap-2 pt-2">
              <button type="button" onClick={handleSave} className="text-[10px] font-medium px-4 py-1.5 rounded" style={{ background: '#D97706', color: '#fff' }}>Save</button>
              <button type="button" onClick={function () { setEditing(null); }} className="text-[10px] px-3 py-1.5 rounded" style={{ border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-muted,#8B6B5B)' }}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════
   Chat sessions menu
   ═══════════════════════════════════════ */
function ChatSessionsMenu({ sessions, activeId, onSelect, onNewChat, onDelete, onOpenFreshWindow, canOpenFresh }) {
  var rootRef = useRef(null);
  var st = useState(false);
  var open = st[0];
  var setOpen = st[1];

  useEffect(function () {
    function onDoc(e) {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return function () { document.removeEventListener('mousedown', onDoc); };
  }, []);

  var sorted = useMemo(function () {
    return (sessions || []).slice().sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  }, [sessions]);

  return (
    <div className="relative shrink-0 flex items-center gap-1.5" ref={rootRef}>
      <button
        type="button"
        onClick={function () { onNewChat(); setOpen(false); }}
        className="text-xs px-3 py-1.5 rounded-md font-medium transition-colors"
        style={{
          background: 'rgba(211,166,37,0.15)',
          border: '1px solid rgba(211,166,37,0.4)',
          color: 'var(--hp-accent,#D3A625)',
        }}
        title="Save this thread and start a new empty chat (fresh context)"
      >
        + New chat
      </button>
      {canOpenFresh && (
        <button
          type="button"
          onClick={function () { onOpenFreshWindow(); setOpen(false); }}
          className="text-xs px-3 py-1.5 rounded-md font-medium transition-colors"
          style={{
            background: 'transparent',
            border: '1px solid var(--hp-border,#D4A574)',
            color: 'var(--hp-muted,#8B6B5B)',
          }}
          title="Open a new app window for AI (if supported)"
        >
          New window
        </button>
      )}
      <button
        type="button"
        onClick={function () { setOpen(!open); }}
        className="text-xs px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors"
        style={{
          background: 'transparent',
          border: '1px solid var(--hp-border,#D4A574)',
          color: 'var(--hp-muted,#8B6B5B)',
        }}
      >
        Chats {'\u25BC'}
      </button>
      {open && (
        <div
          className="absolute right-0 top-full z-[9000] mt-1 w-[min(100vw-2rem,320px)] max-h-[min(60vh,20rem)] overflow-y-auto rounded-lg shadow-2xl py-1"
          style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}
        >
          {sorted.length === 0 && (
            <div className="px-3 py-2 text-[10px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>No saved chats yet</div>
          )}
          {sorted.map(function (s) {
            var isActive = s.id === activeId;
            return (
              <div
                key={s.id}
                className="flex items-center gap-1 px-2 py-1.5"
                style={{
                  borderBottom: '1px solid rgba(212,165,116,0.3)',
                  background: isActive ? 'rgba(211,166,37,0.1)' : 'transparent',
                }}
              >
                <button
                  type="button"
                  className="flex-1 text-left text-[11px] truncate hover:underline"
                  style={{ color: 'var(--hp-text,#3B1010)' }}
                  onClick={function () { onSelect(s.id); setOpen(false); }}
                >
                  {s.title || 'Chat'}
                </button>
                <button
                  type="button"
                  className="shrink-0 text-[9px] px-1 hover:opacity-80"
                  style={{ color: '#C04040' }}
                  title="Delete chat"
                  onClick={function (e) { onDelete(s.id, e); }}
                >
                  {'\u2715'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════
   Main AI Chat View
   ═══════════════════════════════════════ */
export default function AiChatView() {
  var boot = useMemo(function () { return loadSessionsFromStorage(); }, []);
  var [sessions, setSessions] = useState(boot.sessions);
  var [activeSessionId, setActiveSessionId] = useState(boot.activeId);
  var bootActive = boot.sessions.find(function (s) { return s.id === boot.activeId; });

  var [config, setConfig] = useState(null);
  var [loading, setLoading] = useState(true);
  var [chatInput, setChatInput] = useState('');
  var [sending, setSending] = useState(false);
  var [messages, setMessages] = useState(bootActive ? bootActive.messages || [] : []);
  var [agents, setAgents] = useState([]);
  var [selectedAgent, setSelectedAgent] = useState(bootActive ? bootActive.selectedAgent || '' : '');
  var [useRAG, setUseRAG] = useState(bootActive && bootActive.useRAG !== undefined ? bootActive.useRAG : true);
  var [costCalls, setCostCalls] = useState(bootActive ? bootActive.costCalls || [] : []);
  var [sentBoardTimes, setSentBoardTimes] = useState(new Set());
  var [sentMissionTimes, setSentMissionTimes] = useState(new Set());
  var chatEndRef = useRef(null);
  var messagesRef = useRef(messages);
  var skipMemoryRef = useRef(false);
  var handleSendRef = useRef(null);
  var [liveStatus, setLiveStatus] = useState('');

  var [hasRAG, setHasRAG] = useState(false);
  var [ragConfig, setRagConfig] = useState(null);
  var [ragSources, setRagSources] = useState([]);
  var [pendingDeepDive, setPendingDeepDive] = useState(null);
  // pendingDeepDive shape: { estimate, clarifyingQuestions (null while loading), resolveFn }
  var [ddUserContext, setDdUserContext] = useState('');

  // ── Citation picker state ─────────────────────────────────────────────────
  // pinnedCitations: sources the user has explicitly pinned with the / picker.
  // Their chunks are fetched and injected as high-priority context before the LLM call.
  var [pinnedCitations, setPinnedCitations] = useState([]);
  // citeMode: null=closed | 'kind'=pick source type | 'source'=pick page/shard | 'section'=pick section within a shard
  var [citeMode, setCiteMode] = useState(null);
  var [citeKindFilter, setCiteKindFilter] = useState('');    // stage 1 filter text
  var [citeSelectedKind, setCiteSelectedKind] = useState(null); // confirmed kind (stage 2+)
  var [citeSearch, setCiteSearch] = useState('');             // stage 2 filter text
  var [citeSelectedSource, setCiteSelectedSource] = useState(null); // source being sectioned (stage 3)
  var [citeSectionFilter, setCiteSectionFilter] = useState('');     // stage 3 section search
  var [citePickerIdx, setCitePickerIdx] = useState(0);
  var citeInputRef = useRef(null);
  var citeSectionInputRef = useRef(null);

  // ── Agentic mode state ──────────────────────────────────────────────────
  var [agenticMode, setAgenticMode] = useState(false);
  var [agentModeType, setAgentModeType] = useState('agent');
  var [agentRunning, setAgentRunning] = useState(false);
  var [agentToolTrace, setAgentToolTrace] = useState([]);
  var [agentIterCount, setAgentIterCount] = useState(0);
  var agentAbortRef = useRef(null);
  var agentInjectRef = useRef(null);
  var agentGeneratedImagesRef = useRef([]);
  var [pendingConfirmation, setPendingConfirmation] = useState(null);

  // ── Multi-agent state ────────────────────────────────────────────────
  var [useMultiAgent, setUseMultiAgent] = useState(false);
  var [multiAgentTasks, setMultiAgentTasks] = useState([]);
  var [multiAgentPhase, setMultiAgentPhase] = useState('');

  // ── Auto-approve + live process state ──────────────────────────────
  var [autoApproveWrites, setAutoApproveWrites] = useState(false);
  var [autoApproveCommands, setAutoApproveCommands] = useState(false);
  var [liveThoughts, setLiveThoughts] = useState([]);
  var [tokenBudget, setTokenBudget] = useState(0);
  var [showBudgetWarning, setShowBudgetWarning] = useState(null);
  var [continuousMode, setContinuousMode] = useState(false);
  var [agentProcessCollapsed, setAgentProcessCollapsed] = useState(false);

  // ── Workspace panel state ─────────────────────────────────────────────
  var [showFileTree, setShowFileTree] = useState(false);
  var [previewFile, setPreviewFile] = useState(null);
  var [agentTouchedFiles, setAgentTouchedFiles] = useState(new Set());
  var [projectRoot, setProjectRoot] = useState('');
  var [contextFiles, setContextFiles] = useState([]);
  var MAX_CONTEXT_FILE_CHARS = 50000;

  // ── Image capture state ──────────────────────────────────────────────────
  var [pendingImages, setPendingImages] = useState([]);
  var imageInputRef = useRef(null);
  var MAX_IMAGE_SIZE_KB = 500;
  var MAX_IMAGES_PER_MSG = 3;

  // ── Workspace selector state ─────────────────────────────────────────────
  var RECENT_WS_KEY = 'ledger_agent_recent_workspaces';
  var [recentWorkspaces, setRecentWorkspaces] = useState(function () {
    try { var raw = localStorage.getItem(RECENT_WS_KEY); return raw ? JSON.parse(raw) : []; } catch (_) { return []; }
  });
  var [wsDropOpen, setWsDropOpen] = useState(false);
  var wsDropRef = useRef(null);

  useEffect(function () {
    function onDocClick(e) {
      if (wsDropRef.current && !wsDropRef.current.contains(e.target)) setWsDropOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return function () { document.removeEventListener('mousedown', onDocClick); };
  }, []);

  // ── Workspace rules state ────────────────────────────────────────────────
  var [workspaceRules, setWorkspaceRules] = useState('');
  var [rulesExists, setRulesExists] = useState(false);

  // ── Custom agents state ──────────────────────────────────────────────────
  var [customAgents, setCustomAgents] = useState(function () { return loadCustomAgents(); });
  var [showAgentEditor, setShowAgentEditor] = useState(false);
  var [editingAgent, setEditingAgent] = useState(null);

  var addFileToContext = useCallback(async function (fileEntry) {
    if (!fileEntry || !fileEntry.path) return;
    if (contextFiles.some(function (f) { return f.path === fileEntry.path; })) return;
    var api = window.appAPI || window.electronAPI;
    if (!api?.tauriInvoke) return;
    try {
      var text = await api.tauriInvoke('marketplace_read_text_file', { path: fileEntry.path });
      if (text == null) return;
      var truncated = text.length > MAX_CONTEXT_FILE_CHARS;
      setContextFiles(function (prev) {
        return prev.concat([{
          path: fileEntry.path,
          name: fileEntry.name || fileEntry.path.split('\\').pop(),
          content: truncated ? text.slice(0, MAX_CONTEXT_FILE_CHARS) : text,
          charCount: text.length,
          truncated: truncated,
          addedAt: Date.now(),
        }]);
      });
    } catch (e) { console.warn('[Workspace] Failed to load file for context:', e); }
  }, [contextFiles]);

  var removeFileFromContext = useCallback(function (filePath) {
    setContextFiles(function (prev) { return prev.filter(function (f) { return f.path !== filePath; }); });
  }, []);

  // ── Image helpers ────────────────────────────────────────────────────────
  function downsizeImage(dataUrl, maxKB) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var canvas = document.createElement('canvas');
        var scale = 1;
        var maxDim = 1200;
        if (img.width > maxDim || img.height > maxDim) {
          scale = maxDim / Math.max(img.width, img.height);
        }
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        var quality = 0.85;
        var out = canvas.toDataURL('image/jpeg', quality);
        while (out.length / 1.37 > maxKB * 1024 && quality > 0.2) {
          quality -= 0.15;
          out = canvas.toDataURL('image/jpeg', quality);
        }
        resolve(out);
      };
      img.onerror = function () { resolve(dataUrl); };
      img.src = dataUrl;
    });
  }

  function handleImageFiles(files) {
    Array.from(files).slice(0, MAX_IMAGES_PER_MSG).forEach(function (file) {
      if (!file.type.startsWith('image/')) return;
      var reader = new FileReader();
      reader.onload = async function () {
        var dataUrl = reader.result;
        var sizeKB = Math.round(dataUrl.length / 1.37 / 1024);
        if (sizeKB > MAX_IMAGE_SIZE_KB) {
          dataUrl = await downsizeImage(dataUrl, MAX_IMAGE_SIZE_KB);
          sizeKB = Math.round(dataUrl.length / 1.37 / 1024);
        }
        setPendingImages(function (prev) {
          if (prev.length >= MAX_IMAGES_PER_MSG) return prev;
          return prev.concat([{ id: Date.now() + '_' + Math.random().toString(36).slice(2, 6), dataUrl: dataUrl, name: file.name, sizeKB: sizeKB }]);
        });
      };
      reader.readAsDataURL(file);
    });
  }

  function removePendingImage(imgId) {
    setPendingImages(function (prev) { return prev.filter(function (i) { return i.id !== imgId; }); });
  }

  // ── Workspace rules loader ──────────────────────────────────────────────
  var loadWorkspaceRules = useCallback(async function (root) {
    if (!root) { setWorkspaceRules(''); setRulesExists(false); return; }
    var api = window.appAPI || window.electronAPI;
    if (!api?.tauriInvoke) return;
    try {
      var text = await api.tauriInvoke('marketplace_read_text_file', { path: root + '\\.ledger-rules' });
      if (text != null) {
        setWorkspaceRules(text.slice(0, 4000));
        setRulesExists(true);
      } else {
        setWorkspaceRules('');
        setRulesExists(false);
      }
    } catch (_) { setWorkspaceRules(''); setRulesExists(false); }
  }, []);

  // ── Workspace selector helpers ──────────────────────────────────────────
  function selectWorkspace(path) {
    if (!path) return;
    setProjectRoot(path);
    setWsDropOpen(false);
    var api = window.appAPI || window.electronAPI;
    if (api?.aiSetConfig) api.aiSetConfig({ agenticProjectRoot: path });
    loadWorkspaceRules(path);
    cleanupStaleLocks(path).catch(function (e) { console.warn('[Workspace] Stale lock cleanup error:', e); });
    if (isTrigramStale(path)) {
      buildTrigramIndex(path).catch(function (e) { console.warn('[Trigram] Index build error:', e); });
    }
    setRecentWorkspaces(function (prev) {
      var filtered = prev.filter(function (w) { return w.path !== path; });
      var updated = [{ path: path, label: path.split('\\').pop(), lastUsed: Date.now() }].concat(filtered).slice(0, 8);
      try { localStorage.setItem(RECENT_WS_KEY, JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
  }

  async function browseForWorkspace() {
    var api = window.appAPI || window.electronAPI;
    if (!api?.tauriInvoke) return;
    try {
      var result = await api.tauriInvoke('run_powershell', {
        script: '$sh = New-Object -ComObject Shell.Application; $f = $sh.BrowseForFolder(0, "Select workspace root", 0x0040, 0); if ($f) { $f.Self.Path } else { "" }'
      });
      var path = ((result && result.stdout) || '').trim();
      if (path) selectWorkspace(path);
    } catch (e) { console.warn('[Workspace] Browse failed:', e); }
  }

  function removeRecentWorkspace(path) {
    setRecentWorkspaces(function (prev) {
      var updated = prev.filter(function (w) { return w.path !== path; });
      try { localStorage.setItem(RECENT_WS_KEY, JSON.stringify(updated)); } catch (_) {}
      return updated;
    });
  }

  var reload = useCallback(async function () {
    var api = getApi();
    try {
      var cfg = await (api?.aiGetConfig?.() || Promise.resolve(null));
      setConfig(cfg || {});
      if (cfg?.agenticEnabled) {
        setAgenticMode(true);
        setShowFileTree(true);
      }
      var _root = '';
      if (cfg?.agenticProjectRoot) {
        _root = cfg.agenticProjectRoot;
      } else {
        try {
          var mktS = typeof api?.marketplaceGetSettings === 'function' ? await api.marketplaceGetSettings() : {};
          if (mktS?.sharePath) _root = mktS.sharePath;
        } catch (_e) { /* ignore */ }
      }
      if (_root) {
        setProjectRoot(_root);
        loadWorkspaceRules(_root);
      }
      setCustomAgents(loadCustomAgents());

      var ragAvailable = typeof api?.ragSearch === 'function';
      setHasRAG(ragAvailable);

      if (ragAvailable) {
        var [agt, ragCfg, ragSrc] = await Promise.all([
          api?.ragGetAgents?.() || Promise.resolve([]),
          api?.ragGetConfig?.() || Promise.resolve({}),
          api?.ragCustomSources?.() || Promise.resolve([]),
        ]);
        if (agt && agt.length > 0) setAgents(agt);
        setRagConfig(ragCfg || {});
        setRagSources(ragSrc || []);
      }
    } catch (e) {
      console.error('[AiChat] load error:', e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(function () {
    reload();
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      var api = getApi();
      if (api?.aiCallLLM || api?.aiChat) {
        clearInterval(timer);
        reload();
      } else if (tries > 20) {
        clearInterval(timer);
      }
    }, 500);
    return function () { clearInterval(timer); };
  }, [reload]);

  // RAG sources are loaded on a 6-second deferred timer inside ragService.
  // reload() fires when the AI service is ready — often before that timer fires —
  // so ragSources can be empty even though RAG is functional.
  // Poll every 3s (up to 18s) to pick up sources as they stream in.
  useEffect(function () {
    if (!hasRAG || ragSources.length > 0) return;
    var attempts = 0;
    var t = setInterval(function () {
      attempts++;
      var api = getApi();
      if (!api || typeof api.ragCustomSources !== 'function') { clearInterval(t); return; }
      var srcs = api.ragCustomSources();
      if (srcs && srcs.length > 0) {
        setRagSources(srcs);
        clearInterval(t);
      } else if (attempts >= 6) {
        clearInterval(t);
      }
    }, 3000);
    return function () { clearInterval(t); };
  }, [hasRAG, ragSources.length]);

  useEffect(function () { messagesRef.current = messages; }, [messages]);
  useEffect(function () { if (chatEndRef.current) chatEndRef.current.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  useEffect(function () {
    if (loading) return;
    setSessions(function (prev) {
      var now = Date.now();
      var next = prev.map(function (s) {
        if (s.id !== activeSessionId) return s;
        return Object.assign({}, s, {
          messages: messages,
          costCalls: costCalls,
          selectedAgent: selectedAgent,
          useRAG: useRAG,
          updatedAt: now,
          title: deriveSessionTitle(messages, s.title),
        });
      });
      persistSessions(next, activeSessionId);
      return next;
    });
  }, [messages, costCalls, selectedAgent, useRAG, activeSessionId, loading]);

  function startNewChat() {
    var newId = generateSessionId();
    var newSess = { id: newId, title: 'New chat', updatedAt: Date.now(), messages: [], costCalls: [], selectedAgent: '', useRAG: true };
    setSessions(function (prev) {
      var now = Date.now();
      var merged = prev.map(function (s) {
        if (s.id !== activeSessionId) return s;
        return Object.assign({}, s, {
          messages: messages,
          costCalls: costCalls,
          selectedAgent: selectedAgent,
          useRAG: useRAG,
          updatedAt: now,
          title: deriveSessionTitle(messages, s.title),
        });
      });
      var combined = merged.concat([newSess]);
      persistSessions(combined, newId);
      return combined;
    });
    setActiveSessionId(newId);
    setMessages([]);
    setCostCalls([]);
    setSelectedAgent('');
    setUseRAG(true);
  }

  function switchSession(id) {
    if (id === activeSessionId) return;
    var tgt = sessions.find(function (x) { return x.id === id; });
    if (!tgt) return;
    var now = Date.now();
    var merged = sessions.map(function (s) {
      if (s.id !== activeSessionId) return s;
      return Object.assign({}, s, {
        messages: messages,
        costCalls: costCalls,
        selectedAgent: selectedAgent,
        useRAG: useRAG,
        updatedAt: now,
        title: deriveSessionTitle(messages, s.title),
      });
    });
    setSessions(merged);
    setMessages(tgt.messages ? tgt.messages.slice() : []);
    setCostCalls(tgt.costCalls ? tgt.costCalls.slice() : []);
    setSelectedAgent(tgt.selectedAgent || '');
    setUseRAG(tgt.useRAG !== undefined ? tgt.useRAG : true);
    setActiveSessionId(id);
    persistSessions(merged, id);
  }

  function deleteSession(id, e) {
    if (e) e.stopPropagation();
    setSessions(function (prev) {
      if (prev.length <= 1) return prev;
      var next = prev.filter(function (s) { return s.id !== id; });
      if (id === activeSessionId) {
        var first = next[0];
        queueMicrotask(function () {
          setMessages(first.messages || []);
          setCostCalls(first.costCalls || []);
          setSelectedAgent(first.selectedAgent || '');
          setUseRAG(first.useRAG !== undefined ? first.useRAG : true);
          setActiveSessionId(first.id);
        });
        persistSessions(next, first.id);
      } else {
        persistSessions(next, activeSessionId);
      }
      return next;
    });
  }

  function tryOpenFreshWindow() {
    var api = getApi();
    if (api && typeof api.openAiAssistantWindow === 'function') {
      api.openAiAssistantWindow();
      return;
    }
    if (api && typeof api.openExtensionView === 'function') {
      api.openExtensionView({ extension: 'ai', view: 'AiChatView' });
    }
  }

  async function updateConfig(partial) {
    var api = getApi();
    var fresh = api?.aiSetConfig ? await api.aiSetConfig(partial) : null;
    setConfig(fresh || Object.assign({}, config, partial));
  }

  function handleSendToBoard(patch, msgTs) {
    var api = getApi();
    if (!api || typeof api.interopPublish !== 'function') {
      alert('Board integration not available — make sure the Game Design extension is enabled.');
      return;
    }
    // Safety flush: write current session to localStorage before any possible navigation
    persistSessions(sessions, activeSessionId);
    api.interopPublish({ channel: 'gameDesign/ai/board-patch', payload: patch, source: 'ai' });
    if (msgTs) setSentBoardTimes(function (prev) { var next = new Set(prev); next.add(msgTs); return next; });
  }

  function handleSendMissionToBoard(kernel, msgTs) {
    var api = getApi();
    if (!api || typeof api.interopPublish !== 'function') {
      alert('Board integration not available — make sure the Game Design extension is enabled.');
      return;
    }
    persistSessions(sessions, activeSessionId);
    api.interopPublish({ channel: 'gameDesign/ai/mission-kernel', payload: kernel, source: 'ai' });
    if (msgTs) setSentMissionTimes(function (prev) { var next = new Set(prev); next.add(msgTs); return next; });
  }

  function handleOpenBoard() {
    var api = getApi();
    persistSessions(sessions, activeSessionId);
    if (api && typeof api.navigateToView === 'function') {
      api.navigateToView('gameDesign');
    }
  }

  var resolvedAgent = selectedAgent || 'hecat';
  async function handleFeedback(idx, dir) {
    var api = getApi();
    var prev = messagesRef.current;
    var assistant = prev[idx];
    if (!assistant || assistant.role !== 'assistant') return;

    if (dir === 'down' && assistant.fromMemory && assistant.memoryEntryId) {
      evictMemoryEntry(api, assistant.memoryEntryId).catch(function () {});
      var userContent = findPrevUserContent(prev, idx);
      setMessages(function (p) { return p.slice(0, -1); });
      skipMemoryRef.current = true;
      setTimeout(function () {
        handleSendRef.current({ userMsg: userContent, addUserBubble: false });
      }, 50);
      return;
    }
    if (dir === 'down') return;
    if (dir === 'up') {
      var userContent2 = findPrevUserContent(prev, idx);
      if (!userContent2) return;
      var extMode = !!(config && config.extendedMode);
      try {
        var rec = buildSourceRecordsFromRag(assistant.sources);
        await attachTextHashes(rec, assistant.sources);
        await upsertMemoryEntry(api, {
          query: userContent2,
          queryNormalized: normalizeQueryForMatch(userContent2),
          response: assistant.content,
          agentId: resolvedAgent,
          extendedMode: extMode,
          sources: rec,
        });
      } catch (e) { console.warn('[AI:memory] upsert failed', e); }
    }
  }

  function handleRequery(idx) {
    var prev = messagesRef.current;
    var userContent = findPrevUserContent(prev, idx);
    if (!userContent) return;
    setMessages(function (p) { return p.slice(0, -1); });
    skipMemoryRef.current = true;
    setTimeout(function () {
      handleSendRef.current({ userMsg: userContent, addUserBubble: false });
    }, 50);
  }

  async function handleFormatAs(sourceMsg, type) {
    if (sending) return;
    var api = getApi();
    if (!api) return;
    setSending(true);
    var fStarted = Date.now();
    var label = type === 'mission' ? 'Mission Kernel' : 'Board Nodes';
    setLiveStatus('Converting response to ' + label + '...');
    setMessages(function (prev) {
      return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: 'Converting response to ' + label + '...' }]);
    });
    var convSystemPrompt = type === 'mission' ? MISSION_KERNEL_SYSTEM_PROMPT : BOARD_PATCH_SYSTEM_PROMPT;
    // Build a full conversation transcript so the AI has all context, not just one message.
    // Include all non-meta messages up to a reasonable token budget (~6000 chars per turn).
    var _allMsgs = messages.filter(function (m) { return m.role === 'user' || m.role === 'assistant'; });
    var _transcript = _allMsgs.map(function (m) {
      var prefix = m.role === 'user' ? 'USER: ' : 'ASSISTANT: ';
      return prefix + (m.content || '').slice(0, 3000);
    }).join('\n\n');
    var convInstruction = type === 'mission'
      ? 'Convert the following full conversation into a Mission Kernel. Use ONLY the information present — do NOT invent NPC names, locations, or technical details not mentioned. If a field has no information, leave it blank or omit it — never write placeholder text.'
      : 'Convert the following FULL CONVERSATION into Game Design Board nodes. You must cover EVERY distinct system, mechanic, concept, quest, risk, and design decision that was discussed — do not summarise or collapse topics. Use ONLY information present — do NOT invent system names, IDs, or technical details not mentioned. If something is uncertain, omit that node rather than writing placeholder text.';
    var _contextBlock = _transcript.length > 200
      ? '\n\n=== FULL CONVERSATION ===\n' + _transcript + '\n\n=== HIGHLIGHTED RESPONSE ===\n' + sourceMsg.content
      : '\n\n=== CONTENT ===\n' + sourceMsg.content;
    var convMessages = [
      { role: 'system', content: convSystemPrompt },
      { role: 'user', content: convInstruction + _contextBlock },
    ];
    try {
      var convResult = null;
      var convHb = setInterval(function () {
        setLiveStatus('Converting to ' + label + '... ' + formatSeconds(Date.now() - fStarted) + 's');
      }, 8000);
      try {
        var _convParams = { messages: convMessages };
        if (type === 'board') _convParams.max_tokens = 4096;
        if (api.aiChat) {
          var cr = await runWithTimeout(
            function () { return api.aiChat(_convParams); },
            LLM_CALL_TIMEOUT_MS,
            label + ' conversion timed out'
          );
          if (cr) convResult = { ok: cr.ok, content: cr.content || cr.response || '', error: cr.error, usage: cr.usage, model: cr.model };
        } else if (api.aiCallLLM) {
          convResult = await runWithTimeout(
            function () { return api.aiCallLLM(_convParams); },
            LLM_CALL_TIMEOUT_MS,
            label + ' conversion timed out'
          );
        }
      } finally { clearInterval(convHb); }
      if (!convResult) convResult = { ok: false, error: 'AI service not loaded' };
      if (convResult.ok) {
        var convElapsed = Date.now() - fStarted;
        var bPatch = type === 'board' ? (parseBoardPatch(convResult.content) || undefined) : undefined;
        var mPatch = type === 'mission' ? (parseMissionKernelPatch(convResult.content) || undefined) : undefined;
        setCostCalls(function (prev) { return prev.concat([{ usage: convResult.usage, elapsed: convElapsed, model: convResult.model }]); });
        setMessages(function (prev) {
          return prev.concat([{
            role: 'assistant', content: convResult.content, ts: Date.now(),
            usage: convResult.usage, elapsed: convElapsed, model: convResult.model,
            boardPatch: bPatch,
            missionKernelPatch: mPatch,
          }]);
        });
      } else {
        setMessages(function (prev) { return prev.concat([{ role: 'error', content: convResult.error || (label + ' conversion failed'), ts: Date.now() }]); });
      }
    } catch (e) {
      setMessages(function (prev) { return prev.concat([{ role: 'error', content: label + ' conversion failed: ' + (e && e.message ? e.message : 'Unknown error'), ts: Date.now() }]); });
    } finally {
      setLiveStatus('');
      setSending(false);
    }
  }

  // ── Citation picker helpers ───────────────────────────────────────────────
  // Three-stage: stage 1 picks source type, stage 2 picks specific source,
  //              stage 3 drills into sections (chunk titles) within that source.

  var KIND_ICONS = { confluence: '\u{1F4D8}', pdf: '\u{1F4C4}', web: '\u{1F517}', web_crawl: '\u{1F310}', wiki: '\u{1F310}', potterdb: '\u2728', ue: '\u{1F3AE}', text: '\u{1F4DD}', files: '\u{1F4C1}', custom: '\u{1F4E6}', default: '\u{1F4E6}' };
  var KIND_LABELS = { confluence: 'Confluence pages', pdf: 'PDF documents', web: 'Web pages', web_crawl: 'Wiki / crawled sites', wiki: 'Wiki / crawled sites', potterdb: 'Potter DB (lore)', ue: 'UE shards', text: 'Text files', files: 'Local files', custom: 'Custom sources', default: 'Sources' };
  var KIND_ALIASES = { webcrawl: 'web_crawl', wiki: 'web_crawl', crawl: 'web_crawl', fandom: 'web_crawl', potter: 'potterdb', lore: 'potterdb', hp: 'potterdb' };
  function resolveKindAlias(k) { return KIND_ALIASES[k] || k; }
  // Sources with more chunks than this threshold show a drill-in button for section browsing.
  var SECTION_DRILL_THRESHOLD = 8;

  // pickerItems shapes:
  //   kind mode    → [{ _type:'kind',    kind, chunkCount, sourceCount }]
  //   source mode  → [{ _type:'source',  sourceId, sourceLabel, sourceKind, chunkCount, registry }]
  //   section mode → [{ _type:'pin-all', source }, { _type:'section', title, source }, …]
  var pickerItems = useMemo(function () {
    if (!citeMode || !ragSources || ragSources.length === 0) return [];

    if (citeMode === 'kind') {
      var kindMap = {};
      ragSources.forEach(function (s) {
        var k = (s.sourceKind || 'other').toLowerCase();
        if (!kindMap[k]) kindMap[k] = { chunkCount: 0, sourceCount: 0 };
        kindMap[k].chunkCount += (s.chunkCount || 0);
        kindMap[k].sourceCount += 1;
      });
      var q = (citeKindFilter || '').toLowerCase();
      var resolved = q ? resolveKindAlias(q) : null;
      return Object.keys(kindMap)
        .filter(function (k) {
          if (!q) return true;
          if (k.includes(q)) return true;
          if (resolved && k === resolved) return true;
          var label = (KIND_LABELS[k] || '').toLowerCase();
          return label.includes(q);
        })
        .map(function (k) { return Object.assign({ _type: 'kind', kind: k }, kindMap[k]); });
    }

    if (citeMode === 'source') {
      var q2 = (citeSearch || '').toLowerCase().trim();
      var pinnedIds = new Set(pinnedCitations.map(function (p) { return p.sourceId + (p.sectionTitle ? ':' + p.sectionTitle : ''); }));
      return ragSources
        .filter(function (s) {
          if ((s.sourceKind || '').toLowerCase() !== citeSelectedKind) return false;
          if (!q2) return true;
          return (s.sourceLabel || s.sourceId || '').toLowerCase().includes(q2);
        })
        .slice(0, 12)
        .map(function (s) { return Object.assign({ _type: 'source' }, s); });
    }

    if (citeMode === 'section' && citeSelectedSource) {
      var sections = citeSelectedSource._sections || [];
      var q3 = (citeSectionFilter || '').toLowerCase().trim();
      var filtered = q3 ? sections.filter(function (t) { return t.toLowerCase().includes(q3); }) : sections;
      // First item always allows pinning the whole source (all chunks)
      var items = [{ _type: 'pin-all', source: citeSelectedSource }];
      var maxVisible = q3 ? 50 : 30;
      filtered.slice(0, maxVisible).forEach(function (title) {
        items.push({ _type: 'section', title: title, source: citeSelectedSource });
      });
      if (filtered.length > maxVisible) {
        items.push({ _type: 'overflow', count: filtered.length - maxVisible });
      }
      return items;
    }

    return [];
  }, [citeMode, citeKindFilter, citeSelectedKind, citeSearch, citeSectionFilter, citeSelectedSource, ragSources, pinnedCitations]);

  function closeCitePicker() {
    setCiteMode(null);
    setCiteKindFilter('');
    setCiteSelectedKind(null);
    setCiteSearch('');
    setCiteSelectedSource(null);
    setCiteSectionFilter('');
    setCitePickerIdx(0);
  }

  // Stage 1 → Stage 2: confirmed a kind.
  function selectKind(kind) {
    setChatInput(function (prev) {
      return prev.replace(/\/([\w\-._]*)$/, '/' + kind + ' ');
    });
    setCiteMode('source');
    setCiteSelectedKind(kind);
    setCiteKindFilter('');
    setCiteSearch('');
    setCiteSelectedSource(null);
    setCiteSectionFilter('');
    setCitePickerIdx(0);
    if (citeInputRef.current) citeInputRef.current.focus();
  }

  // Stage 2 → Stage 3: drill into a source's sections.
  // Calls ragGetSourceSections synchronously (the registry is in-memory).
  function enterSectionMode(source) {
    var api = getApi();
    var sections = [];
    if (api && typeof api.ragGetSourceSections === 'function') {
      try {
        var r = api.ragGetSourceSections({ sourceId: source.sourceId });
        sections = (r && r.sections) || [];
      } catch (e) {}
    }
    setCiteMode('section');
    setCiteSelectedSource(Object.assign({}, source, { _sections: sections }));
    setCiteSectionFilter('');
    setCitePickerIdx(0);
    // Focus the inline section search box after a tick
    setTimeout(function () { if (citeSectionInputRef.current) citeSectionInputRef.current.focus(); }, 30);
  }

  // Stage 2: pin the entire source (all chunks).
  function selectCitation(source) {
    setChatInput(function (prev) {
      return prev.replace(/\/[\w\-._]+\s+[\w\-._\s]*$/, '').replace(/\/[\w\-._]*$/, '').replace(/\s+$/, '');
    });
    setPinnedCitations(function (prev) {
      if (prev.some(function (p) { return p.sourceId === source.sourceId && !p.sectionTitle; })) return prev;
      return prev.concat([{ sourceId: source.sourceId, sourceLabel: source.sourceLabel, sourceKind: source.sourceKind, sectionTitle: null }]);
    });
    closeCitePicker();
    if (citeInputRef.current) citeInputRef.current.focus();
  }

  // Stage 3: pin a specific section (or pin-all from section mode).
  function selectSection(item) {
    setChatInput(function (prev) {
      return prev.replace(/\/[\w\-._]+\s+[\w\-._\s]*$/, '').replace(/\/[\w\-._]*$/, '').replace(/\s+$/, '');
    });
    var src = item.source;
    var sectionTitle = item._type === 'section' ? item.title : null;
    setPinnedCitations(function (prev) {
      var key = src.sourceId + (sectionTitle ? ':' + sectionTitle : '');
      if (prev.some(function (p) { return (p.sourceId + (p.sectionTitle ? ':' + p.sectionTitle : '')) === key; })) return prev;
      return prev.concat([{ sourceId: src.sourceId, sourceLabel: src.sourceLabel, sourceKind: src.sourceKind, sectionTitle: sectionTitle }]);
    });
    closeCitePicker();
    if (citeInputRef.current) citeInputRef.current.focus();
  }

  function removeCitation(pin) {
    var key = pin.sourceId + (pin.sectionTitle ? ':' + pin.sectionTitle : '');
    setPinnedCitations(function (prev) {
      return prev.filter(function (p) { return (p.sourceId + (p.sectionTitle ? ':' + p.sectionTitle : '')) !== key; });
    });
  }

  // ── Agentic send handler ──────────────────────────────────────────────
  async function handleAgenticSend(userMsg) {
    var api = getApi();
    if (!userMsg || !userMsg.trim()) return;
    if (agentRunning) return;

    if (tokenBudget > 0) {
      var _sessionUsed = costCalls.reduce(function (s, c) {
        var u = c.usage;
        if (!u) return s;
        return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0)));
      }, 0);
      if (_sessionUsed >= tokenBudget) {
        setMessages(function (prev) { return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: 'Token budget exhausted (' + _sessionUsed.toLocaleString() + '/' + tokenBudget.toLocaleString() + ' tokens used this session). Increase the budget or start a new chat.' }]); });
        return;
      }
      var _remaining = tokenBudget - _sessionUsed;
      if (api?.aiEstimateTokens) {
        var allMsgs = messages.concat([{ role: 'user', content: userMsg }]);
        var _maxIter = (config || {}).agenticMaxIterations || 15;
        var _iterEstimate = Math.min(_maxIter, 5);
        var estimate = api.aiEstimateTokens(allMsgs, 2000 * _iterEstimate);
        console.log('[Budget] Pre-send estimate:', estimate.total, 'remaining:', _remaining, 'session used:', _sessionUsed, '(~' + _iterEstimate + ' iter assumed)');
        if (estimate.total > _remaining) {
          var proceed = await new Promise(function (resolve) {
            setShowBudgetWarning({ estimate: estimate, budget: _remaining, sessionUsed: _sessionUsed, resolve: resolve });
          });
          setShowBudgetWarning(null);
          if (!proceed) return;
        }
      }
    }

    var _imgs = pendingImages.slice();
    setPendingImages([]);
    setChatInput('');
    setSending(true);
    setAgentRunning(true);
    setAgentToolTrace([]);
    setAgentIterCount(0);
    setLiveStatus('Agent initializing...');
    var started = Date.now();
    var userMsgObj = { role: 'user', content: userMsg, ts: started };
    if (_imgs.length > 0) userMsgObj.images = _imgs.map(function (i) { return { dataUrl: i.dataUrl, name: i.name }; });
    setMessages(function (prev) { return prev.concat([userMsgObj]); });

    var cfg = config || {};
    var projectCtx = '';
    try { projectCtx = await buildProjectContext({ currentView: 'ai-chat' }); } catch (e) { console.warn('[Agent:Loop] Context build failed:', e); }

    var priorForLlm = messagesForConversationContext(messages);
    var systemPrompt = '';

    // Inject workspace rules first
    if (workspaceRules) {
      systemPrompt += '=== WORKSPACE RULES ===\nThe following rules were defined by the user for this workspace. Follow them strictly.\n' + workspaceRules + '\n=== END WORKSPACE RULES ===\n\n';
    }

    // Inject custom agent prompt if selected
    var _customAgent = customAgents.find(function (a) { return a.id === selectedAgent; });
    if (_customAgent) {
      systemPrompt += '=== AGENT PERSONA ===\n' + _customAgent.systemPrompt + '\n';
      if (_customAgent.rules) systemPrompt += '\nAgent-specific rules:\n' + _customAgent.rules + '\n';
      systemPrompt += '=== END AGENT PERSONA ===\n\n';
    }

    if (hasRAG && useRAG) {
      systemPrompt += 'You have access to a RAG knowledge base. When the user asks about project-specific data, use your file tools to search for relevant information.';
    }

    if (contextFiles.length > 0) {
      var ctxBlock = '\n\n=== USER-PINNED FILE CONTEXT ===\nThe user has loaded the following files into context. Reference their contents when relevant.\n';
      contextFiles.forEach(function (cf, idx) {
        ctxBlock += '\n[FILE ' + (idx + 1) + '] ' + cf.path + ' (' + cf.charCount + ' chars' + (cf.truncated ? ', truncated' : '') + ')\n```\n' + cf.content + '\n```\n';
      });
      ctxBlock += '=== END FILE CONTEXT ===\n';
      systemPrompt += ctxBlock;
    }

    var initialMessages = [];
    if (systemPrompt) initialMessages.push({ role: 'system', content: systemPrompt });
    priorForLlm.forEach(function (m) { initialMessages.push(m); });
    // Build the user message (multimodal if images attached)
    var _userContent = userMsg;
    if (_imgs.length > 0) {
      _userContent = [{ type: 'text', text: userMsg }];
      _imgs.forEach(function (img) {
        _userContent.push({ type: 'image_url', image_url: { url: img.dataUrl, detail: 'auto' } });
      });
    }
    initialMessages.push({ role: 'user', content: _userContent });

    var confirmResolver = null;

    setLiveThoughts([]);
    agentGeneratedImagesRef.current = [];

    function onEvent(type, data) {
      var prefix = data && data.taskId ? ('[' + data.taskId + '] ') : '';
      switch (type) {
        case 'started':
          if (data.abort) agentAbortRef.current = data.abort;
          if (data.injectUserMessage) agentInjectRef.current = data.injectUserMessage;
          break;
        case 'user-injected':
          break;
        case 'thinking':
          setLiveStatus(prefix + 'Agent thinking... (iteration ' + (data.iteration || 1) + ')');
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: prefix + 'Iteration ' + (data.iteration || 1) + ' — reasoning...', ts: Date.now() }]); });
          break;
        case 'iteration':
          setAgentIterCount(data.iteration);
          break;
        case 'tool-start':
          setLiveStatus(prefix + 'Running ' + data.tool + '...');
          setAgentToolTrace(function (prev) {
            return prev.concat([{ tool: data.tool, args: data.args, status: 'running', iteration: data.iteration, ts: Date.now(), taskId: data.taskId, agentId: data.agentId }]);
          });
          if (data.tool === 'think') {
            setLiveThoughts(function (prev) { return prev.concat([{ type: 'think', text: data.args?.thought || '(thinking...)', ts: Date.now() }]); });
          } else if (data.tool === 'refinePlan') {
            setLiveThoughts(function (prev) { return prev.concat([{ type: 'refine', text: (data.args?.issue ? 'Issue: ' + data.args.issue + '\n' : '') + 'New plan: ' + (data.args?.revisedPlan || ''), ts: Date.now() }]); });
          }
          break;
        case 'tool-result':
          setAgentToolTrace(function (prev) {
            var updated = prev.slice();
            for (var i = updated.length - 1; i >= 0; i--) {
              if (updated[i].tool === data.tool && updated[i].status === 'running') {
                updated[i] = Object.assign({}, updated[i], { status: data.result?.ok ? 'ok' : 'error', result: data.result, rejected: data.rejected });
                break;
              }
            }
            return updated;
          });
          if (data.result?.ok && data.args) {
            var touchedPath = data.args.path || data.args.directory || '';
            if (touchedPath) setAgentTouchedFiles(function (prev) { var n = new Set(prev); n.add(touchedPath); return n; });
          }
          if (data.result?.ok && data.result._isImage && data.result.imageUrl) {
            agentGeneratedImagesRef.current.push({ url: data.result.imageUrl, prompt: data.args?.prompt || '' });
            setLiveThoughts(function (prev) { return prev.concat([{ type: 'image', url: data.result.imageUrl, prompt: data.args?.prompt || '', ts: Date.now() }]); });
          }
          break;
        case 'budget-warning':
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: 'Token budget warning: ' + (data.used || 0) + '/' + (data.budget || 0) + ' tokens used', ts: Date.now() }]); });
          setLiveStatus('Budget warning: ' + Math.round(((data.used || 0) / (data.budget || 1)) * 100) + '% used');
          break;
        case 'budget-exhausted':
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: 'Token budget exhausted: ' + (data.used || 0) + '/' + (data.budget || 0), ts: Date.now() }]); });
          break;
        case 'continuous-start':
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: 'Continuous mode started. Budget: ' + ((data.tokenBudget || 0) / 1000) + 'k tokens', ts: Date.now() }]); });
          break;
        case 'continuous-phase':
          setLiveStatus('Phase: ' + (data.phase || '?').toUpperCase() + ' | ' + Math.round(((data.tokensUsed || 0) / (data.tokenBudget || 1)) * 100) + '% budget used');
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: 'Phase: ' + (data.phase || '?').toUpperCase() + ' (' + (data.tier || '') + ') — ' + (data.completedSteps || 0) + '/' + (data.totalSteps || '?') + ' steps done', ts: Date.now() }]); });
          break;
        case 'continuous-plan':
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'refine', text: 'Plan created: ' + ((data.steps || []).length) + ' steps\n' + (data.steps || []).map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n'), ts: Date.now() }]); });
          break;
        case 'continuous-verify':
          var _passCount = (data.results || []).filter(function (r) { return r.passed; }).length;
          setLiveThoughts(function (prev) { return prev.concat([{ type: 'thinking', text: 'Verification: ' + _passCount + '/' + (data.results || []).length + ' checks passed' + (data.allPassed ? ' \u2705' : ' \u274C'), ts: Date.now() }]); });
          break;
        case 'continuous-done':
          setLiveStatus('Continuous mode complete — ' + (data.confidence || 'unknown') + ' confidence');
          break;
        case 'multi-agent-start':
          setMultiAgentPhase('running');
          setMultiAgentTasks((data.tasks || []).map(function (t) { return { id: t.id, title: t.title, status: 'pending' }; }));
          setLiveStatus('Multi-agent: dispatching ' + (data.taskCount || 0) + ' workers...');
          break;
        case 'worker-start':
          setMultiAgentTasks(function (prev) {
            return prev.map(function (t) { return t.id === data.taskId ? Object.assign({}, t, { status: 'running', agentId: data.agentId }) : t; });
          });
          setLiveStatus('[' + (data.taskId || '') + '] ' + (data.title || '') + ' — starting...');
          break;
        case 'worker-done':
          setMultiAgentTasks(function (prev) {
            return prev.map(function (t) { return t.id === data.taskId ? Object.assign({}, t, { status: data.ok ? 'done' : 'failed' }) : t; });
          });
          break;
        case 'multi-agent-done':
          setMultiAgentPhase('synthesizing');
          setLiveStatus('Synthesizing results...');
          break;
        case 'confirmation-needed':
          break;
        case 'response-chunk':
          if (data.final) {
            setLiveStatus('');
          } else if (data.content) {
            setLiveThoughts(function (prev) { return prev.concat([{ type: 'reasoning', text: data.content.slice(0, 600) + (data.content.length > 600 ? '...' : ''), ts: Date.now() }]); });
          }
          break;
        case 'error':
          setLiveStatus('');
          break;
        default:
          break;
      }
    }

    async function onConfirm(toolCall) {
      return new Promise(function (resolve) {
        confirmResolver = resolve;
        setPendingConfirmation({
          name: toolCall.name,
          args: toolCall.arguments,
          resolve: function (approved) {
            setPendingConfirmation(null);
            confirmResolver = null;
            resolve(approved);
          },
        });
      });
    }

    async function callLLM(params) {
      var api2 = getApi();
      if (!api2?.aiChat) throw new Error('AI service not available');
      var chatParams = { messages: params.messages };
      if (params.max_tokens) chatParams.max_tokens = params.max_tokens;
      if (params.tools) chatParams.tools = params.tools;
      var res = await api2.aiChat(chatParams);
      return res;
    }

    try {
      if (continuousMode) {
        setLiveStatus('Continuous mode: starting autonomous agent...');
        var _contSessionUsed = costCalls.reduce(function (s, c) { var u = c.usage; if (!u) return s; return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0))); }, 0);
        var contBudget = tokenBudget > 0 ? Math.max(1000, tokenBudget - _contSessionUsed) : 100000;
        var contResult = await runContinuousAgent({
          task: userMsg,
          tokenBudget: contBudget,
          callLLM: callLLM,
          onEvent: onEvent,
          onConfirm: onConfirm,
          workspaceRoot: projectRoot || '',
          confirmWrites: autoApproveWrites ? false : cfg.agenticConfirmWrites !== false,
          confirmCommands: autoApproveCommands ? false : cfg.agenticConfirmCommands !== false,
          allowedTools: _customAgent && _customAgent.allowedTools !== 'all' ? _customAgent.allowedTools : null,
          projectContext: projectCtx,
        });

        var _contImgs = agentGeneratedImagesRef.current.slice();
        var confidenceBadge = contResult.confidence === 'high' ? '\u2705 High' : contResult.confidence === 'medium' ? '\u26A0 Medium' : '\u274C Low';
        setMessages(function (prev) { return prev.concat([{
          role: 'assistant',
          content: (contResult.summary || '(Continuous agent finished)') + '\n\n**Confidence:** ' + confidenceBadge,
          ts: Date.now(),
          agentMode: 'continuous',
          continuousResult: contResult,
          generatedImages: _contImgs.length > 0 ? _contImgs : undefined,
        }]); });

      } else if (useMultiAgent) {
        setMultiAgentPhase('planning');
        setLiveStatus('Planning sub-tasks...');
        var tasks = await planTasks(userMsg, callLLM, projectCtx);

        if (tasks.length <= 1) {
          setMultiAgentPhase('');
          setMultiAgentTasks([]);
          setLiveStatus('Single task — running directly...');
        }

        var multiResult = await runMultiAgent({
          tasks: tasks,
          callLLM: callLLM,
          onEvent: onEvent,
          onConfirm: onConfirm,
          workspaceRoot: projectRoot || '',
          projectContext: projectCtx,
          allowedTools: _customAgent && _customAgent.allowedTools !== 'all' ? _customAgent.allowedTools : null,
          confirmWrites: autoApproveWrites ? false : cfg.agenticConfirmWrites !== false,
          confirmCommands: autoApproveCommands ? false : cfg.agenticConfirmCommands !== false,
          toolMode: cfg.agenticToolMode || 'auto',
          systemPromptPrefix: systemPrompt,
          agentMode: agentModeType,
          maxTokenBudget: tokenBudget > 0 ? Math.max(0, tokenBudget - costCalls.reduce(function (s, c) { var u = c.usage; if (!u) return s; return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0))); }, 0)) : 0,
        });

        var allTraces = [];
        var allTokens = 0;
        var allIter = 0;
        (multiResult.results || []).forEach(function (r) {
          allTraces = allTraces.concat(r.toolTrace || []);
          allTokens += r.totalTokens || 0;
          allIter += r.iterations || 0;
        });

        var finalContent = '';
        if (multiResult.results && multiResult.results.length > 1) {
          setMultiAgentPhase('synthesizing');
          setLiveStatus('Synthesizing results...');
          finalContent = await synthesizeResults(multiResult.results, callLLM, userMsg);
        } else if (multiResult.results && multiResult.results.length === 1) {
          finalContent = multiResult.results[0].content || multiResult.results[0].error || '';
        }

        setMessages(function (prev) { return prev.concat([{
          role: 'assistant',
          content: finalContent || '(Multi-agent completed with no text response)',
          ts: Date.now(),
          agentToolTrace: allTraces,
          agentIterations: allIter,
          agentTotalTokens: allTokens,
          elapsed: Date.now() - started,
          multiAgent: true,
          agentMode: agentModeType,
          subAgentResults: (multiResult.results || []).map(function (r) { return { taskId: r.taskId, title: r.title, ok: r.ok, elapsed: r.elapsed }; }),
        }]); });
      } else {
        var loopResult = await runAgentLoop({
          messages: initialMessages,
          projectContext: projectCtx,
          toolMode: cfg.agenticToolMode || 'auto',
          maxIterations: cfg.agenticMaxIterations || 15,
          dryRun: !!cfg.agenticDryRun,
          confirmWrites: autoApproveWrites ? false : cfg.agenticConfirmWrites !== false,
          confirmCommands: autoApproveCommands ? false : cfg.agenticConfirmCommands !== false,
          onEvent: onEvent,
          onConfirm: onConfirm,
          callLLM: callLLM,
          allowedTools: _customAgent && _customAgent.allowedTools !== 'all' ? _customAgent.allowedTools : null,
          workspaceRoot: projectRoot || '',
          agentMode: agentModeType,
          maxTokenBudget: tokenBudget > 0 ? Math.max(0, tokenBudget - costCalls.reduce(function (s, c) { var u = c.usage; if (!u) return s; return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0))); }, 0)) : 0,
        });

        if (loopResult.ok) {
          var _genImgs = agentGeneratedImagesRef.current.slice();
          setMessages(function (prev) { return prev.concat([{
            role: 'assistant',
            content: loopResult.content || '(Agent completed with no text response)',
            ts: Date.now(),
            agentToolTrace: loopResult.toolTrace || [],
            agentIterations: loopResult.iterations || 0,
            agentTotalTokens: loopResult.totalTokens || 0,
            elapsed: Date.now() - started,
            agentMode: agentModeType,
            generatedImages: _genImgs.length > 0 ? _genImgs : undefined,
          }]); });
        } else {
          setMessages(function (prev) { return prev.concat([{
            role: 'error',
            content: 'Agent: ' + (loopResult.error || 'Unknown error'),
            ts: Date.now(),
            agentToolTrace: loopResult.toolTrace || [],
            agentIterations: loopResult.iterations || 0,
            agentMode: agentModeType,
          }]); });
        }
      }
    } catch (e) {
      setMessages(function (prev) { return prev.concat([{ role: 'error', content: 'Agent error: ' + (e.message || e), ts: Date.now() }]); });
    } finally {
      setLiveStatus('');
      setSending(false);
      setAgentRunning(false);
      setMultiAgentPhase('');
      setMultiAgentTasks([]);
      agentAbortRef.current = null;
      agentInjectRef.current = null;
    }
  }

  async function handleSend(opts) {
    // Route to agentic handler when agentic mode is active
    if (agenticMode && !(opts && opts._forceNonAgentic)) {
      var _userMsg = (opts && opts.userMsg) || chatInput.trim();
      if (_userMsg) return handleAgenticSend(_userMsg);
      return;
    }
    var api = getApi();
    var _userMsgOverride = opts && opts.userMsg;
    var _addUserBubble = opts && opts.addUserBubble === false ? false : true;
    if (!_userMsgOverride && !chatInput.trim() && pinnedCitations.length === 0 && pendingImages.length === 0) return;
    if (sending) return;

    if (tokenBudget > 0) {
      var _sUsed = costCalls.reduce(function (s, c) { var u = c.usage; if (!u) return s; return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0))); }, 0);
      if (_sUsed >= tokenBudget) {
        setMessages(function (prev) { return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: 'Token budget exhausted (' + _sUsed.toLocaleString() + '/' + tokenBudget.toLocaleString() + ' tokens used this session). Increase the budget or start a new chat.' }]); });
        return;
      }
      if (api?.aiEstimateTokens) {
        var _budgetMsgs = messages.concat([{ role: 'user', content: _userMsgOverride || chatInput.trim() || '' }]);
        var _budgetEst = api.aiEstimateTokens(_budgetMsgs, 4000);
        var _budgetRemaining = tokenBudget - _sUsed;
        if (_budgetEst.total > _budgetRemaining) {
          var _budgetProceed = await new Promise(function (resolve) {
            setShowBudgetWarning({ estimate: _budgetEst, budget: _budgetRemaining, sessionUsed: _sUsed, resolve: resolve });
          });
          setShowBudgetWarning(null);
          if (!_budgetProceed) return;
        }
      }
    }

    var _sendImgs = pendingImages.slice();
    if (!_userMsgOverride) setPendingImages([]);
    // If the user pinned sources but left the text field empty, synthesise a
    // default display message and search query from the pinned source labels.
    var userMsg = _userMsgOverride || chatInput.trim() || (pinnedCitations.length > 0
      ? 'Tell me about: ' + pinnedCitations.map(function (p) {
          return p.sectionTitle ? (p.sourceLabel || p.sourceId) + ' / ' + p.sectionTitle : (p.sourceLabel || p.sourceId);
        }).join(', ')
      : '');
    var priorForLlm = messagesForConversationContext(messages);
    var priorLen = priorForLlm.length;
    var ragQuery = buildRagQueryFromConversation(priorForLlm, userMsg);
    if (!_userMsgOverride) setChatInput('');
    setSending(true);
    setLiveStatus('Preparing request...');
    var started = Date.now();
    var phase = 'prepare';
    var _userBubble = { role: 'user', content: userMsg, ts: started };
    if (_sendImgs.length > 0) _userBubble.images = _sendImgs.map(function (i) { return { dataUrl: i.dataUrl, name: i.name }; });
    if (_addUserBubble) setMessages(prev => prev.concat([_userBubble]));

    // ── /board and /mission redirects (commands replaced by Format buttons) ──
    var boardCmdMatch = userMsg.match(/^\/board\s+([\s\S]+)/i);
    if (boardCmdMatch) {
      setMessages(function (prev) { return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: '/board command removed — ask your question normally, then use the \u201CFormat as Board\u201D button below the response.' }]); });
      setLiveStatus('');
      setSending(false);
      return;
    }
    var missionCmdMatch = userMsg.match(/^\/mission\s+([\s\S]+)/i);
    if (missionCmdMatch) {
      setMessages(function (prev) { return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: '/mission command removed — ask your question normally, then use the \u201CFormat as Mission\u201D button below the response.' }]); });
      setLiveStatus('');
      setSending(false);
      return;
    }
    // ── End /board and /mission redirects ───────────────────────────────────

    try {
      var cfg = config || {};

      // ── Response memory fast-path ──────────────────────────────────────────────
      if (hasRAG && useRAG && !skipMemoryRef.current && priorLen === 0
          && !isConversationalFollowUpQuery(userMsg)
          && typeof api?.aiResponseMemoryRead === 'function') {
        try {
          var memStore = await loadMemoryStore(api);
          var entry = findBestMemoryEntry(memStore, userMsg, resolvedAgent);
          if (entry && entry.response) {
            var val = await validateMemoryStaleness(api, entry, userMsg, selectedAgent);
            if (val.fresh) {
              await bumpHitCount(api, entry.id);
              var chips = (val.results || []).slice(0, 8).map(function (r, i) {
                return {
                  index: i + 1,
                  id: r.id,
                  title: r.title || 'Source',
                  sourceId: r.sourceId,
                  sourceLabel: r.sourceLabel,
                  sourceKind: r.sourceKind,
                  taxonomy: r.taxonomy || null,
                  text: r.text,
                  url: r.url,
                  relevance: r.relevance,
                };
              });
              setMessages(prev => prev.concat([{
                role: 'assistant', content: entry.response, ts: Date.now(),
                sources: chips.length > 0 ? chips : undefined,
                usage: { total_tokens: 0 }, elapsed: 0,
                model: 'memory-cache',
                fromMemory: true,
                memoryEntryId: entry.id,
                memoryMeta: {
                  savedAt: entry.savedAt || Date.now(),
                  hitCount: (entry.hitCount || 0) + 1,
                  validationReason: val.reason || '',
                },
              }]));
              setSending(false);
              setLiveStatus('');
              return;
            }
          }
        } catch (memErr) {
          console.warn('[AI:memory] Cache lookup failed, falling through to live query', memErr);
        }
      }
      skipMemoryRef.current = false;
      // ── End response memory ────────────────────────────────────────────────────

      var systemPrompt = '';
      var ragResults = [];
      var agentPrompt = '';
      var agentName = '';
      var ragDebug = null;
      var ragPipelineInfo = null;
      var ragRecursiveSteps = [];

      // ── Pinned citation pre-fetch ─────────────────────────────────────────────
      // Fetch chunks for each source the user pinned with / before any RAG search.
      // These are injected as highest-priority context regardless of BM25 relevance.
      var pinnedRagResults = [];
      var activePins = pinnedCitations.slice(); // snapshot in case state changes mid-send
      if (activePins.length > 0 && hasRAG && typeof api?.ragFetchPinnedChunks === 'function') {
        setLiveStatus('Fetching pinned source' + (activePins.length > 1 ? 's' : '') + '...');
        for (var _pi = 0; _pi < activePins.length; _pi++) {
          try {
            var _pinResult = api.ragFetchPinnedChunks({
              sourceId: activePins[_pi].sourceId,
              topN: activePins[_pi].sectionTitle ? 50 : 20, // more chunks for whole-source pins
              sectionTitle: activePins[_pi].sectionTitle || undefined,
            });
            if (_pinResult && _pinResult.ok && Array.isArray(_pinResult.chunks)) {
              _pinResult.chunks.forEach(function (ch) {
                pinnedRagResults.push({
                  id: ch.id, title: ch.title, text: ch.text,
                  sourceId: ch.sourceId, sourceLabel: ch.sourceLabel, sourceKind: ch.sourceKind,
                  relevance: 1.0, similarity: 1.0,
                });
              });
            }
          } catch (_pe) {
            console.warn('[AiChat] Pinned source fetch failed for', activePins[_pi].sourceId, _pe);
          }
        }
        if (pinnedRagResults.length > 0) {
          setMessages(function (prev) {
            return prev.concat([{
              role: 'system', type: 'meta', ts: Date.now(),
              content: '\u{1F4CC} Pinned: ' + activePins.map(function (p) { return p.sourceLabel || p.sourceId; }).join(', ') + ' \u2014 ' + pinnedRagResults.length + ' chunks injected',
            }]);
          });
        }
      }
      // ── End pinned citation pre-fetch ─────────────────────────────────────────

      // Subscribe to step-by-step recursive search events so liveStatus updates
      // at each hop while the search is in progress.
      var _recursiveStepUnsub = null;
      if ((ragConfig?.recursiveRetrieval || cfg.recursiveRetrieval) && hasRAG && useRAG && api && typeof api.interopSubscribe === 'function') {
        _recursiveStepUnsub = api.interopSubscribe('rag/search-step', function (evt) {
          var step = evt && evt.payload;
          if (!step) return;
          ragRecursiveSteps.push(step);
          var label = '';
          if (step.type === 'initial-results')    label = 'Pass 0 \u2014 Initial: ' + step.resultCount + ' results';
          else if (step.type === 'gaps-found')    label = 'Pass ' + step.pass + ' \u2014 Gaps: ' + (step.gaps || []).join(', ');
          else if (step.type === 'new-results')   label = 'Pass ' + step.pass + ' \u2014 +' + step.newCount + ' new results found';
          else if (step.type === 'merged')        label = 'Pass ' + step.pass + ' \u2014 Merged: ' + step.totalSources + ' total';
          else if (step.type === 'coverage-complete') label = 'Pass ' + step.pass + ' \u2014 Coverage complete \u2713';
          else if (step.type === 'no-new-results')    label = 'Pass ' + step.pass + ' \u2014 No new results, stopping';
          else if (step.type === 'max-passes-reached') label = 'Pass ' + step.pass + ' \u2014 Max passes reached';
          if (label) setLiveStatus('[Recursive] ' + label);
        });
      }

      // ── Deep Dive pre-flight ─────────────────────────────────────────────────
      var deepDiveMode = cfg.deepDiveMode || false;
      var deepDiveContext = null; // will hold { numberedContext, sources, agentName, agentPrompt, rounds, totalFound }
      if (deepDiveMode && hasRAG && useRAG && typeof api?.ragEstimateDeepDive === 'function') {
        setLiveStatus('Running preliminary search...');
        var estimate = api.ragEstimateDeepDive({ query: ragQuery, agentId: selectedAgent || undefined });
        // Always show the confirmation dialog when Deep Dive is explicitly enabled —
        // don't rely on isHeavy (which uses BM25 and may report 0 even for real queries).
        if (estimate) {
          setDdUserContext('');
          // Show card immediately with preliminary sources; clarifying questions load async
          var resolveDeepDive;
          var deepDivePromise = new Promise(function (resolve) { resolveDeepDive = resolve; });
          setPendingDeepDive({ estimate: estimate, clarifyingQuestions: null, resolveFn: resolveDeepDive });

          // Fire clarifying questions in background — updates card when ready
          if (typeof api?.ragGenerateClarifyingQuestions === 'function') {
            api.ragGenerateClarifyingQuestions({
              query: ragQuery,
              sampleSources: estimate.sampleSources || [],
            }).then(function (r) {
              if (r && r.questions && r.questions.length > 0) {
                setPendingDeepDive(function (prev) {
                  return prev ? Object.assign({}, prev, { clarifyingQuestions: r.questions }) : prev;
                });
              }
            }).catch(function () {});
          }

          // Wait for user decision — resolveFn receives { accepted, userContext }
          var decision = await deepDivePromise;
          setPendingDeepDive(null);
          setDdUserContext('');

          if (decision && decision.accepted) {
            // Append any user-provided context to the search query
            var refinedQuery = decision.userContext
              ? ragQuery + '\n\nAdditional context: ' + decision.userContext
              : ragQuery;

            phase = 'rag';
            setLiveStatus('Deep Dive — starting...');
            var _progressUnsub = null;
            if (typeof api.onRagProgress === 'function') {
              _progressUnsub = api.onRagProgress;
              api.onRagProgress = function (prog) {
                if (prog.done) {
                  setLiveStatus('Deep Dive — complete: ' + prog.totalFound + ' chunks collected.');
                } else {
                  setLiveStatus('Deep Dive — Round ' + prog.round + ': ' + prog.totalFound + ' chunks so far...');
                }
              };
            }
            try {
              var ddResult = await api.ragDeepDiveSearch({
                query: refinedQuery,
                agentId: selectedAgent || undefined,
                neighborExpansion: 2,
              });
              if (ddResult && ddResult.ok && ddResult.results && ddResult.results.length > 0) {
                deepDiveContext = {
                  numberedContext: ddResult.numberedContext,
                  sources: ddResult.results,
                  agentName: ddResult.agentName || '',
                  agentPrompt: ddResult.agentPrompt || '',
                  rounds: ddResult.rounds || '?',
                  totalFound: ddResult.totalFound || ddResult.results.length,
                };
              }
            } finally {
              if (_progressUnsub !== null) api.onRagProgress = _progressUnsub;
            }
          }
        }
      }
      // ── End deep dive pre-flight ─────────────────────────────────────────────

      // Token budget per mode: undefined = model default (standard), 4096 = extended, 8192 = deep dive.
      var llmMaxTokens;

      if (hasRAG && useRAG) {
        phase = 'rag';
        setLiveStatus('Searching RAG sources...');
        var ragStarted = Date.now();

        // If deep dive already ran, skip standard retrieval
        if (deepDiveContext) {
          ragResults = deepDiveContext.sources;
          agentPrompt = deepDiveContext.agentPrompt;
          agentName = deepDiveContext.agentName;
          llmMaxTokens = 8192;
          systemPrompt = buildExtendedPrompt(deepDiveContext.numberedContext, ragResults.length, true, agentPrompt, activePins.length > 0, true);
          setMessages(prev => prev.concat([{
            role: 'system', type: 'meta', ts: Date.now(),
            content: 'Deep Dive: ' + deepDiveContext.totalFound + ' sources across ' + deepDiveContext.rounds + ' rounds',
          }]));
        }

        if (!deepDiveContext && cfg.extendedMode && api?.aiExtendedSearch) {
          try {
            setLiveStatus('Running extended search...');
            var ext = await api.aiExtendedSearch({ query: ragQuery, topK: ragConfig?.topK || cfg.topK || 5, minRelevance: ragConfig?.minRelevance || cfg.minRelevance || 0.10 });
            if (ext?.sources?.length > 0) {
              ragResults = ext.sources;
              llmMaxTokens = 4096;
              systemPrompt = buildExtendedPrompt(ext.numberedContext, ext.sources.length, !!cfg.extendedMode, agentPrompt, activePins.length > 0, false);
              // Populate pipeline info for extended search so the Pipeline log still appears
              ragDebug = ext.debug || { categories: [], keywordGroups: [], ringReached: null, totalCandidates: null };
              ragPipelineInfo = {
                engine: 'extended',
                agentName: ext.agentName || null,
                queryExpansionUsed: false,
                rerankingUsed: false,
                recursiveUsed: false,
                extendedRounds: ext.rounds || null,
              };
              setMessages(prev => prev.concat([{
                role: 'system', type: 'meta', ts: Date.now(),
                content: 'Extended search: ' + ext.sources.length + ' sources across ' + (ext.rounds || '?') + ' rounds',
              }]));
            }
          } catch (extErr) {
            console.warn('[AiChat] Extended search failed, falling back to standard RAG:', extErr);
          }
        }

        if (ragResults.length === 0) {
          setLiveStatus('Running standard RAG search...');
          // Neighbor expansion: pulls adjacent chunks from the same page for context.
          // This is the standard search path (deep dive is handled separately above).
          // Extended mode: ±1 chunk, standard: off.
          var _isExtended = !!(ragConfig?.extendedMode || cfg.extendedMode);
          var _neighborExpansion = _isExtended ? 1 : 0;
          var _searchOpts = {
            query: ragQuery,
            topK: ragConfig?.topK || cfg.topK || 10,
            minRelevance: ragConfig?.minRelevance || cfg.minRelevance || undefined,
            maxRing: _isExtended ? 3 : 2,
            agentId: selectedAgent || undefined,
            engine: ragConfig?.searchEngine || undefined,
            queryExpansion: ragConfig?.queryExpansion != null ? !!ragConfig.queryExpansion : undefined,
            reranking: ragConfig?.reranking != null ? !!ragConfig.reranking : undefined,
            recursiveRetrieval: !!(ragConfig?.recursiveRetrieval || cfg.recursiveRetrieval),
            neighborExpansion: _neighborExpansion,
          };
          var ragResult = await api.ragSearch(_searchOpts);

          // When BM25 returns 0 candidates, automatically retry with classic ring search
          if (ragResult?.ok && !(ragResult.results?.length > 0) && (ragConfig?.searchEngine !== 'classic')) {
            setLiveStatus('BM25: 0 results \u2014 retrying with classic search\u2026');
            try {
              var classicResult = await api.ragSearch(Object.assign({}, _searchOpts, { engine: 'classic' }));
              if (classicResult?.ok && classicResult.results?.length > 0) {
                ragResult = classicResult; // use classic result going forward
              }
            } catch (fallbackErr) {
              console.warn('[AiChat] Classic fallback failed:', fallbackErr);
            }
          }

          // Last-resort broadened pass: if BOTH BM25 and classic returned 0 results,
          // retry BM25 with a near-floor relevance threshold (0.02) so that any chunk
          // that contains even a weak signal for the query is returned.
          // Capped at topK:5 to avoid flooding the context with low-quality results.
          // This catches short/identifier-style queries (e.g. "mff_01") where the top
          // BM25 score is real but just below the agent's minRelevance cutoff.
          if (ragResult?.ok && !(ragResult.results?.length > 0)) {
            setLiveStatus('0 results \u2014 trying broadened search\u2026');
            try {
              var broadResult = await api.ragSearch(Object.assign({}, _searchOpts, {
                engine: 'bm25',
                minRelevance: 0.02,
                topK: 5,
                queryExpansion: false,
                reranking: false,
                recursiveRetrieval: false,
              }));
              if (broadResult?.ok && broadResult.results?.length > 0) {
                ragResult = broadResult;
                console.info('[AiChat] Broadened search found ' + broadResult.results.length + ' result(s) with lowered threshold.');
              }
            } catch (broadErr) {
              console.warn('[AiChat] Broadened search failed:', broadErr);
            }
          }

          if (ragResult?.ok) {
            // Always capture debug and pipeline info — even 0-result searches must show the log
            ragDebug = ragResult.debug || { categories: [], keywordGroups: [], ringReached: null, totalCandidates: 0 };
            ragPipelineInfo = {
              engine: ragResult.engine || null,
              agentName: ragResult.agentName || null,
              autoRouted: !!ragResult.autoRouted,
              queryExpansionUsed: !!ragResult.queryExpansionUsed,
              rerankingUsed: !!ragResult.rerankingUsed,
              recursiveUsed: !!ragResult.recursiveUsed,
              neighborsAdded: ragResult.neighborsAdded || 0,
              neighborExpansion: ragResult.neighborExpansion || 0,
            };
            agentName = ragResult.agentName || '';
            agentPrompt = ragResult.agentPrompt || '';
            // Prefer steps captured via interop (real-time); fall back to API result
            if (ragRecursiveSteps.length === 0 && ragResult.recursiveSteps) {
              ragRecursiveSteps = ragResult.recursiveSteps;
            }
            if (ragResult.results?.length > 0) {
              ragResults = ragResult.results;
              systemPrompt = buildPromptFromRAG(ragResult.numberedContext, ragResults.length, agentPrompt, !!cfg.extendedMode, activePins.length > 0);
              // Detect the case where chunks exist but their text is empty (data quality issue).
              // The numberedContext would be truthy but contain only headers with no body.
              var _hasRealCtx = ragResult.numberedContext && /\[SOURCE \d+\][^\n]*\n[^\n\[]+/.test(ragResult.numberedContext);
              if (!_hasRealCtx) {
                console.warn('[AiChat] RAG returned ' + ragResults.length + ' sources but numberedContext appears to have no body text. Chunks may be empty.');
              }
            }
          }
        }
        setLiveStatus('RAG complete in ' + formatSeconds(Date.now() - ragStarted) + 's (' + ragResults.length + ' sources).');
        if (_recursiveStepUnsub) { try { _recursiveStepUnsub(); _recursiveStepUnsub = null; } catch (e) {} }

        // Ensure pipeline info always exists when RAG ran (catches extended/deep-dive paths too)
        if (!ragPipelineInfo) {
          ragPipelineInfo = { engine: 'rag', agentName: agentName || null, queryExpansionUsed: false, rerankingUsed: false, recursiveUsed: !!(ragConfig?.recursiveRetrieval || cfg.recursiveRetrieval) };
          if (!ragDebug) ragDebug = { categories: [], keywordGroups: [], ringReached: null, totalCandidates: ragResults.length };
        }

        // Warn the user when RAG ran but found nothing (both BM25 and classic fallback tried)
        if (ragResults.length === 0) {
          setMessages(function (prev) {
            return prev.concat([{ role: 'system', type: 'meta', ts: Date.now(), content: '\u26A0 0 sources found (BM25 + classic tried) \u2014 answering from model knowledge only' }]);
          });
        }
      }

      if (!systemPrompt) {
        // Always use the domain-aware prompt even with no sources — this ensures
        // the AI knows ARK/station context and refuses to invent facts.
        systemPrompt = buildPromptFromRAG('', 0, agentPrompt || '', false, activePins.length > 0);
      }

      // ── Prepend pinned citation context ──────────────────────────────────────
      // Pinned chunks go first in the context window so the LLM treats them as
      // the primary reference. They are labeled [P1], [P2], … to distinguish from
      // the normal RAG [SOURCE N] labels. The instruction forbids citing sources
      // not present in the context to prevent hallucination on top of pinned data.
      if (pinnedRagResults.length > 0) {
        var pinnedContext = pinnedRagResults.slice(0, 30).map(function (c, i) {
          return '[P' + (i + 1) + '] ' + (c.title || 'Untitled') + ' (' + (c.sourceLabel || c.sourceId) + ')\n' + c.text;
        }).join('\n\n---\n\n');
        var pinnedHeader = [
          '=== PINNED SOURCES (user-specified primary references) ===',
          'The user explicitly pinned these sources. Cite them as [P1], [P2], etc.',
          'Treat them as the highest-priority references — read them before the regular REFERENCE DATA.',
          'See the INSTRUCTIONS section below for the complete source usage rules.',
          '',
          pinnedContext,
          '',
          '=== END PINNED SOURCES ===',
          '',
        ].join('\n');
        systemPrompt = pinnedHeader + systemPrompt;
        // Merge pinned results into ragResults so they appear in the sources accordion.
        // Pinned sources go first; de-duplicate by chunk id.
        var _pinnedIds = new Set(pinnedRagResults.map(function (r) { return r.id; }));
        ragResults = pinnedRagResults.concat(ragResults.filter(function (r) { return !_pinnedIds.has(r.id); }));
      }
      // ── End pinned context injection ──────────────────────────────────────────

      if (contextFiles.length > 0) {
        var _ctxBlock = '\n\n=== USER-PINNED FILE CONTEXT ===\nThe user has loaded the following files into context. Reference their contents when relevant and cite as [FILE N].\n';
        contextFiles.forEach(function (cf, idx) {
          _ctxBlock += '\n[FILE ' + (idx + 1) + '] ' + cf.path + ' (' + cf.charCount + ' chars' + (cf.truncated ? ', truncated' : '') + ')\n```\n' + cf.content + '\n```\n';
        });
        _ctxBlock += '=== END FILE CONTEXT ===\n';
        systemPrompt += _ctxBlock;
      }

      var historySlice = priorForLlm.slice(-MAX_LLM_HISTORY_MSGS);
      if (historySlice.length > 0) {
        systemPrompt +=
          "\n\n=== MULTI-TURN ===\nPrior user/assistant messages are included below. Use them to interpret follow-ups and clarifications. For facts, still rely on this turn's reference data (when present) and cite with [N].";
      }

      if (agentName) {
        var _autoTag = (ragPipelineInfo && ragPipelineInfo.autoRouted) ? ' (auto)' : '';
        setMessages(prev => prev.concat([{
          role: 'system', type: 'meta', ts: Date.now(),
          content: 'Routed via ' + agentName + _autoTag + (ragDebug ? ' | ' + ragResults.length + ' sources' + (ragDebug.ringReached != null ? ' | Ring ' + ragDebug.ringReached : '') : ''),
        }]));
      }

      var result = null;
      phase = 'llm';
      var modelName = (cfg.provider || 'provider') + ' \u00B7 ' + (cfg.model || 'model');
      setLiveStatus('Calling AI model (' + modelName + ')...');
      var llmStarted = Date.now();
      var heartbeat = setInterval(function () {
        var secs = formatSeconds(Date.now() - llmStarted);
        setLiveStatus('Waiting on AI model... ' + secs + 's elapsed');
      }, 10000);
      if (workspaceRules) {
        systemPrompt = '=== WORKSPACE RULES ===\nThe following rules were defined by the user for this workspace. Follow them strictly.\n' + workspaceRules + '\n=== END WORKSPACE RULES ===\n\n' + systemPrompt;
      }
      var _llmUserContent = userMsg;
      if (_sendImgs.length > 0) {
        _llmUserContent = [{ type: 'text', text: userMsg }];
        _sendImgs.forEach(function (img) {
          _llmUserContent.push({ type: 'image_url', image_url: { url: img.dataUrl, detail: 'auto' } });
        });
      }
      var llmMessages = [{ role: 'system', content: systemPrompt }]
        .concat(historySlice)
        .concat([{ role: 'user', content: _llmUserContent }]);

      try {
        if (api?.aiChat) {
          var _chatParams = { messages: llmMessages };
          if (llmMaxTokens != null) _chatParams.max_tokens = llmMaxTokens;
          var chatResult = await runWithTimeout(
            function () { return api.aiChat(_chatParams); },
            LLM_CALL_TIMEOUT_MS,
            'AI request timed out after ' + formatSeconds(LLM_CALL_TIMEOUT_MS) + 's',
          );
          if (chatResult) {
            result = {
              ok: chatResult.ok,
              content: chatResult.content || chatResult.response || '',
              error: chatResult.error,
              usage: chatResult.usage || null,
              elapsed: Date.now() - started,
              model: chatResult.model || cfg.model || '',
            };
          }
        } else if (api?.aiCallLLM) {
          result = await runWithTimeout(
            function () { return api.aiCallLLM({ messages: llmMessages }); },
            LLM_CALL_TIMEOUT_MS,
            'AI request timed out after ' + formatSeconds(LLM_CALL_TIMEOUT_MS) + 's',
          );
        }
      } finally {
        clearInterval(heartbeat);
      }
      if (!result) result = { ok: false, error: 'AI service not loaded' };

      if (result.ok) {
        var elapsed = result.elapsed || (Date.now() - started);
        // Detect a board-patch block in any response — not just /board commands.
        var inlineBoardPatch = parseBoardPatch(result.content) || undefined;
        var _inferTax = (typeof api?.inferTaxonomy === 'function') ? api.inferTaxonomy : null;
        var srcList = ragResults.length > 0 ? ragResults.map(function (r) {
          var tax = r.taxonomy || (_inferTax ? _inferTax(r) : null);
          return Object.assign({}, r, tax ? { taxonomy: tax } : {});
        }) : undefined;
        setCostCalls(prev => prev.concat([{ usage: result.usage, elapsed: elapsed, model: result.model }]));
        setMessages(prev => prev.concat([{
          role: 'assistant', content: result.content, ts: Date.now(),
          sources: srcList,
          usage: result.usage, elapsed: elapsed, model: result.model,
          ragDebug: ragDebug || undefined,
          ragPipeline: ragPipelineInfo || undefined,
          recursiveSteps: ragRecursiveSteps.length > 0 ? ragRecursiveSteps.slice() : undefined,
          boardPatch: inlineBoardPatch,
        }]));
        // Clear pinned citations after a successful send so the next question starts fresh.
        setPinnedCitations([]);
      } else {
        setMessages(prev => prev.concat([{ role: 'error', content: result.error || 'LLM call failed', ts: Date.now() }]));
      }
    } catch (e) {
      var details = e?.message || 'Request failed';
      setMessages(prev => prev.concat([{ role: 'error', content: 'Failed during ' + phase + ': ' + details, ts: Date.now() }]));
    }
    setLiveStatus('');
    setSending(false);
  }

  var canOpenFresh = !!(function () {
    var a = getApi();
    return a && (typeof a.openAiAssistantWindow === 'function' || typeof a.openExtensionView === 'function');
  })();

  if (loading) {
    return (
      <div className="flex items-center justify-center p-12 min-h-[120px]">
        <div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: 'var(--hp-accent,#D3A625)', borderTopColor: 'transparent' }} />
      </div>
    );
  }

  var api = getApi();
  if (!config || !(api?.aiCallLLM || api?.aiChat)) {
    return (
      <div className="p-8 text-center min-h-[120px]">
        <p className="text-sm" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>AI Assistant is not available. Make sure the AI extension is enabled in Extensions.</p>
      </div>
    );
  }

  handleSendRef.current = handleSend;

  var totalTokens = costCalls.reduce(function (s, c) {
    var u = c.usage;
    if (!u) return s;
    return s + (u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0)));
  }, 0);
  var totalTime = costCalls.reduce((s, c) => s + (c.elapsed || 0), 0);

  return (
    <div className="flex flex-col h-full min-h-0" style={{ color: 'var(--hp-text,#3B1010)' }}>
      {/* ─── Header (sticky) ─── */}
      <div
        className="shrink-0 px-4 py-2.5 sticky top-0 z-20"
        style={{ background: 'var(--hp-card,#FFFBF0)', borderBottom: '1px solid var(--hp-border,#D4A574)' }}
      >
        <div className="flex items-center gap-3 flex-wrap">
          <h2 className="text-sm font-bold font-display tracking-tight shrink-0" style={{ color: 'var(--hp-accent,#D3A625)' }}>
            {'\u2728'} AI Assistant
          </h2>
          {(hasRAG && useRAG && agents.length > 0) || customAgents.length > 0 ? (
            <AgentMenuDropdown agents={agents} value={selectedAgent} onChange={setSelectedAgent} customAgents={customAgents} onManageAgents={function () { setShowAgentEditor(true); }} />
          ) : null}
          {hasRAG && (
            <button
              type="button"
              onClick={function () { setUseRAG(!useRAG); }}
              className="text-[10px] px-2 py-1 rounded-full font-mono shrink-0 transition-colors cursor-pointer"
              style={useRAG
                ? { background: 'rgba(40,167,69,0.15)', color: '#2EA043', border: '1px solid rgba(40,167,69,0.35)' }
                : { background: 'rgba(211,166,37,0.1)', color: 'var(--hp-accent,#D3A625)', border: '1px solid rgba(211,166,37,0.3)' }
              }
              title={useRAG ? 'RAG enabled — click to switch to direct LLM (no source search)' : 'Direct LLM mode — click to enable RAG source search'}
            >{useRAG ? 'RAG On' : 'RAG Off'}</button>
          )}
          {/* Mode selector: Chat / Agent / Plan / Debug */}
          {(function () {
            var MODE_DEFS = [
              { id: 'chat',  label: 'Chat',  icon: '\u{1F4AC}', color: '#6366f1', desc: 'Standard AI chat — no file access or tools' },
              { id: 'agent', label: 'Agent', icon: '\u26A1',     color: '#D97706', desc: 'Full agent — read, write, search, run commands' },
              { id: 'plan',  label: 'Plan',  icon: '\u{1F4DD}', color: '#0EA5E9', desc: 'Read-only planning — explore and propose, no changes' },
              { id: 'debug', label: 'Debug', icon: '\u{1F41E}', color: '#EF4444', desc: 'Systematic debugging — gather evidence, diagnose, fix' },
            ];
            var currentMode = agenticMode ? agentModeType : 'chat';
            return React.createElement('div', {
              className: 'flex items-center shrink-0',
              style: { background: 'rgba(120,120,120,0.06)', borderRadius: '9999px', border: '1px solid rgba(120,120,120,0.15)', padding: '1px' }
            },
              MODE_DEFS.map(function (m) {
                var active = currentMode === m.id;
                return React.createElement('button', {
                  key: m.id,
                  type: 'button',
                  onClick: function () {
                    if (m.id === 'chat') {
                      setAgenticMode(false);
                      setShowFileTree(false);
                      setPreviewFile(null);
                      var api2 = getApi();
                      if (api2?.aiSetConfig) api2.aiSetConfig({ agenticEnabled: false });
                    } else {
                      setAgenticMode(true);
                      setAgentModeType(m.id);
                      setShowFileTree(true);
                      var api2 = getApi();
                      if (api2?.aiSetConfig) api2.aiSetConfig({ agenticEnabled: true, agentMode: m.id });
                    }
                  },
                  className: 'text-[10px] px-2.5 py-1 font-mono shrink-0 transition-all cursor-pointer',
                  style: active
                    ? { background: m.color + '20', color: m.color, borderRadius: '9999px', fontWeight: 700 }
                    : { background: 'transparent', color: 'var(--hp-muted,#8B6B5B)', borderRadius: '9999px' },
                  title: m.desc,
                }, m.icon + ' ' + m.label);
              })
            );
          })()}
          {agenticMode && (
            <button
              type="button"
              onClick={function () { setShowFileTree(!showFileTree); }}
              className="text-[10px] px-2 py-1 rounded-full font-mono shrink-0 transition-colors cursor-pointer"
              style={showFileTree
                ? { background: 'rgba(99,102,241,0.15)', color: '#6366f1', border: '1px solid rgba(99,102,241,0.4)' }
                : { background: 'rgba(120,120,120,0.08)', color: 'var(--hp-muted,#8B6B5B)', border: '1px solid rgba(120,120,120,0.2)' }
              }
              title={showFileTree ? 'Hide workspace file explorer' : 'Show workspace file explorer'}
            >{'\u{1F4C1}'} Files</button>
          )}
          <div className="flex-1 min-w-[40px]" />
          <ChatSessionsMenu
            sessions={sessions}
            activeId={activeSessionId}
            onSelect={switchSession}
            onNewChat={startNewChat}
            onDelete={deleteSession}
            onOpenFreshWindow={tryOpenFreshWindow}
            canOpenFresh={canOpenFresh}
          />
        </div>
      </div>

      {/* ─── Setup bar (agentic mode) ─── */}
      {agenticMode && (
        <div
          className="shrink-0 flex items-center gap-2 px-4 py-1.5 overflow-x-auto"
          style={{ background: 'var(--hp-surface,#FDF6E3)', borderBottom: '1px solid rgba(212,165,116,0.3)' }}
        >
          {/* Workspace button */}
          <div className="relative shrink-0" ref={wsDropRef}>
            <button
              type="button"
              onClick={function () { setWsDropOpen(!wsDropOpen); }}
              className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg transition-colors"
              style={projectRoot
                ? { background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.3)', color: '#16a34a' }
                : { background: 'rgba(217,119,6,0.08)', border: '1px solid rgba(217,119,6,0.35)', color: '#D97706' }
              }
            >
              <span>{'\u{1F4C1}'}</span>
              <span className="font-medium">{projectRoot ? projectRoot.split('\\').pop() : 'Set Workspace'}</span>
              {projectRoot && <span className="text-[9px] opacity-50">{'\u25BC'}</span>}
            </button>
            {wsDropOpen && (
              <div className="absolute left-0 top-full z-[9000] mt-1 w-[min(100vw-2rem,340px)] shadow-xl rounded-lg py-1 max-h-[280px] overflow-y-auto" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
                {projectRoot && (
                  <div className="px-3 py-2 text-[9px] font-mono truncate" style={{ color: 'var(--hp-muted,#8B6B5B)', borderBottom: '1px solid rgba(212,165,116,0.3)' }} title={projectRoot}>
                    {'\u2713'} {projectRoot}
                  </div>
                )}
                {(recentWorkspaces || []).filter(function (ws) { return ws.path !== projectRoot; }).map(function (ws) {
                  return (
                    <div key={ws.path} className="flex items-center gap-1.5 px-3 py-2 text-[10px] transition-colors hover:opacity-80" style={{ borderBottom: '1px solid rgba(212,165,116,0.15)' }}>
                      <button type="button" onClick={function () { selectWorkspace(ws.path); }} className="flex-1 min-w-0 text-left font-mono truncate" style={{ color: 'var(--hp-text,#3B1010)' }} title={ws.path}>
                        {ws.path.split('\\').pop()}
                        <span className="ml-1.5 opacity-40">{ws.path.split('\\').slice(-2, -1)[0] || ''}</span>
                      </button>
                      <button type="button" onClick={function (e) { e.stopPropagation(); removeRecentWorkspace(ws.path); }} className="opacity-30 hover:opacity-70 shrink-0 text-[9px]">{'\u2715'}</button>
                    </div>
                  );
                })}
                <button type="button" onClick={function () { browseForWorkspace(); setWsDropOpen(false); }} className="w-full text-left px-3 py-2.5 text-[10px] font-medium transition-colors hover:opacity-80" style={{ borderTop: '1px solid var(--hp-border,#D4A574)', color: '#D97706' }}>
                  {'\u{1F4C2}'} Browse for folder...
                </button>
              </div>
            )}
          </div>

          {/* Rules button */}
          <button
            type="button"
            onClick={async function () {
              if (rulesExists && projectRoot) {
                setPreviewFile({ path: projectRoot + '\\.ledger-rules', name: '.ledger-rules' });
                if (!showFileTree) setShowFileTree(true);
              } else if (projectRoot) {
                var api = window.appAPI || window.electronAPI;
                if (!api?.tauriInvoke) return;
                var tmpl = '# Workspace Rules for ' + projectRoot.split('\\').pop() + '\n\n# Add rules here that the AI should always follow when working in this workspace.\n# Examples:\n# - Always use TypeScript for new files\n# - Follow the existing naming conventions\n# - Never modify files in the /build directory\n';
                try {
                  await api.tauriInvoke('marketplace_write_text_file', { path: projectRoot + '\\.ledger-rules', contents: tmpl });
                  setWorkspaceRules(tmpl);
                  setRulesExists(true);
                  setPreviewFile({ path: projectRoot + '\\.ledger-rules', name: '.ledger-rules' });
                  if (!showFileTree) setShowFileTree(true);
                } catch (e) { console.warn('[Rules] Failed to create:', e); }
              }
            }}
            className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg transition-colors shrink-0"
            style={rulesExists
              ? { background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.3)', color: '#16a34a' }
              : projectRoot
                ? { background: 'rgba(120,120,120,0.06)', border: '1px solid rgba(120,120,120,0.2)', color: 'var(--hp-muted,#8B6B5B)' }
                : { background: 'rgba(120,120,120,0.04)', border: '1px solid rgba(120,120,120,0.12)', color: 'var(--hp-muted,#8B6B5B)', opacity: 0.5 }
            }
            disabled={!projectRoot}
            title={rulesExists ? 'Workspace rules active — click to edit' : projectRoot ? 'Create a .ledger-rules file for this workspace' : 'Set a workspace first'}
          >
            <span>{'\u{1F4DC}'}</span>
            <span className="font-medium">{rulesExists ? 'Rules' : '+ Rules'}</span>
          </button>

          {/* Custom Agents button */}
          <button
            type="button"
            onClick={function () { setShowAgentEditor(true); }}
            className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg transition-colors shrink-0"
            style={customAgents.length > 0
              ? { background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.3)', color: '#6366f1' }
              : { background: 'rgba(120,120,120,0.06)', border: '1px solid rgba(120,120,120,0.2)', color: 'var(--hp-muted,#8B6B5B)' }
            }
            title={customAgents.length > 0 ? customAgents.length + ' custom agent' + (customAgents.length > 1 ? 's' : '') + ' configured' : 'Create a custom agent with its own prompt, rules, and tool access'}
          >
            <span>{'\u{1F916}'}</span>
            <span className="font-medium">{customAgents.length > 0 ? customAgents.length + ' Agent' + (customAgents.length > 1 ? 's' : '') : '+ Agent'}</span>
          </button>

          {/* Multi-Agent toggle */}
          <button
            type="button"
            onClick={function () { setUseMultiAgent(!useMultiAgent); }}
            className="flex items-center gap-1.5 text-[11px] px-3 py-1.5 rounded-lg transition-colors shrink-0"
            style={useMultiAgent
              ? { background: 'rgba(217,119,6,0.12)', border: '1px solid rgba(217,119,6,0.4)', color: '#D97706' }
              : { background: 'rgba(120,120,120,0.06)', border: '1px solid rgba(120,120,120,0.2)', color: 'var(--hp-muted,#8B6B5B)' }
            }
            title={useMultiAgent ? 'Multi-agent ON — complex tasks will be split into parallel sub-agents' : 'Multi-agent OFF — all tasks run as a single agent'}
          >
            <span>{'\u{1F465}'}</span>
            <span className="font-medium">{useMultiAgent ? 'Multi-Agent' : 'Single Agent'}</span>
          </button>

          {/* Separator + Auto-approve toggles (hidden in Plan mode — no writes allowed) */}
          {agentModeType !== 'plan' && (
            <React.Fragment>
              <div className="shrink-0 w-px h-5" style={{ background: 'rgba(212,165,116,0.3)' }} />
              <button
                type="button"
                onClick={function () { setAutoApproveWrites(!autoApproveWrites); }}
                className="flex items-center gap-1 text-[10px] px-2 py-1 rounded-md transition-colors shrink-0"
                style={autoApproveWrites
                  ? { background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.35)', color: '#16a34a' }
                  : { background: 'rgba(120,120,120,0.04)', border: '1px solid rgba(120,120,120,0.15)', color: 'var(--hp-muted,#8B6B5B)' }
                }
                title={autoApproveWrites ? 'Auto-approve file writes ON — agent will not ask before writing files' : 'Auto-approve file writes OFF — agent will ask before each write'}
              >
                <span>{autoApproveWrites ? '\u2713' : '\u2610'}</span>
                <span>Auto-write</span>
              </button>
              <button
                type="button"
                onClick={function () { setAutoApproveCommands(!autoApproveCommands); }}
                className="flex items-center gap-1 text-[10px] px-2 py-1 rounded-md transition-colors shrink-0"
                style={autoApproveCommands
                  ? { background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.35)', color: '#16a34a' }
                  : { background: 'rgba(120,120,120,0.04)', border: '1px solid rgba(120,120,120,0.15)', color: 'var(--hp-muted,#8B6B5B)' }
                }
                title={autoApproveCommands ? 'Auto-approve commands ON — agent will not ask before running commands' : 'Auto-approve commands OFF — agent will ask before each command'}
              >
                <span>{autoApproveCommands ? '\u2713' : '\u2610'}</span>
                <span>Auto-cmd</span>
              </button>
              <button
                type="button"
                onClick={function () {
                  var val = prompt('Max token budget (0 = unlimited):', String(tokenBudget || 0));
                  if (val !== null) { var n = parseInt(val, 10); setTokenBudget(isNaN(n) ? 0 : Math.max(0, n)); }
                }}
                className="flex items-center gap-1 text-[10px] px-2 py-1 rounded-md transition-colors shrink-0"
                style={tokenBudget > 0
                  ? { background: 'rgba(217,119,6,0.1)', border: '1px solid rgba(217,119,6,0.35)', color: '#D97706' }
                  : { background: 'rgba(120,120,120,0.04)', border: '1px solid rgba(120,120,120,0.15)', color: 'var(--hp-muted,#8B6B5B)' }
                }
                title={tokenBudget > 0 ? 'Token budget: ' + tokenBudget.toLocaleString() + ' | Used: ' + totalTokens.toLocaleString() + ' (' + Math.round((totalTokens / tokenBudget) * 100) + '%)' : 'Set token budget (click)'}
              >
                <span>{tokenBudget > 0 ? (totalTokens > 0 ? Math.round(totalTokens / 1000) + '/' : '') + Math.round(tokenBudget / 1000) + 'k' : '\u221E'}</span>
                <span>Budget</span>
              </button>
              <button
                type="button"
                onClick={function () { setContinuousMode(!continuousMode); }}
                className="flex items-center gap-1 text-[10px] px-2 py-1 rounded-md transition-colors shrink-0"
                style={continuousMode
                  ? { background: 'rgba(99,102,241,0.1)', border: '1px solid rgba(99,102,241,0.35)', color: '#6366f1' }
                  : { background: 'rgba(120,120,120,0.04)', border: '1px solid rgba(120,120,120,0.15)', color: 'var(--hp-muted,#8B6B5B)' }
                }
                title={continuousMode ? 'Continuous mode ON — agent plans, implements, verifies, and debugs autonomously' : 'Continuous mode OFF'}
              >
                <span>{continuousMode ? '\u2713' : '\u2610'}</span>
                <span>Continuous</span>
              </button>
            </React.Fragment>
          )}

          <div className="flex-1" />

          {/* Sandbox indicator */}
          {projectRoot && (
            <span className="text-[9px] font-mono shrink-0 flex items-center gap-1" style={{ color: 'rgba(34,197,94,0.6)' }} title={'Workspace sandbox active — all agent operations confined to: ' + projectRoot}>
              {'\u{1F512}'} sandboxed
            </span>
          )}
        </div>
      )}

      {/* ─── Workspace body: file tree (left) + chat (center) + preview (right) ─── */}
      <div className="flex flex-1 min-h-0">
        {agenticMode && showFileTree && (
          <div className="shrink-0" style={{ width: '280px', minWidth: '220px', maxWidth: '340px' }}>
            <FileTreePanel
              projectRoot={projectRoot}
              onSelectFile={function (f) { setPreviewFile(f); }}
              onAddToContext={addFileToContext}
              activeFile={previewFile?.path || null}
              agentTouchedFiles={agentTouchedFiles}
              contextFilePaths={contextFiles.map(function (f) { return f.path; })}
              onClose={function () { setShowFileTree(false); }}
              onSelectWorkspace={selectWorkspace}
              recentWorkspaces={recentWorkspaces}
              onBrowseWorkspace={browseForWorkspace}
              onRemoveRecentWs={removeRecentWorkspace}
              wsDropOpen={wsDropOpen}
              setWsDropOpen={setWsDropOpen}
              rulesExists={rulesExists}
              onOpenRules={function () {
                if (projectRoot) setPreviewFile({ path: projectRoot + '\\.ledger-rules', name: '.ledger-rules' });
              }}
              onCreateRules={async function () {
                if (!projectRoot) return;
                var api = window.appAPI || window.electronAPI;
                if (!api?.tauriInvoke) return;
                var tmpl = '# Workspace Rules for ' + projectRoot.split('\\').pop() + '\n\n# Add rules here that the AI should always follow when working in this workspace.\n# Examples:\n# - Always use TypeScript for new files\n# - Follow the existing naming conventions\n# - Never modify files in the /build directory\n';
                try {
                  await api.tauriInvoke('marketplace_write_text_file', { path: projectRoot + '\\.ledger-rules', contents: tmpl });
                  setWorkspaceRules(tmpl);
                  setRulesExists(true);
                  setPreviewFile({ path: projectRoot + '\\.ledger-rules', name: '.ledger-rules' });
                } catch (e) { console.warn('[Rules] Failed to create:', e); }
              }}
            />
          </div>
        )}

        {/* ─── Chat column ─── */}
        <div className="flex flex-col flex-1 min-h-0 min-w-0">
      {/* ─── Chat area ─── */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3 min-h-0">
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full min-h-[200px] text-center px-4">
            <div className="text-4xl mb-4 opacity-80" aria-hidden>{agenticMode ? (agentModeType === 'plan' ? '\u{1F4DD}' : agentModeType === 'debug' ? '\u{1F41E}' : '\u26A1') : '\u2728'}</div>
            <p className="text-base font-semibold font-display" style={{ color: agenticMode ? (agentModeType === 'plan' ? '#0EA5E9' : agentModeType === 'debug' ? '#EF4444' : '#D97706') : 'var(--hp-accent,#D3A625)' }}>
              {agenticMode
                ? (agentModeType === 'plan' ? 'Plan Mode' : agentModeType === 'debug' ? 'Debug Mode' : 'Agent Workspace')
                : hasRAG && useRAG ? 'Ask anything about the project' : 'Ask the AI anything'}
            </p>
            <p className="text-sm mt-2 max-w-md leading-relaxed" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              {agenticMode
                ? (agentModeType === 'plan'
                  ? 'The AI explores your codebase in read-only mode and produces a detailed implementation plan. No files will be created or modified. Approve the plan, then switch to Agent mode to execute.'
                  : agentModeType === 'debug'
                    ? 'The AI systematically investigates bugs and errors. It reads files, searches for patterns, runs diagnostic commands, forms hypotheses, and narrows down root causes before proposing a fix.'
                    : 'The AI agent can read, write, and search your project files, create folders, and run commands. Browse your workspace in the file panel, or ask the agent to make changes directly.')
                : !hasRAG
                  ? 'Your question is sent directly to the configured LLM. Enable the RAG extension for source-grounded answers. Use /board [description] to generate Board nodes, or /mission [description] to generate a full Mission Kernel.'
                  : useRAG
                    ? 'Your question is searched through RAG sources, routed to a professor agent, then sent to the LLM with full context. Use /board [description] to generate Board nodes, or /mission [description] to auto-generate a Mission Kernel from project data.'
                    : 'Direct LLM mode — your question goes straight to the AI without searching project sources. Use /board [description] to generate Board nodes, or /mission [description] to generate a Mission Kernel.'}
            </p>
            {agenticMode && !projectRoot && (
              <div className="mt-4 p-3 rounded-lg text-center max-w-sm" style={{ background: 'rgba(217,119,6,0.06)', border: '1px dashed rgba(217,119,6,0.3)' }}>
                <p className="text-[11px] font-medium mb-2" style={{ color: '#D97706' }}>Get started:</p>
                <p className="text-[10px] mb-3" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Set a workspace folder using the button above, then optionally add rules and custom agents.</p>
                <button
                  type="button"
                  className="text-[11px] px-4 py-1.5 rounded-lg font-medium"
                  style={{ background: '#D97706', color: '#fff' }}
                  onClick={function () { browseForWorkspace(); }}
                >{'\u{1F4C2}'} Choose Workspace Folder</button>
              </div>
            )}
            {agenticMode && projectRoot && (function () {
              var QUICK_ACTIONS = {
                agent: [
                  { label: '\u{1F4C1} Browse files', prompt: 'List the top-level files and folders in the project' },
                  { label: '\u{1F50D} Search code', prompt: 'Search the project for ' },
                  { label: '\u{1F4DD} Create file', prompt: 'Create a new file at ' },
                  { label: '\u{1F4BB} Run command', prompt: 'Run the command: ' },
                ],
                plan: [
                  { label: '\u{1F50D} Explore codebase', prompt: 'Explore the project structure and summarize what you find' },
                  { label: '\u{1F4CB} Plan a feature', prompt: 'Plan the implementation of ' },
                  { label: '\u{1F3D7}\uFE0F Refactor plan', prompt: 'Create a refactoring plan for ' },
                  { label: '\u{1F4CA} Architecture review', prompt: 'Review the architecture of this project and suggest improvements' },
                ],
                debug: [
                  { label: '\u{1F41E} Investigate error', prompt: 'Investigate this error: ' },
                  { label: '\u{1F50D} Find bug', prompt: 'There is a bug where ' },
                  { label: '\u{1F4CB} Check logs', prompt: 'Check recent logs and output for errors' },
                  { label: '\u{1F9EA} Test diagnosis', prompt: 'Run tests and diagnose any failures' },
                ],
              };
              var actions = QUICK_ACTIONS[agentModeType] || QUICK_ACTIONS.agent;
              var _modeColor = agentModeType === 'plan' ? '#0EA5E9' : agentModeType === 'debug' ? '#EF4444' : '#D97706';
              return React.createElement('div', { className: 'flex flex-wrap justify-center gap-2 mt-4' },
                actions.map(function (action) {
                  return React.createElement('button', {
                    key: action.label,
                    type: 'button',
                    className: 'text-[10px] px-2.5 py-1 rounded-full transition-colors',
                    style: {
                      background: _modeColor + '14',
                      border: '1px solid ' + _modeColor + '40',
                      color: _modeColor,
                    },
                    onClick: function () { setChatInput(action.prompt); },
                  }, action.label);
                })
              );
            })()}
            {!agenticMode && hasRAG && useRAG && agents.length > 0 && (
              <div className="flex flex-wrap justify-center gap-2 mt-4">
                {agents.slice(0, 5).map(function (a) {
                  return (
                    <button
                      key={a.id}
                      type="button"
                      className="text-[10px] px-2.5 py-1 rounded-full transition-colors"
                      style={{
                        background: 'rgba(211,166,37,0.08)',
                        border: '1px solid rgba(211,166,37,0.2)',
                        color: 'var(--hp-accent,#D3A625)',
                      }}
                      onClick={function () { setSelectedAgent(a.id); }}
                      title={agentDetailText(a)}
                    >
                      {(AGENT_ICONS[a.id] || '\u2728') + ' ' + (a.name || a.id)}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {messages.map((msg, i) => (
          <ChatBubble
            key={i}
            index={i}
            msg={msg}
            onSendToBoard={handleSendToBoard}
            onSendMissionToBoard={handleSendMissionToBoard}
            onFormatAs={handleFormatAs}
            isBoardSent={sentBoardTimes.has(msg.ts)}
            isMissionSent={sentMissionTimes.has(msg.ts)}
            onOpenBoard={handleOpenBoard}
            onFeedback={handleFeedback}
            onRequery={handleRequery}
          />
        ))}
        {sending && (
          <div className="flex items-center gap-2 px-3 py-2">
            <div className="w-2 h-2 rounded-full animate-pulse" style={{ background: agentRunning ? '#D97706' : 'var(--hp-accent,#D3A625)' }} />
            <span className="text-xs" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{liveStatus || (hasRAG && useRAG ? 'Searching & thinking...' : 'Thinking...')}</span>
            {agentRunning && agentIterCount > 0 && (
              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded-full" style={{ background: 'rgba(217,119,6,0.12)', color: '#D97706' }}>
                iter {agentIterCount}
              </span>
            )}
            {agentRunning && (
              <button
                type="button"
                title="Stop agent"
                onClick={function () { if (agentAbortRef.current) agentAbortRef.current(); }}
                className="flex items-center justify-center rounded cursor-pointer"
                style={{ width: 24, height: 24, background: 'rgba(239,68,68,0.18)', border: '1px solid rgba(239,68,68,0.4)' }}
              ><svg width="12" height="12" viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" rx="2" fill="#ef4444" /></svg></button>
            )}
          </div>
        )}
        {agentRunning && multiAgentTasks.length > 0 && (
          <div className="px-3 pb-2">
            <div className="rounded-lg p-2.5" style={{ background: 'rgba(217,119,6,0.06)', border: '1px solid rgba(217,119,6,0.2)' }}>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[10px] font-bold" style={{ color: '#D97706' }}>{'\u{1F465}'} Sub-Agents</span>
                {multiAgentPhase && <span className="text-[9px] px-1.5 py-0.5 rounded-full font-mono" style={{ background: 'rgba(217,119,6,0.1)', color: '#D97706' }}>{multiAgentPhase}</span>}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {multiAgentTasks.map(function (t) {
                  var statusColor = t.status === 'done' ? '#16a34a' : t.status === 'failed' ? '#ef4444' : t.status === 'running' ? '#D97706' : 'var(--hp-muted,#8B6B5B)';
                  var statusIcon = t.status === 'done' ? '\u2713' : t.status === 'failed' ? '\u2717' : t.status === 'running' ? '\u23F3' : '\u2022';
                  return (
                    <div key={t.id} className="flex items-center gap-1.5 text-[10px] px-2 py-1 rounded-md" style={{ background: 'rgba(255,255,255,0.4)', border: '1px solid rgba(212,165,116,0.2)' }}>
                      <span style={{ color: statusColor }}>{statusIcon}</span>
                      <span className="font-medium" style={{ color: 'var(--hp-text,#3B1010)' }}>{t.title}</span>
                      {t.status === 'running' && <span className="animate-pulse text-[8px]" style={{ color: '#D97706' }}>{'\u25CF'}</span>}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        {agentRunning && (liveThoughts.length > 0 || agentToolTrace.length > 0) && (
          <div className="px-3 pb-2">
            <div className="rounded-lg overflow-hidden" style={{ border: '1px solid rgba(99,102,241,0.2)', background: 'rgba(99,102,241,0.03)' }}>
              <div className="flex items-center gap-2 px-3 py-1.5 cursor-pointer select-none" style={{ borderBottom: '1px solid rgba(99,102,241,0.12)', background: 'rgba(99,102,241,0.06)' }} onClick={function () { setAgentProcessCollapsed(!agentProcessCollapsed); }}>
                <span className="text-[10px]" style={{ color: '#6366f1' }}>{agentProcessCollapsed ? '\u25B6' : '\u25BC'}</span>
                <span className="text-[10px] font-bold" style={{ color: '#6366f1' }}>{'\u{1F9E0}'} Agent Process</span>
                {agentModeType !== 'agent' && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded-full font-mono" style={{
                    background: (agentModeType === 'plan' ? '#0EA5E9' : agentModeType === 'debug' ? '#EF4444' : '#D97706') + '18',
                    color: agentModeType === 'plan' ? '#0EA5E9' : agentModeType === 'debug' ? '#EF4444' : '#D97706',
                  }}>{agentModeType}</span>
                )}
                <span className="text-[9px] font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{agentToolTrace.length + ' tool call' + (agentToolTrace.length !== 1 ? 's' : '')}</span>
                {agentProcessCollapsed && liveStatus && <span className="text-[9px] truncate" style={{ color: 'var(--hp-muted,#8B6B5B)', maxWidth: 300 }}>{liveStatus}</span>}
              </div>
              <div className="max-h-[280px] overflow-y-auto px-3 py-1.5 space-y-1" style={{ display: agentProcessCollapsed ? 'none' : 'block' }}>
                {liveThoughts.map(function (th, idx) {
                  var isThink = th.type === 'think';
                  var isRefine = th.type === 'refine';
                  var isReasoning = th.type === 'reasoning';
                  var bgColor = isThink ? 'rgba(139,92,246,0.08)' : isRefine ? 'rgba(217,119,6,0.08)' : isReasoning ? 'rgba(99,102,241,0.06)' : 'transparent';
                  var accentColor = isThink ? '#8b5cf6' : isRefine ? '#D97706' : isReasoning ? '#6366f1' : 'var(--hp-muted,#8B6B5B)';
                  var label = isThink ? 'Thinking' : isRefine ? 'Plan Refined' : isReasoning ? 'Reasoning' : 'Process';
                  if (th.type === 'image' && th.url) {
                    return (
                      <div key={idx} className="rounded px-2 py-1.5" style={{ background: 'rgba(16,185,129,0.08)', borderLeft: '2px solid #10b981' }}>
                        <span className="text-[10px] font-bold" style={{ color: '#10b981' }}>Generated Image</span>
                        <img src={th.url} alt={th.prompt || 'Generated'} className="rounded mt-1 block" style={{ maxWidth: 256, maxHeight: 256 }} />
                      </div>
                    );
                  }
                  return (
                    <div key={idx} className="rounded px-2 py-1.5 text-[10px]" style={{ background: bgColor, borderLeft: '2px solid ' + accentColor }}>
                      <span className="font-bold" style={{ color: accentColor }}>{label}: </span>
                      <span style={{ color: 'var(--hp-text,#3B1010)', whiteSpace: 'pre-wrap' }}>{th.text.length > 400 ? th.text.slice(0, 400) + '...' : th.text}</span>
                    </div>
                  );
                })}
                {agentToolTrace.map(function (t, i) {
                  var icon = TOOL_ICONS[t.tool] || '\u2699';
                  var statusColor = t.status === 'ok' ? '#22c55e' : t.status === 'error' ? '#ef4444' : t.rejected ? '#f97316' : '#3b82f6';
                  var statusDot = t.status === 'running' ? '\u23F3' : t.status === 'ok' ? '\u2713' : t.status === 'error' ? '\u2717' : '\u2022';
                  var argSummary = '';
                  if (t.args) {
                    if (t.args.path) argSummary = t.args.path.split('\\').pop();
                    else if (t.args.directory) argSummary = t.args.directory.split('\\').pop();
                    else if (t.args.command) argSummary = t.args.command.slice(0, 60) + (t.args.command.length > 60 ? '...' : '');
                    else if (t.args.thought) argSummary = t.args.thought.slice(0, 80) + (t.args.thought.length > 80 ? '...' : '');
                    else if (t.args.pattern) argSummary = '"' + t.args.pattern + '"';
                  }
                  return (
                    <div key={i} className="flex items-center gap-1.5 text-[10px] font-mono py-0.5" style={{ color: 'var(--hp-text,#3B1010)' }}>
                      <span style={{ color: statusColor }}>{statusDot}</span>
                      <span>{icon}</span>
                      <span className="font-semibold">{t.tool}</span>
                      {argSummary && <span className="truncate opacity-60" style={{ maxWidth: '220px' }}>{argSummary}</span>}
                      {t.result?.elapsed != null && <span className="text-[8px] opacity-40">{t.result.elapsed + 'ms'}</span>}
                      {t.taskId && <span className="text-[8px] px-1 rounded" style={{ background: 'rgba(217,119,6,0.1)', color: '#D97706' }}>{t.taskId}</span>}
                      {t.status === 'running' && <span className="animate-pulse" style={{ color: '#3b82f6' }}>{'\u25CF'}</span>}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        <div ref={chatEndRef} />
      </div>

      {/* ─── Deep Dive confirmation card ─── */}
      {pendingDeepDive && (
        <div
          className="shrink-0 mx-3 mb-2 rounded-xl p-4"
          style={{ background: 'rgba(211,166,37,0.08)', border: '2px solid rgba(211,166,37,0.45)' }}
        >
          {/* Header */}
          <div className="flex items-center gap-2 mb-3">
            <div className="text-lg shrink-0" aria-hidden>{'\u{1F50D}'}</div>
            <div>
              <p className="text-sm font-semibold font-display leading-tight" style={{ color: 'var(--hp-accent,#D3A625)' }}>
                Deep Dive — Preliminary Search Complete
              </p>
              <p className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                {pendingDeepDive.estimate.reason}
              </p>
            </div>
          </div>

          {/* Cost estimate pills */}
          <div className="flex flex-wrap gap-2 mb-3">
            {[
              '~' + pendingDeepDive.estimate.estimatedChunks + ' chunks',
              '~' + pendingDeepDive.estimate.estimatedRounds + ' rounds',
              '~' + (pendingDeepDive.estimate.estimatedTokens >= 1000
                ? (pendingDeepDive.estimate.estimatedTokens / 1000).toFixed(0) + 'k'
                : pendingDeepDive.estimate.estimatedTokens) + ' tokens',
            ].map(function (label) {
              return (
                <span key={label} className="text-[11px] font-mono px-2 py-0.5 rounded-full" style={{ background: 'rgba(211,166,37,0.15)', color: 'var(--hp-text,#3B2A1A)' }}>
                  {label}
                </span>
              );
            })}
          </div>

          {/* Preliminary sources found */}
          {pendingDeepDive.estimate.sampleSources && pendingDeepDive.estimate.sampleSources.length > 0 && (
            <div className="mb-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                Preliminary sources found
              </p>
              <div className="space-y-0.5">
                {pendingDeepDive.estimate.sampleSources.slice(0, 6).map(function (s, i) {
                  return (
                    <div key={i} className="flex items-baseline gap-1.5">
                      <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--hp-accent,#D3A625)' }}>{(s.relevance * 100).toFixed(0) + '%'}</span>
                      <span className="text-[11px] truncate" style={{ color: 'var(--hp-text,#3B2A1A)' }}>{s.title}</span>
                      <span className="text-[10px] shrink-0" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{s.sourceLabel}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Clarifying questions */}
          <div className="mb-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider mb-1.5" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              Clarifying questions
            </p>
            {pendingDeepDive.clarifyingQuestions === null ? (
              <p className="text-[11px] italic" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Generating questions...</p>
            ) : pendingDeepDive.clarifyingQuestions.length === 0 ? (
              <p className="text-[11px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>No clarifications needed — query is specific enough.</p>
            ) : (
              <ul className="space-y-1">
                {pendingDeepDive.clarifyingQuestions.map(function (q, i) {
                  return (
                    <li key={i} className="text-[11px] flex gap-1.5" style={{ color: 'var(--hp-text,#3B2A1A)' }}>
                      <span style={{ color: 'var(--hp-accent,#D3A625)' }}>{'\u2022'}</span>
                      {q}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Optional user context input */}
          <div className="mb-3">
            <p className="text-[10px] font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              Additional context or focus (optional)
            </p>
            <input
              type="text"
              value={ddUserContext}
              onChange={function (e) { setDdUserContext(e.target.value); }}
              placeholder="e.g. focus on AI-driven behaviors, or only station behaviors in Hogwarts castle..."
              className="w-full px-3 py-2 text-xs rounded-lg focus:outline-none"
              style={{ background: 'var(--hp-surface,#FDF6E3)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B2A1A)' }}
              onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); pendingDeepDive.resolveFn({ accepted: true, userContext: ddUserContext }); } }}
            />
          </div>

          {/* Buttons */}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={function () { pendingDeepDive.resolveFn({ accepted: true, userContext: ddUserContext }); }}
              className="text-xs px-4 py-1.5 rounded-lg font-semibold transition-colors"
              style={{ background: 'var(--hp-accent,#D3A625)', color: '#fff' }}
            >
              Accept — Run Deep Dive
            </button>
            <button
              type="button"
              onClick={function () { pendingDeepDive.resolveFn({ accepted: false, userContext: '' }); }}
              className="text-xs px-3 py-1.5 rounded-lg transition-colors"
              style={{ background: 'rgba(0,0,0,0.05)', color: 'var(--hp-muted,#8B6B5B)', border: '1px solid var(--hp-border,#D4A574)' }}
            >
              Cancel — Standard Search
            </button>
          </div>
        </div>
      )}

      {/* ─── Cost bar ─── */}
      {costCalls.length > 0 && (
        <div
          className="shrink-0 px-4 py-1.5"
          style={{ borderTop: '1px solid var(--hp-border,#D4A574)', background: 'var(--hp-card,#FFFBF0)' }}
        >
          <div className="flex items-center gap-2">
            <p className="text-[10px] font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
              {costCalls.length + ' call(s)' + (totalTokens > 0 ? ' | ' + totalTokens.toLocaleString() + ' tokens' : '') + ' | ' + (totalTime / 1000).toFixed(1) + 's total'}
            </p>
            {tokenBudget > 0 && totalTokens > 0 && (function () {
              var pct = Math.min(100, Math.round((totalTokens / tokenBudget) * 100));
              var barColor = pct >= 90 ? '#EF4444' : pct >= 70 ? '#D97706' : '#22C55E';
              return React.createElement('div', { className: 'flex items-center gap-1.5', title: totalTokens.toLocaleString() + ' / ' + tokenBudget.toLocaleString() + ' tokens (' + pct + '%)' },
                React.createElement('div', { style: { width: 60, height: 4, borderRadius: 2, background: 'rgba(120,120,120,0.15)' } },
                  React.createElement('div', { style: { width: pct + '%', height: '100%', borderRadius: 2, background: barColor, transition: 'width 0.3s ease' } })
                ),
                React.createElement('span', { className: 'text-[9px] font-bold', style: { color: barColor } }, pct + '% budget')
              );
            })()}
          </div>
        </div>
      )}

      {/* ─── Input bar ─── */}
      <div
        className="shrink-0 p-3 relative"
        style={{ borderTop: '1px solid var(--hp-border,#D4A574)', background: 'var(--hp-card,#FFFBF0)' }}
      >
        {/* ── Citation picker dropdown (floats above input bar) ── */}
        {citeMode && hasRAG && useRAG && (
          <div
            className="absolute left-3 right-3 bottom-full mb-1 rounded-lg shadow-2xl z-[9500] flex flex-col"
            style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-accent,#D3A625)', maxHeight: '280px' }}
          >
            {/* ── Picker header ── */}
            <div className="px-3 py-1.5 flex items-center justify-between shrink-0" style={{ borderBottom: '1px solid var(--hp-border,#D4A574)', background: 'rgba(211,166,37,0.06)' }}>
              <div className="flex items-center gap-1.5 min-w-0">
                {citeMode !== 'kind' && (
                  <button
                    type="button"
                    onClick={function () {
                      if (citeMode === 'section') { setCiteMode('source'); setCiteSelectedSource(null); setCiteSectionFilter(''); setCitePickerIdx(0); }
                      else { setCiteMode('kind'); setCiteSelectedKind(null); setCiteSearch(''); setCitePickerIdx(0); }
                    }}
                    className="text-[9px] px-1.5 py-0.5 rounded shrink-0"
                    style={{ background: 'rgba(211,166,37,0.2)', color: 'var(--hp-accent,#D3A625)' }}
                  >{'\u2190'}</button>
                )}
                <span className="text-[10px] font-semibold uppercase tracking-wider truncate" style={{ color: 'var(--hp-accent,#D3A625)' }}>
                  {citeMode === 'kind' ? 'Source type' :
                   citeMode === 'source' ? (KIND_ICONS[citeSelectedKind] || '') + ' ' + (KIND_LABELS[citeSelectedKind] || citeSelectedKind || '') :
                   (KIND_ICONS[citeSelectedSource && citeSelectedSource.sourceKind] || '') + ' ' + ((citeSelectedSource && citeSelectedSource.sourceLabel) || '') +
                   (/^(web_crawl|wiki|potterdb|crawl)$/i.test((citeSelectedSource && citeSelectedSource.sourceKind) || '') ? ' \u2014 pages' : ' \u2014 sections')}
                </span>
              </div>
              <span className="text-[9px] shrink-0 ml-2" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                {citeMode === 'kind' ? '\u2191\u2193 · Tab/\u2192 drill in' :
                 citeMode === 'source' ? ('Enter pin · \u2192 ' + (/^(web_crawl|wiki|potterdb|crawl)$/i.test(citeSelectedKind || '') ? 'pages' : 'sections') + ' · Esc back') :
                 'Enter pin · Esc back'}
              </span>
            </div>

            {/* ── Section mode: inline search + section list ── */}
            {citeMode === 'section' && (
              <div className="px-2 py-1.5 shrink-0" style={{ borderBottom: '1px solid rgba(212,165,116,0.3)' }}>
                <input
                  ref={citeSectionInputRef}
                  type="text"
                  value={citeSectionFilter}
                  onChange={function (e) { setCiteSectionFilter(e.target.value); setCitePickerIdx(0); }}
                  onKeyDown={function (e) {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setCitePickerIdx(function (i) { return Math.min(i + 1, pickerItems.length - 1); }); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); setCitePickerIdx(function (i) { return Math.max(i - 1, 0); }); }
                    else if (e.key === 'Enter') { e.preventDefault(); var it = pickerItems[citePickerIdx]; if (it) selectSection(it); }
                    else if (e.key === 'Escape') { e.preventDefault(); setCiteMode('source'); setCiteSelectedSource(null); setCiteSectionFilter(''); setCitePickerIdx(0); }
                  }}
                  placeholder={
                    (/^(web_crawl|wiki|potterdb|crawl)$/i.test((citeSelectedSource && citeSelectedSource.sourceKind) || '')
                      ? 'Search ' + ((citeSelectedSource && citeSelectedSource._sections && citeSelectedSource._sections.length) || 0) + ' pages...'
                      : 'Filter ' + ((citeSelectedSource && citeSelectedSource._sections && citeSelectedSource._sections.length) || 0) + ' sections...')
                  }
                  className="w-full px-2 py-1 text-xs rounded focus:outline-none"
                  style={{ background: 'var(--hp-surface,#FDF6E3)', border: '1px solid var(--hp-border,#D4A574)', color: 'var(--hp-text,#3B1010)' }}
                />
              </div>
            )}

            {/* ── Scrollable item list ── */}
            <div style={{ overflowY: 'auto', flex: 1 }}>

              {/* Kind mode */}
              {citeMode === 'kind' && (
                pickerItems.length === 0 ? (
                  <div className="px-3 py-2.5 flex items-center justify-between gap-3">
                    <span className="text-[11px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                      {ragSources.length === 0 ? 'Sources still loading — RAG registry takes ~6s.' : 'No types match.'}
                    </span>
                    {ragSources.length === 0 && (
                      <button type="button"
                        className="text-[10px] px-2 py-0.5 rounded shrink-0 font-medium"
                        style={{ background: 'rgba(211,166,37,0.2)', color: 'var(--hp-accent,#D3A625)', border: '1px solid rgba(211,166,37,0.4)' }}
                        onClick={function () { var api = getApi(); if (!api) return; var s = api.ragCustomSources ? api.ragCustomSources() : []; if (s && s.length > 0) setRagSources(s); }}
                      >Refresh</button>
                    )}
                  </div>
                ) : pickerItems.map(function (item, idx) {
                  var icon = KIND_ICONS[item.kind] || KIND_ICONS.default;
                  var isActive = idx === citePickerIdx;
                  return (
                    <button key={item.kind} type="button"
                      className="w-full text-left px-3 py-2 flex items-center gap-3 transition-colors"
                      style={{ background: isActive ? 'rgba(211,166,37,0.12)' : 'transparent', borderTop: idx > 0 ? '1px solid rgba(212,165,116,0.2)' : 'none' }}
                      onMouseEnter={function () { setCitePickerIdx(idx); }}
                      onClick={function () { selectKind(item.kind); }}
                    >
                      <span className="text-base shrink-0">{icon}</span>
                      <span className="flex-1 min-w-0">
                        <span className="text-[12px] font-semibold block" style={{ color: 'var(--hp-text,#3B1010)' }}>{'/' + item.kind}</span>
                        <span className="text-[9px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                          {(KIND_LABELS[item.kind] || 'sources') + ' \u00B7 ' + item.sourceCount + ' source' + (item.sourceCount !== 1 ? 's' : '') + ' \u00B7 ' + item.chunkCount + ' chunks'}
                        </span>
                      </span>
                      <span className="text-[9px] shrink-0" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>{'\u21B5'}</span>
                    </button>
                  );
                })
              )}

              {/* Source mode */}
              {citeMode === 'source' && (
                pickerItems.length === 0 ? (
                  <div className="px-3 py-2 text-[11px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                    {citeSearch ? 'No match for "' + citeSearch + '".' : 'No ' + citeSelectedKind + ' sources loaded.'}
                  </div>
                ) : pickerItems.map(function (item, idx) {
                  var isActive = idx === citePickerIdx;
                  var isWikiLike = /^(web_crawl|wiki|potterdb|crawl)$/i.test(item.sourceKind || '');
                  var canDrill = isWikiLike || (item.chunkCount || 0) > SECTION_DRILL_THRESHOLD;
                  return (
                    <div key={item.sourceId}
                      className="flex items-center transition-colors"
                      style={{ background: isActive ? 'rgba(211,166,37,0.12)' : 'transparent', borderTop: idx > 0 ? '1px solid rgba(212,165,116,0.2)' : 'none' }}
                      onMouseEnter={function () { setCitePickerIdx(idx); }}
                    >
                      {/* Main click: pin whole source */}
                      <button type="button" className="flex-1 min-w-0 text-left px-3 py-2"
                        onClick={function () { selectCitation(item); }}
                      >
                        <span className="text-[12px] font-medium truncate block" style={{ color: 'var(--hp-text,#3B1010)' }}>{item.sourceLabel || item.sourceId}</span>
                        <span className="text-[9px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                          {(item.chunkCount ? item.chunkCount + ' chunks' : '') + (item.registry === 'shared' ? ' \u00B7 shared' : '')}
                          {canDrill ? (isWikiLike ? ' \u00B7 browse pages' : ' \u00B7 has sections') : ''}
                        </span>
                      </button>
                      {/* Drill button: browse sections/pages */}
                      {canDrill && (
                        <button type="button"
                          className="shrink-0 px-2.5 py-2 text-[10px] font-semibold transition-opacity hover:opacity-80"
                          style={{ color: 'var(--hp-accent,#D3A625)', borderLeft: '1px solid rgba(212,165,116,0.3)' }}
                          title={isWikiLike ? 'Browse pages within this wiki' : 'Browse sections within this source'}
                          onClick={function (e) { e.stopPropagation(); enterSectionMode(item); }}
                        >
                          {isWikiLike ? '\u25B6 pages' : '\u25B6 sections'}
                        </button>
                      )}
                    </div>
                  );
                })
              )}

              {/* Section mode */}
              {citeMode === 'section' && (
                pickerItems.length === 0 ? (
                  <div className="px-3 py-2 text-[11px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>No sections found.</div>
                ) : pickerItems.map(function (item, idx) {
                  if (item._type === 'overflow') {
                    return (
                      <div key="__overflow__" className="px-3 py-1.5 text-center text-[10px]" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                        {'+ ' + item.count + ' more \u2014 type to narrow down'}
                      </div>
                    );
                  }
                  var isActive = idx === citePickerIdx;
                  var isPinAll = item._type === 'pin-all';
                  return (
                    <button key={isPinAll ? '__all__' : item.title} type="button"
                      className="w-full text-left px-3 py-2 transition-colors"
                      style={{
                        background: isActive ? 'rgba(211,166,37,0.12)' : isPinAll ? 'rgba(211,166,37,0.04)' : 'transparent',
                        borderTop: idx > 0 ? '1px solid rgba(212,165,116,0.2)' : 'none',
                      }}
                      onMouseEnter={function () { setCitePickerIdx(idx); }}
                      onClick={function () { selectSection(item); }}
                    >
                      {isPinAll ? (
                        <span className="text-[11px] font-semibold" style={{ color: 'var(--hp-accent,#D3A625)' }}>
                          {'\u{1F4CC} Pin entire ' + ((item.source && item.source.sourceLabel) || 'source') + ' (' + ((item.source && item.source.chunkCount) || '') + ' chunks)'}
                        </span>
                      ) : (
                        <span className="text-[11px] truncate block" style={{ color: 'var(--hp-text,#3B1010)' }}>{item.title}</span>
                      )}
                    </button>
                  );
                })
              )}

            </div>
          </div>
        )}

        {/* ── Context files bar ── */}
        {contextFiles.length > 0 && (
          <div className="mb-2">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-[9px] font-bold uppercase tracking-wider" style={{ color: '#6366f1' }}>{'\u{1F4CC}'} Context ({contextFiles.length} file{contextFiles.length > 1 ? 's' : ''})</span>
              <span className="text-[8px] font-mono" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
                {(function () { var total = contextFiles.reduce(function (s, f) { return s + f.charCount; }, 0); return total >= 1000 ? Math.round(total / 1000) + 'K chars' : total + ' chars'; })()}
              </span>
              <button
                type="button"
                onClick={function () { setContextFiles([]); }}
                className="text-[8px] ml-auto opacity-50 hover:opacity-100"
                title="Clear all context files"
              >Clear all</button>
            </div>
            <div className="flex flex-wrap gap-1">
              {contextFiles.map(function (cf) {
                var ext = (cf.name || '').split('.').pop().toLowerCase();
                var icon = EXT_ICONS[ext] || '\u{1F4C4}';
                var sizeLabel = cf.charCount >= 1000 ? Math.round(cf.charCount / 1000) + 'K' : cf.charCount;
                return (
                  <span
                    key={cf.path}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium"
                    style={{ background: 'rgba(99,102,241,0.12)', border: '1px solid rgba(99,102,241,0.35)', color: '#4f46e5' }}
                    title={cf.path + ' (' + cf.charCount + ' chars)' + (cf.truncated ? ' [truncated]' : '')}
                  >
                    <span className="text-[9px]">{icon}</span>
                    <span className="max-w-[140px] truncate">{cf.name}</span>
                    <span className="text-[8px] opacity-60">{sizeLabel}</span>
                    {cf.truncated && <span className="text-[7px] opacity-50" title="File was truncated to fit context window">{'\u2026'}</span>}
                    <button
                      type="button"
                      onClick={function () { removeFileFromContext(cf.path); }}
                      className="ml-0.5 hover:opacity-70 shrink-0"
                      title="Remove from context"
                    >{'\u00D7'}</button>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {/* ── Pinned citation pills ── */}
        {pinnedCitations.length > 0 && (
          <div className="flex flex-wrap gap-1 mb-2">
            {pinnedCitations.map(function (pin) {
              var kind = (pin.sourceKind || '').toLowerCase();
              var icon = KIND_ICONS[kind] || KIND_ICONS.default;
              var label = pin.sectionTitle
                ? (pin.sourceLabel || pin.sourceId) + ' / ' + pin.sectionTitle
                : (pin.sourceLabel || pin.sourceId);
              var pillKey = pin.sourceId + (pin.sectionTitle ? ':' + pin.sectionTitle : '');
              return (
                <span
                  key={pillKey}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium"
                  style={{ background: 'rgba(211,166,37,0.15)', border: '1px solid rgba(211,166,37,0.5)', color: 'var(--hp-text,#3B1010)' }}
                >
                  <span>{icon}</span>
                  <span className="max-w-[200px] truncate">{label}</span>
                  <button
                    type="button"
                    onClick={function () { removeCitation(pin); }}
                    className="ml-0.5 hover:opacity-70 shrink-0"
                    style={{ color: 'var(--hp-muted,#8B6B5B)' }}
                    title="Remove pinned source"
                  >
                    {'\u00D7'}
                  </button>
                </span>
              );
            })}
          </div>
        )}

        {/* ── Image thumbnails ── */}
        {pendingImages.length > 0 && (
          <div className="flex gap-2 mb-2 flex-wrap">
            {pendingImages.map(function (img) {
              return (
                <div key={img.id} className="relative group">
                  <img src={img.dataUrl} alt={img.name} className="h-12 w-auto rounded border" style={{ borderColor: 'var(--hp-border,#D4A574)' }} />
                  <button
                    type="button"
                    onClick={function () { removePendingImage(img.id); }}
                    className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full text-[9px] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                    style={{ background: '#ef4444', color: '#fff' }}
                    title="Remove image"
                  >{'\u2715'}</button>
                  <span className="text-[7px] absolute bottom-0 left-0 px-0.5 rounded-tr" style={{ background: 'rgba(0,0,0,0.5)', color: '#fff' }}>{img.sizeKB}KB</span>
                </div>
              );
            })}
          </div>
        )}

        {/* ── Cursor-style input container ── */}
        <div
          className="rounded-xl"
          style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)', boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}
          onDragOver={function (e) { e.preventDefault(); e.stopPropagation(); }}
          onDrop={function (e) {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer?.files?.length) handleImageFiles(e.dataTransfer.files);
          }}
        >
          <div className="flex gap-2 px-3 py-2">
          <input
            ref={citeInputRef}
            type="text"
            value={chatInput}
            onChange={function (e) {
              var val = e.target.value;
              setChatInput(val);
              if (!hasRAG || !useRAG) return;
              var cursorPos = e.target.selectionStart != null ? e.target.selectionStart : val.length;
              var before = val.slice(0, cursorPos);

              // Stage 2: /kind<space>search — kind must exist in loaded sources (with alias resolution)
              var s2 = before.match(/\/([\w\-._]+)\s+([\w\-._\s]*)$/);
              if (s2) {
                var kindToken = s2[1].toLowerCase();
                var resolvedToken = resolveKindAlias(kindToken);
                var matchedKind = null;
                (ragSources || []).forEach(function (s) {
                  var sk = (s.sourceKind || '').toLowerCase();
                  if (sk === kindToken || sk === resolvedToken) matchedKind = sk;
                });
                if (matchedKind) {
                  setCiteMode('source');
                  setCiteSelectedKind(matchedKind);
                  setCiteSearch((s2[2] || '').trim());
                  setCiteKindFilter('');
                  setCitePickerIdx(0);
                  return;
                }
              }

              // Stage 1: /partialKind (no confirmed space yet)
              var s1 = before.match(/\/([\w\-._]*)$/);
              if (s1) {
                setCiteMode('kind');
                setCiteKindFilter((s1[1] || '').toLowerCase());
                setCiteSelectedKind(null);
                setCiteSearch('');
                setCitePickerIdx(0);
                return;
              }

              // Nothing active
              closeCitePicker();
            }}
            onKeyDown={function (e) {
              if (citeMode) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setCitePickerIdx(function (i) { return Math.min(i + 1, pickerItems.length - 1); }); return; }
                if (e.key === 'ArrowUp')   { e.preventDefault(); setCitePickerIdx(function (i) { return Math.max(i - 1, 0); }); return; }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  var item = pickerItems[citePickerIdx];
                  if (item) {
                    if (item._type === 'kind')    selectKind(item.kind);
                    else if (item._type === 'source') selectCitation(item);
                    else if (item._type === 'section' || item._type === 'pin-all') selectSection(item);
                  }
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  // Stage 3 → back to stage 2; otherwise close fully
                  if (citeMode === 'section') { setCiteMode('source'); setCiteSelectedSource(null); setCiteSectionFilter(''); setCitePickerIdx(0); }
                  else closeCitePicker();
                  return;
                }
                // Tab/→ in kind or source mode: drill in
                if ((e.key === 'Tab' || e.key === 'ArrowRight') && (citeMode === 'kind' || citeMode === 'source')) {
                  e.preventDefault();
                  var di = pickerItems[citePickerIdx];
                  if (di) {
                    if (di._type === 'kind') selectKind(di.kind);
                    else if (di._type === 'source' && (/^(web_crawl|wiki|potterdb|crawl)$/i.test(di.sourceKind || '') || (di.chunkCount || 0) > SECTION_DRILL_THRESHOLD)) enterSectionMode(di);
                  }
                  return;
                }
              }
              if (e.key === 'Tab' && e.shiftKey) {
                e.preventDefault();
                var ta = e.target;
                var start = ta.selectionStart;
                var end = ta.selectionEnd;
                var val = chatInput;
                setChatInput(val.substring(0, start) + '\n' + val.substring(end));
                requestAnimationFrame(function () { ta.selectionStart = ta.selectionEnd = start + 1; });
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (agentRunning && agentInjectRef.current && chatInput.trim()) {
                  agentInjectRef.current(chatInput.trim());
                  setMessages(function (prev) { return prev.concat([{ role: 'user', content: chatInput.trim(), ts: Date.now(), midRun: true }]); });
                  setChatInput('');
                } else {
                  handleSend();
                }
              }
            }}
            onPaste={function (e) {
              var items = e.clipboardData?.items;
              if (!items) return;
              var imageFiles = [];
              for (var i = 0; i < items.length; i++) {
                if (items[i].type.startsWith('image/')) {
                  var f = items[i].getAsFile();
                  if (f) imageFiles.push(f);
                }
              }
              if (imageFiles.length > 0) {
                e.preventDefault();
                handleImageFiles(imageFiles);
              }
            }}
            placeholder={agenticMode
              ? (agentModeType === 'plan' ? 'Describe what you want to build — the agent will explore and plan...'
                : agentModeType === 'debug' ? 'Describe the bug or paste an error — the agent will investigate...'
                : 'Ask the agent to read, write, search files, or run commands...')
              : hasRAG && useRAG ? 'Ask a question... (type /wiki, /potterdb, /confluence, /ue\u2026 to pin a source)' : 'Ask a question...'}
            disabled={sending && !agentRunning}
            className="flex-1 min-w-0 px-1 py-1.5 text-sm focus:outline-none"
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--hp-text,#3B1010)',
            }}
          />
          <input ref={imageInputRef} type="file" accept="image/*" multiple className="hidden" onChange={function (e) { if (e.target.files?.length) { handleImageFiles(e.target.files); e.target.value = ''; } }} />
          {agentRunning ? (
            <button
              type="button"
              title="Stop agent"
              onClick={function () { if (agentAbortRef.current) agentAbortRef.current(); }}
              className="shrink-0 flex items-center justify-center rounded-lg"
              style={{ width: 36, height: 36, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)' }}
            ><svg width="14" height="14" viewBox="0 0 14 14"><rect x="2" y="2" width="10" height="10" rx="2" fill="#ef4444" /></svg></button>
          ) : (
            <button onClick={handleSend} disabled={sending || (!chatInput.trim() && pinnedCitations.length === 0 && pendingImages.length === 0)}
              className="shrink-0 px-3.5 py-1.5 text-sm font-semibold rounded-lg transition-opacity disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: 'var(--hp-accent,#D3A625)', color: '#fff' }}
            >
              {sending ? '...' : '\u2191'}
            </button>
          )}
          </div>
          {/* ── Footer row: attach, model, mode pills ── */}
          <div className="flex items-center gap-1.5 px-3 py-1.5" style={{ borderTop: '1px solid rgba(0,0,0,0.06)' }}>
            <button
              type="button"
              onClick={function () { if (imageInputRef.current) imageInputRef.current.click(); }}
              disabled={sending || pendingImages.length >= MAX_IMAGES_PER_MSG}
              className="text-xs px-1.5 py-0.5 rounded transition-opacity disabled:opacity-30"
              style={{ color: 'var(--hp-muted,#8B6B5B)' }}
              title={'Attach image ' + pendingImages.length + '/' + MAX_IMAGES_PER_MSG}
            >{'\u{1F4F7}'}</button>
            <ModelSelectorDropdown config={config} onSelect={function (modelId) { updateConfig({ model: modelId }); }} />
            <ImageModelSelector config={config} onSelect={function (modelId) { updateConfig({ imageModel: modelId }); }} />
            <div className="flex-1" />
            {agenticMode && (
              <div className="flex gap-0.5 rounded-md overflow-hidden" style={{ border: '1px solid rgba(0,0,0,0.08)' }}>
                {[{ id: 'chat', label: 'Chat', icon: '\u{1F4AC}' }, { id: 'agent', label: 'Agent', icon: '\u{1F916}' }, { id: 'plan', label: 'Plan', icon: '\u{1F4CB}' }, { id: 'debug', label: 'Debug', icon: '\u{1F41E}' }].map(function (m) {
                  var isActive = agentModeType === m.id;
                  return (
                    <button key={m.id} type="button" onClick={function () { setAgentModeType(m.id); }}
                      className="text-[10px] px-2 py-0.5 transition-colors"
                      style={isActive
                        ? { background: (m.id === 'plan' ? '#0EA5E9' : m.id === 'debug' ? '#EF4444' : m.id === 'agent' ? '#D97706' : '#6366f1') + '18', color: m.id === 'plan' ? '#0EA5E9' : m.id === 'debug' ? '#EF4444' : m.id === 'agent' ? '#D97706' : '#6366f1', fontWeight: 600 }
                        : { color: 'var(--hp-muted,#8B6B5B)' }
                      }
                    >{m.icon} {m.label}</button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-start gap-4 mt-2 flex-wrap">
          {hasRAG && useRAG && (
            <label className="flex items-start gap-1.5 cursor-pointer select-none group">
              <input type="checkbox" checked={config.extendedMode || false} onChange={e => updateConfig({ extendedMode: e.target.checked })} className="w-3.5 h-3.5 rounded mt-0.5 shrink-0" style={{ accentColor: 'var(--hp-accent,#D3A625)' }} />
              <div>
                <span className="text-[10px] font-medium block" style={{ color: config.extendedMode ? 'var(--hp-accent,#D3A625)' : 'var(--hp-muted,#8B6B5B)' }}>Extended Search</span>
                <span className="text-[9px] leading-tight block" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Wider rings, deeper retrieval</span>
              </div>
            </label>
          )}
          {hasRAG && useRAG && (
            <label className="flex items-start gap-1.5 cursor-pointer select-none group">
              <input type="checkbox" checked={config.deepDiveMode || false} onChange={e => updateConfig({ deepDiveMode: e.target.checked })} className="w-3.5 h-3.5 rounded mt-0.5 shrink-0" style={{ accentColor: 'var(--hp-accent,#D3A625)' }} />
              <div>
                <span className="text-[10px] font-medium block" style={{ color: config.deepDiveMode ? 'var(--hp-accent,#D3A625)' : 'var(--hp-muted,#8B6B5B)' }}>Deep Dive</span>
                <span className="text-[9px] leading-tight block" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Multi-round exhaustive search</span>
              </div>
            </label>
          )}
          {hasRAG && useRAG && (
            <label className="flex items-start gap-1.5 cursor-pointer select-none group">
              <input type="checkbox" checked={config.recursiveRetrieval || false} onChange={e => updateConfig({ recursiveRetrieval: e.target.checked })} className="w-3.5 h-3.5 rounded mt-0.5 shrink-0" style={{ accentColor: 'var(--hp-accent,#D3A625)' }} />
              <div>
                <span className="text-[10px] font-medium block" style={{ color: config.recursiveRetrieval ? 'var(--hp-accent,#D3A625)' : 'var(--hp-muted,#8B6B5B)' }}>Recursive</span>
                <span className="text-[9px] leading-tight block" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>Gap-fill second pass · steep cost</span>
              </div>
            </label>
          )}
          <span className="text-[10px] truncate self-center ml-auto" style={{ color: 'var(--hp-muted,#8B6B5B)' }}>
            {(config.provider || 'luna') + ' \u00B7 ' + (config.model || '')}
            {agenticMode && (function () {
              var _mc = { agent: { icon: '\u26A1', label: 'Agent', color: '#D97706' }, plan: { icon: '\u{1F4DD}', label: 'Plan', color: '#0EA5E9' }, debug: { icon: '\u{1F41E}', label: 'Debug', color: '#EF4444' } };
              var _m = _mc[agentModeType] || _mc.agent;
              return React.createElement('span', { className: 'text-[9px] font-bold ml-1', style: { color: _m.color } }, _m.icon + ' ' + _m.label);
            })()}
          </span>
        </div>
      </div>
        </div>{/* end chat column */}

        {/* ─── File preview panel (right) ─── */}
        {agenticMode && previewFile && (
          <div className="shrink-0" style={{ width: '340px', minWidth: '260px', maxWidth: '420px' }}>
            <FilePreviewPanel
              file={previewFile}
              onClose={function () { setPreviewFile(null); }}
              onAddToContext={addFileToContext}
              isInContext={contextFiles.some(function (f) { return f.path === previewFile?.path; })}
            />
          </div>
        )}
      </div>{/* end workspace body flex-row */}
      {pendingConfirmation && (
        <AgentConfirmDialog pending={pendingConfirmation} onResolve={function (approved) { if (pendingConfirmation && pendingConfirmation.resolve) pendingConfirmation.resolve(approved); }} />
      )}
      {showBudgetWarning && (
        <div className="fixed inset-0 z-[9500] flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)' }}>
          <div className="rounded-xl p-5 max-w-md w-full shadow-xl" style={{ background: 'var(--hp-card,#FFFBF0)', border: '1px solid var(--hp-border,#D4A574)' }}>
            <h3 className="text-sm font-bold mb-2" style={{ color: '#D97706' }}>{'\u26A0'} Token Budget Warning</h3>
            <p className="text-xs mb-3" style={{ color: 'var(--hp-text,#3B1010)' }}>
              Estimated: ~{(showBudgetWarning.estimate.total || 0).toLocaleString()} tokens | Remaining budget: {(showBudgetWarning.budget || 0).toLocaleString()} tokens
              {showBudgetWarning.sessionUsed > 0 && React.createElement('span', { className: 'block mt-0.5', style: { color: '#D97706' } }, 'Session usage so far: ' + (showBudgetWarning.sessionUsed || 0).toLocaleString() + ' / ' + tokenBudget.toLocaleString() + ' tokens')}
            </p>
            <div className="flex flex-col gap-1.5 mb-3">
              <button type="button" className="text-xs px-3 py-1.5 rounded" style={{ background: 'rgba(217,119,6,0.1)', color: '#D97706', border: '1px solid rgba(217,119,6,0.3)' }}
                onClick={function () { showBudgetWarning.resolve(true); }}>Proceed anyway</button>
              <button type="button" className="text-xs px-3 py-1.5 rounded" style={{ background: 'rgba(99,102,241,0.1)', color: '#6366f1', border: '1px solid rgba(99,102,241,0.3)' }}
                onClick={function () {
                  setMessages(function (prev) { return prev.slice(-6); });
                  showBudgetWarning.resolve(true);
                }}>Reduce context (keep last 6 messages)</button>
              <button type="button" className="text-xs px-3 py-1.5 rounded" style={{ background: 'rgba(120,120,120,0.06)', color: 'var(--hp-muted,#8B6B5B)', border: '1px solid rgba(120,120,120,0.15)' }}
                onClick={function () { showBudgetWarning.resolve(false); }}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {showAgentEditor && (
        <AgentEditorModal
          customAgents={customAgents}
          onSave={function (updated) { setCustomAgents(updated); }}
          onClose={function () { setShowAgentEditor(false); }}
        />
      )}
    </div>
  );
}
