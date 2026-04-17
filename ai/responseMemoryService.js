/**
 * AI response memory: disk-backed cache with Jaccard + BM25-ish matching and
 * staleness checks via fresh ragSearch + per-chunk text hashes.
 */

var MAX_ENTRIES = 200;
var JACCARD_MIN = 0.6;
var BM25_K1 = 1.2;
var BM25_B = 0.75;

var STOP = new Set(
  ('the a an and or but if in on at to for of as by with from is are was were be been being it its this that these those ' +
    'what which who how when where why can could should would will do does did has have had not no yes we you they he she ' +
    'about into than then also just only same such both each few more most other some such than very').split(/\s+/),
);

export function normalizeQueryForMatch(q) {
  return tokenize(q)
    .filter(function (t) {
      return !STOP.has(t);
    })
    .join(' ');
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function stem(t) {
  if (t.length <= 2) return t;
  return t.replace(/ies$/, 'y').replace(/ing$/, '').replace(/s$/, '');
}

function tokenSet(text) {
  var raw = tokenize(text);
  var out = new Set();
  for (var i = 0; i < raw.length; i++) {
    out.add(stem(raw[i]));
  }
  return out;
}

export function jaccardSimilarity(a, b) {
  var A = typeof a === 'string' ? tokenSet(a) : a;
  var B = typeof b === 'string' ? tokenSet(b) : b;
  if (A.size === 0 && B.size === 0) return 1;
  if (A.size === 0 || B.size === 0) return 0;
  var inter = 0;
  A.forEach(function (x) {
    if (B.has(x)) inter += 1;
  });
  var union = A.size + B.size - inter;
  return union ? inter / union : 0;
}

function avgDocLen(docs) {
  if (!docs.length) return 1;
  var s = 0;
  for (var i = 0; i < docs.length; i++) s += docs[i].length;
  return s / docs.length;
}

/** Tiny BM25-style score: query vs one document (single-doc corpus). */
export function bm25Score(query, doc) {
  var qTerms = tokenize(query).map(stem);
  var docTerms = tokenize(doc).map(stem);
  if (!qTerms.length || !docTerms.length) return 0;
  var tf = {};
  for (var i = 0; i < docTerms.length; i++) {
    var t = docTerms[i];
    tf[t] = (tf[t] || 0) + 1;
  }
  var dl = docTerms.length;
  var avgdl = dl || 1;
  var score = 0;
  var seen = {};
  for (var j = 0; j < qTerms.length; j++) {
    var qt = qTerms[j];
    if (seen[qt]) continue;
    seen[qt] = 1;
    var f = tf[qt] || 0;
    if (!f) continue;
    var denom = f + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl);
    score += ((f * (BM25_K1 + 1)) / denom) * 0.5;
  }
  return score;
}

export async function sha256Hex(s) {
  try {
    var buf = new TextEncoder().encode(String(s || ''));
    var hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash))
      .map(function (b) {
        return b.toString(16).padStart(2, '0');
      })
      .join('');
  } catch (e) {
    var h = 0;
    var str = String(s || '');
    for (var i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
    return 'h' + (h >>> 0).toString(16);
  }
}

export async function loadMemoryStore(api) {
  var read = api && api.aiResponseMemoryRead;
  if (typeof read !== 'function') return { version: 1, entries: [] };
  var res = await read();
  if (!res || !res.ok || !res.data) return { version: 1, entries: [] };
  var data = res.data;
  if (!Array.isArray(data.entries)) data.entries = [];
  return data;
}

export async function saveMemoryStore(api, store) {
  var write = api && api.aiResponseMemoryWrite;
  if (typeof write !== 'function') return false;
  var res = await write(store);
  return !!(res && res.ok);
}

function lruEvict(entries) {
  while (entries.length > MAX_ENTRIES) {
    var worst = 0;
    var worstT = Infinity;
    for (var i = 0; i < entries.length; i++) {
      var t = entries[i].lastValidated || entries[i].savedAt || 0;
      if (t < worstT) {
        worstT = t;
        worst = i;
      }
    }
    entries.splice(worst, 1);
  }
}

export async function upsertMemoryEntry(api, entry) {
  var store = await loadMemoryStore(api);
  var list = store.entries || [];
  var norm = normalizeQueryForMatch(entry.query);
  var replaced = false;
  for (var i = 0; i < list.length; i++) {
    if (
      list[i].agentId === entry.agentId &&
      normalizeQueryForMatch(list[i].query) === norm
    ) {
      list[i] = Object.assign({}, list[i], entry, { id: list[i].id });
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    if (!entry.id) entry.id = safeUuid();
    list.push(entry);
  }
  store.entries = list;
  lruEvict(store.entries);
  await saveMemoryStore(api, store);
  return entry.id;
}

function safeUuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'm' + Date.now() + '-' + Math.random().toString(36).slice(2, 11);
}

export async function evictMemoryEntry(api, id) {
  if (!id) return false;
  var store = await loadMemoryStore(api);
  var list = (store.entries || []).filter(function (e) {
    return e.id !== id;
  });
  if (list.length === store.entries.length) return false;
  store.entries = list;
  await saveMemoryStore(api, store);
  return true;
}

export function findBestMemoryEntry(entries, userQuery, agentId, extendedMode) {
  if (!entries || !entries.length || !String(userQuery || '').trim()) return null;
  var q = String(userQuery).trim();
  var qNorm = normalizeQueryForMatch(q);
  var qStemSet = tokenSet(qNorm);
  var best = null;
  var bestScore = -1;
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (String(agentId || '').trim() && String(e.agentId || '') !== String(agentId)) continue;
    if (e.extendedMode !== undefined && !!e.extendedMode !== !!extendedMode) continue;
    var jac = jaccardSimilarity(qStemSet, tokenSet(e.queryNormalized || ''));
    if (jac < JACCARD_MIN) continue;
    var b = bm25Score(q, e.queryNormalized || e.query || '');
    var combined = jac * 2 + b;
    if (combined > bestScore) {
      bestScore = combined;
      best = e;
    }
  }
  return best;
}

export function buildSourceRecordsFromRag(ragResults) {
  if (!ragResults || !ragResults.length) return [];
  var out = [];
  for (var i = 0; i < ragResults.length; i++) {
    var r = ragResults[i];
    out.push({
      chunkId: r.id,
      sourceId: r.sourceId || '',
      title: r.title || '',
      sourceKind: r.sourceKind || 'custom',
      taxonomy: r.taxonomy || null,
      relevance: typeof r.relevance === 'number' ? r.relevance : r.similarity || 0,
      textHash: null,
    });
  }
  return out;
}

export async function attachTextHashes(sourceRecords, ragResults) {
  var byId = {};
  for (var j = 0; j < ragResults.length; j++) {
    byId[ragResults[j].id] = ragResults[j];
  }
  for (var i = 0; i < sourceRecords.length; i++) {
    var s = sourceRecords[i];
    var rr = byId[s.chunkId];
    var text = rr && rr.text != null ? String(rr.text) : '';
    s.textHash = await sha256Hex(text);
  }
  return sourceRecords;
}

/**
 * Re-run RAG for the same query; verify each cached chunk still appears with same text hash.
 */
export async function validateMemoryStaleness(api, entry, userQuery, selectedAgent) {
  if (!api || typeof api.ragSearch !== 'function') {
    return { fresh: false, reason: 'no_rag', results: [] };
  }
  var topK = Math.max(15, (entry.sources && entry.sources.length) || 0, 10);
  var ragResult = await api.ragSearch({
    query: userQuery,
    topK: topK,
    maxRing: 2,
    agentId: selectedAgent || undefined,
  });
  if (!ragResult || !ragResult.ok || !ragResult.results || !ragResult.results.length) {
    return { fresh: false, reason: 'rag_empty', results: [] };
  }
  var map = {};
  for (var i = 0; i < ragResult.results.length; i++) {
    map[ragResult.results[i].id] = ragResult.results[i];
  }
  var sources = entry.sources || [];
  if (!sources.length) return { fresh: true, reason: 'no_sources', results: ragResult.results };

  var anyMissing = false;
  var anyHashMismatch = false;
  for (var k = 0; k < sources.length; k++) {
    var c = sources[k].chunkId;
    var row = map[c];
    if (!row) {
      anyMissing = true;
      break;
    }
    var hh = await sha256Hex(String(row.text || ''));
    if (hh !== sources[k].textHash) anyHashMismatch = true;
  }
  if (!anyMissing && !anyHashMismatch) return { fresh: true, reason: 'hashes_ok', results: ragResult.results };

  var cachedIds = new Set(sources.map(function (s) { return s.chunkId; }));
  var inter = 0;
  for (var f = 0; f < ragResult.results.length; f++) {
    if (cachedIds.has(ragResult.results[f].id)) inter += 1;
  }
  var overlapRatio = cachedIds.size ? inter / cachedIds.size : 0;
  if (overlapRatio >= 0.5) {
    return { fresh: true, reason: 'overlap_revalidate', results: ragResult.results, overlapRatio: overlapRatio };
  }
  return { fresh: false, reason: anyMissing ? 'chunk_missing' : 'stale', results: ragResult.results };
}

export async function bumpHitCount(api, entryId) {
  var store = await loadMemoryStore(api);
  for (var i = 0; i < store.entries.length; i++) {
    if (store.entries[i].id === entryId) {
      store.entries[i].hitCount = (store.entries[i].hitCount || 0) + 1;
      store.entries[i].lastValidated = Date.now();
      await saveMemoryStore(api, store);
      return;
    }
  }
}

export function isConversationalFollowUpQuery(q) {
  var s = String(q || '').trim();
  if (!s) return false;
  return /^(what about|can you also|can you explain|that's not|that is not|no,|no\s|wrong|actually|instead|follow[- ]?up|clarify|more detail|not what|doesn't help|does not help)/i.test(
    s,
  );
}
