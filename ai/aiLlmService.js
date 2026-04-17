/* =========================================================================
 *  AI LLM Service — Marketplace Extension Service Module
 *  Multi-format LLM client (Ollama + OpenAI), cost estimation,
 *  extended RAG mode, connection management, presets.
 * ========================================================================= */

var AI_CONFIG_KEY = 'producerTrackerAiConfig';

var claudeOAuth = require('./claudeOAuth');

var DEFAULT_CONFIG = {
  provider: 'ollama',
  apiUrl: 'http://localhost:11434/api/chat',
  model: 'llama3.2',
  temperature: 0.3,
  apiKey: '',
  format: 'ollama',
  topK: 5,
  minRelevance: 0.10,
  extendedMode: false,
  maxTokenBudget: 0,
};

var LUNA_MODELS = [
  { id: 'gpt-5-chat-latest', label: 'GPT-5', desc: 'Latest GPT-5' },
  { id: 'gpt-5.1-chat-latest', label: 'GPT-5.1', desc: 'GPT-5.1' },
  { id: 'gpt-5.2-chat-latest', label: 'GPT-5.2', desc: 'GPT-5.2' },
  { id: 'gpt-4o', label: 'GPT-4o', desc: 'Fast and capable' },
  { id: 'gpt-4o-mini', label: 'GPT-4o Mini', desc: 'Fast and cheap' },
  { id: 'gpt-4.1', label: 'GPT-4.1', desc: 'Balanced' },
  { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini', desc: 'Light' },
  { id: 'gpt-4.1-nano', label: 'GPT-4.1 Nano', desc: 'Fastest' },
  { id: 'claude-3.5-sonnet', label: 'Claude 3.5 Sonnet', desc: 'Anthropic' },
  { id: 'claude-3-opus', label: 'Claude 3 Opus', desc: 'Anthropic premium' },
];

var PRESETS = {
  ollama: { apiUrl: 'http://localhost:11434/api/chat', model: 'llama3.2', format: 'ollama', provider: 'ollama' },
  luna: { apiUrl: '/proxy/luna/api/chat/completions', model: 'gpt-5-chat-latest', format: 'openai', provider: 'luna' },
  openai: { apiUrl: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o', format: 'openai', provider: 'openai' },
  claude: { apiUrl: 'https://api.anthropic.com/v1/messages', model: 'claude-sonnet-4-5', format: 'anthropic', provider: 'claude' },
  custom: { provider: 'custom' },
};

var CLAUDE_MODELS = [
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'claude-opus-4',
  'claude-sonnet-4',
  'claude-3-7-sonnet-latest',
  'claude-3-5-sonnet-latest',
  'claude-3-5-haiku-latest',
];

var ANTHROPIC_API_VERSION = '2023-06-01';
var ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';

// === ANTHROPIC FORMAT ==========================================================
// Anthropic /v1/messages differs from OpenAI:
//   - `system` is a top-level string (not a message in the array)
//   - messages[] only has user / assistant roles
//   - assistant content can be string or [{type:'text', text:...}]
//   - response: { content: [{type:'text', text:...}], usage: {input_tokens, output_tokens} }

function openaiMessagesToAnthropic(messages) {
  var system = '';
  var out = [];
  if (!Array.isArray(messages)) return { system: '', messages: [] };
  for (var i = 0; i < messages.length; i++) {
    var m = messages[i];
    if (!m || !m.role) continue;
    var content = m.content;
    if (m.role === 'system') {
      var sysText = (typeof content === 'string') ? content
        : Array.isArray(content) ? content.map(function (p) { return p && p.text ? p.text : ''; }).join('\n') : '';
      system = system ? (system + '\n\n' + sysText) : sysText;
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    // Anthropic accepts string content or array of typed parts.
    if (typeof content === 'string') {
      out.push({ role: m.role, content: content });
    } else if (Array.isArray(content)) {
      var parts = [];
      for (var j = 0; j < content.length; j++) {
        var part = content[j];
        if (!part) continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && part.image_url && part.image_url.url) {
          var dataUrl = part.image_url.url;
          var match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
          if (match) {
            parts.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
          } else {
            parts.push({ type: 'image', source: { type: 'url', url: dataUrl } });
          }
        }
      }
      if (parts.length === 0) parts.push({ type: 'text', text: '' });
      out.push({ role: m.role, content: parts });
    } else {
      out.push({ role: m.role, content: '' });
    }
  }
  // Anthropic requires the first message to be from user. Drop leading assistant turns.
  while (out.length > 0 && out[0].role !== 'user') out.shift();
  return { system: system, messages: out };
}

function anthropicResponseToContent(data) {
  if (!data || !Array.isArray(data.content)) return '';
  var pieces = [];
  for (var i = 0; i < data.content.length; i++) {
    var c = data.content[i];
    if (c && c.type === 'text' && typeof c.text === 'string') pieces.push(c.text);
  }
  return pieces.join('\n');
}

function anthropicUsageToOpenAI(usage) {
  if (!usage) return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  var p = usage.input_tokens || 0;
  var c = usage.output_tokens || 0;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

async function getAnthropicHeaders() {
  var tok = await claudeOAuth.getValidAccessToken();
  if (!tok || !tok.ok) {
    var err = new Error((tok && tok.error) || 'Not signed in to Claude. Open AI Settings → Claude → Sign in.');
    err._claudeAuthMissing = true;
    throw err;
  }
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Authorization': 'Bearer ' + tok.accessToken,
    'anthropic-version': ANTHROPIC_API_VERSION,
    'anthropic-beta': ANTHROPIC_OAUTH_BETA,
  };
}

async function callAnthropic(cfg, openaiMessages, extra) {
  var converted = openaiMessagesToAnthropic(openaiMessages);
  var maxTokens = (extra && extra.max_tokens) || cfg.maxOutputTokens || 4096;
  var payload = {
    model: cfg.model || 'claude-sonnet-4-5',
    max_tokens: maxTokens,
    messages: converted.messages,
  };
  if (converted.system) payload.system = converted.system;
  if (cfg.temperature != null) payload.temperature = cfg.temperature;

  var url = cfg.apiUrl || 'https://api.anthropic.com/v1/messages';
  var headers;
  try {
    headers = await getAnthropicHeaders();
  } catch (e) {
    return { ok: false, error: e.message || 'Claude auth failed', _claudeAuthMissing: !!e._claudeAuthMissing };
  }
  console.log('[AI:Anthropic] POST ' + url + ' model=' + payload.model + ' max_tokens=' + maxTokens + ' messages=' + payload.messages.length);
  var startTime = Date.now();
  return httpRequest(url, 'POST', headers, JSON.stringify(payload)).then(function (res) {
    var elapsed = Date.now() - startTime;
    if (!res.ok) {
      var preview = (res.body || '').slice(0, 400);
      console.warn('[AI:Anthropic] Error ' + res.status + ': ' + preview);
      return { ok: false, error: 'Anthropic API ' + res.status + ': ' + preview };
    }
    try {
      var data = JSON.parse(res.body);
      var content = anthropicResponseToContent(data);
      var usage = anthropicUsageToOpenAI(data.usage);
      return {
        ok: true,
        content: content,
        response: content,
        usage: usage,
        elapsed: elapsed,
        model: data.model || payload.model,
      };
    } catch (e) {
      return { ok: false, error: 'Failed to parse Anthropic response: ' + e.message };
    }
  }).catch(function (err) {
    return { ok: false, error: err.message || 'Anthropic call failed' };
  });
}

// === CONFIG ====================================================================

var _config = null;

function loadConfig() {
  if (_config) return _config;
  try {
    var raw = localStorage.getItem(AI_CONFIG_KEY);
    if (raw) _config = Object.assign({}, DEFAULT_CONFIG, JSON.parse(raw));
    else _config = Object.assign({}, DEFAULT_CONFIG);
  } catch (e) {
    _config = Object.assign({}, DEFAULT_CONFIG);
  }
  return _config;
}

function saveConfig(partial) {
  _config = Object.assign(loadConfig(), partial);
  try { localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(_config)); } catch (e) {}
  return _config;
}

// === TAURI HTTP BRIDGE =========================================================

function callTauri(cmd, args) {
  if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    return window.__TAURI__.core.invoke(cmd, args || {});
  }
  if (window.__TAURI__ && window.__TAURI__.invoke) {
    return window.__TAURI__.invoke(cmd, args || {});
  }
  return null;
}

function httpViaFetch(url, method, headers, body) {
  return fetch(url, { method: method, headers: headers, body: body }).then(function (res) {
    return res.text().then(function (text) {
      return { ok: res.ok, status: res.status, body: text };
    });
  });
}

function httpViaTauri(url, method, headers, body) {
  return callTauri('http_request', { url: url, method: method, headers: headers, body: body })
    .then(function (res) { return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.body || '' }; });
}

function httpRequest(url, method, headers, body) {
  var isLocal = url.indexOf('localhost') !== -1 || url.indexOf('127.0.0.1') !== -1 || url.startsWith('/');
  if (isLocal) return httpViaFetch(url, method, headers, body);
  var tauriResult = callTauri('http_request', { url: url, method: method, headers: headers, body: body });
  if (tauriResult) return tauriResult.then(function (res) { return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.body || '' }; });
  return httpViaFetch(url, method, headers, body);
}

// === LLM CLIENT ================================================================

function callLLM(config, systemPrompt, userMessage, onLog) {
  var apiUrl = config.apiUrl || loadConfig().apiUrl;
  var model = config.model || loadConfig().model;
  var temperature = config.temperature != null ? config.temperature : loadConfig().temperature;
  var apiKey = config.apiKey || loadConfig().apiKey;
  var format = config.format || loadConfig().format;
  var isOpenAI = format === 'openai';
  var isAnthropic = format === 'anthropic';

  var messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];

  if (isAnthropic) {
    if (onLog) onLog('api', 'LLM API REQUEST', formatRequestLog(apiUrl, model, temperature, false, true, systemPrompt, userMessage));
    return callAnthropic(Object.assign({}, loadConfig(), config), messages, null).then(function (res) {
      if (onLog) {
        if (res.ok) {
          var meta = ['Format: Anthropic', 'Model: ' + (res.model || model), 'Time: ' + res.elapsed + 'ms'];
          if (res.usage) meta.push('Tokens: ' + (res.usage.total_tokens || 0));
          onLog('response', 'LLM RESPONSE', meta.join('  |  ') + '\n\n' + (res.content || ''));
        } else {
          onLog('error', 'LLM API FAILED', res.error || 'unknown');
        }
      }
      return res;
    });
  }

  var requestBody = isOpenAI
    ? JSON.stringify({ model: model, messages: messages, stream: false })
    : JSON.stringify({ model: model, messages: messages, stream: false, options: { temperature: temperature } });

  var headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  if (onLog) onLog('api', 'LLM API REQUEST', formatRequestLog(apiUrl, model, temperature, isOpenAI, !!apiKey, systemPrompt, userMessage));

  var startTime = Date.now();

  return httpRequest(apiUrl, 'POST', headers, requestBody).then(function (res) {
    var elapsed = Date.now() - startTime;
    if (!res.ok) {
      if (onLog) onLog('error', 'LLM API ERROR (' + res.status + ')', (res.body || '').slice(0, 1000));
      throw new Error('LLM API returned ' + res.status + ': ' + (res.body || '').slice(0, 200));
    }

    var data = JSON.parse(res.body);

    var content = isOpenAI
      ? (data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : JSON.stringify(data))
      : (data.message ? data.message.content : (data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : JSON.stringify(data)));

    var usage = {
      prompt_tokens: isOpenAI ? (data.usage ? data.usage.prompt_tokens || 0 : 0) : 0,
      completion_tokens: isOpenAI ? (data.usage ? data.usage.completion_tokens || 0 : 0) : (data.eval_count || 0),
      total_tokens: isOpenAI ? (data.usage ? data.usage.total_tokens || 0 : 0) : (data.eval_count || 0),
    };

    if (onLog) {
      var meta = ['Status: ' + res.status + ' OK', 'Time: ' + elapsed + 'ms'];
      if (isOpenAI && data.usage) {
        meta.push('Prompt tokens: ' + data.usage.prompt_tokens);
        meta.push('Completion tokens: ' + data.usage.completion_tokens);
        meta.push('Total tokens: ' + data.usage.total_tokens);
      }
      if (!isOpenAI && data.eval_count) meta.push('Tokens: ' + data.eval_count);
      if (data.model) meta.push('Model: ' + data.model);
      onLog('response', 'LLM RESPONSE (' + elapsed + 'ms)', meta.join('  |  ') + '\n\n' + content);
    }

    return { ok: true, content: content, usage: usage, elapsed: elapsed, model: data.model || model };
  }).catch(function (err) {
    if (onLog && !err.message.startsWith('LLM API returned')) onLog('error', 'LLM API FAILED', err.message);
    return { ok: false, error: err.message };
  });
}

function resolveApiUrl(cfg, requireAbsolute) {
  var url = cfg.apiUrl || '';
  var proxyBase = (cfg.proxyBaseUrl || '').replace(/\/+$/, '');
  if (url.startsWith('/') && proxyBase && requireAbsolute) return proxyBase + url;
  return url;
}

function chatWithMessages(messages, config, extra) {
  var cfg = config || loadConfig();
  var apiUrl = cfg.apiUrl;
  var model = cfg.model;
  var apiKey = cfg.apiKey;
  var format = cfg.format;
  var temperature = cfg.temperature;
  var isOpenAI = format === 'openai';
  var isAnthropic = format === 'anthropic';

  if (isAnthropic) {
    return callAnthropic(cfg, messages, extra);
  }

  var payload = isOpenAI
    ? { model: model, messages: messages, stream: false }
    : { model: model, messages: messages, stream: false, options: { temperature: temperature } };
  if (extra && Array.isArray(extra.tools) && extra.tools.length > 0) {
    payload.tools = extra.tools;
    payload.tool_choice = extra.tool_choice || 'auto';
  }
  var requestBody = JSON.stringify(payload);

  var headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  return httpRequest(apiUrl, 'POST', headers, requestBody).then(function (res) {
    if (!res.ok) return { ok: false, error: 'API returned ' + res.status + ': ' + (res.body || '').slice(0, 200) };
    var data = JSON.parse(res.body);
    var content = isOpenAI
      ? (data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '')
      : (data.message ? data.message.content : (data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : ''));
    var usage = {
      prompt_tokens: isOpenAI && data.usage ? data.usage.prompt_tokens || 0 : 0,
      completion_tokens: isOpenAI && data.usage ? data.usage.completion_tokens || 0 : (data.eval_count || 0),
      total_tokens: isOpenAI && data.usage ? data.usage.total_tokens || 0 : (data.eval_count || 0),
    };
    var out = { ok: true, response: content, content: content, usage: usage, model: data.model || model };
    var choiceMsg = isOpenAI && data.choices && data.choices[0] ? data.choices[0].message : null;
    if (choiceMsg && Array.isArray(choiceMsg.tool_calls) && choiceMsg.tool_calls.length > 0) {
      out._raw = data;
    }
    return out;
  }).catch(function (err) {
    return { ok: false, error: err.message || 'Chat failed' };
  });
}

function testConnection(config) {
  var cfg = config || loadConfig();
  var isAnthropic = cfg.format === 'anthropic';

  if (isAnthropic) {
    var anthMessages = [{ role: 'user', content: 'Reply with just the word "connected".' }];
    return callAnthropic(cfg, anthMessages, { max_tokens: 32 }).then(function (res) {
      if (!res.ok) return { ok: false, error: res.error || 'Connection failed', _claudeAuthMissing: !!res._claudeAuthMissing };
      return { ok: true, reply: (res.content || 'OK').slice(0, 100), model: res.model || cfg.model };
    });
  }

  var isOpenAI = cfg.format === 'openai';
  var body = isOpenAI
    ? JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'Reply with just the word "connected".' }], stream: false, max_tokens: 10 })
    : JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'Reply with just the word "connected".' }], stream: false, options: { temperature: 0 } });

  var headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;

  return httpRequest(cfg.apiUrl, 'POST', headers, body).then(function (res) {
    if (!res.ok) throw new Error(res.status + ': ' + (res.body || '').slice(0, 200));
    var data = JSON.parse(res.body);
    var reply = isOpenAI
      ? (data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : 'OK')
      : (data.message ? data.message.content : 'OK');
    return { ok: true, reply: reply.slice(0, 100), model: data.model || cfg.model };
  }).catch(function (err) {
    return { ok: false, error: err.message || 'Connection failed' };
  });
}

function checkOllama() {
  return httpViaFetch('http://localhost:11434/api/tags', 'GET', {}, null).then(function (res) {
    if (!res.ok) return { ok: false, error: 'Ollama returned ' + res.status };
    var data = JSON.parse(res.body);
    var allModels = (data.models || []).map(function (m) { return m.name; });
    var chatModels = allModels.filter(function (n) { return n.indexOf('embed') === -1; });
    return { ok: true, models: chatModels.length > 0 ? chatModels : allModels, provider: 'ollama' };
  }).catch(function () {
    return { ok: false, error: 'Ollama is not running' };
  });
}

// === COST ESTIMATOR ============================================================

var PRICING = {
  'gpt-5-chat-latest':   { input: 3.00,  output: 12.00 },
  'gpt-5.1-chat-latest': { input: 3.00,  output: 12.00 },
  'gpt-5.2-chat-latest': { input: 3.00,  output: 12.00 },
  'gpt-4o':              { input: 2.50,  output: 10.00 },
  'gpt-4o-mini':         { input: 0.15,  output: 0.60 },
  'gpt-4.1':             { input: 2.00,  output: 8.00 },
  'gpt-4.1-mini':        { input: 0.40,  output: 1.60 },
  'gpt-4.1-nano':        { input: 0.10,  output: 0.40 },
  'claude-sonnet-4-5':   { input: 3.00,  output: 15.00 },
  'claude-sonnet-4':     { input: 3.00,  output: 15.00 },
  'claude-opus-4-1':     { input: 15.00, output: 75.00 },
  'claude-opus-4':       { input: 15.00, output: 75.00 },
  'claude-3-7-sonnet':   { input: 3.00,  output: 15.00 },
  'claude-3.5-sonnet':   { input: 3.00,  output: 15.00 },
  'claude-3-5-sonnet':   { input: 3.00,  output: 15.00 },
  'claude-3-5-haiku':    { input: 0.80,  output: 4.00 },
  'claude-3-opus':       { input: 15.00, output: 75.00 },
  'claude-3-haiku':      { input: 0.25,  output: 1.25 },
  'llama3.2':            { input: 0,     output: 0 },
  'llama3.1':            { input: 0,     output: 0 },
  'mistral':             { input: 0,     output: 0 },
};

function findPricing(model) {
  var lower = (model || '').toLowerCase();
  if (PRICING[lower]) return PRICING[lower];
  var keys = Object.keys(PRICING);
  for (var i = 0; i < keys.length; i++) {
    if (lower.indexOf(keys[i]) !== -1 || keys[i].indexOf(lower) !== -1) return PRICING[keys[i]];
  }
  return null;
}

function formatCostSummary(calls) {
  if (!calls || calls.length === 0) return 'No API calls made.';
  var totalPrompt = 0, totalCompletion = 0, totalTokens = 0, totalTime = 0;
  var model = calls[0].model || 'unknown';
  for (var i = 0; i < calls.length; i++) {
    var c = calls[i];
    totalPrompt += (c.usage ? c.usage.prompt_tokens : 0) || 0;
    totalCompletion += (c.usage ? c.usage.completion_tokens : 0) || 0;
    totalTokens += (c.usage ? c.usage.total_tokens : 0) || 0;
    totalTime += c.elapsed || 0;
    if (c.model) model = c.model;
  }
  var pricing = findPricing(model);
  var lines = [
    'Model: ' + model,
    'API calls: ' + calls.length,
    'Total time: ' + (totalTime / 1000).toFixed(1) + 's',
    '',
    'Prompt tokens: ' + totalPrompt.toLocaleString(),
    'Completion tokens: ' + totalCompletion.toLocaleString(),
    'Total tokens: ' + totalTokens.toLocaleString(),
  ];
  if (pricing) {
    if (pricing.input === 0 && pricing.output === 0) {
      lines.push('', 'Cost: FREE (local model)');
    } else {
      var inputCost = (totalPrompt / 1000000) * pricing.input;
      var outputCost = (totalCompletion / 1000000) * pricing.output;
      var totalCost = inputCost + outputCost;
      lines.push('', 'Estimated Cost:');
      lines.push('  Input:  ' + totalPrompt.toLocaleString() + ' tokens \u00D7 $' + pricing.input + '/1M = $' + inputCost.toFixed(6));
      lines.push('  Output: ' + totalCompletion.toLocaleString() + ' tokens \u00D7 $' + pricing.output + '/1M = $' + outputCost.toFixed(6));
      lines.push('  Total:  $' + totalCost.toFixed(6));
      var perDollar = totalCost > 0 ? Math.floor(1 / totalCost) : Infinity;
      if (perDollar !== Infinity) lines.push('  ~' + perDollar.toLocaleString() + ' queries per $1.00');
    }
  }
  return lines.join('\n');
}

// === EXTENDED MODE =============================================================

function extractFollowUpTerms(sources, originalQuery) {
  var originalLower = originalQuery.toLowerCase();
  var terms = new Set();
  for (var i = 0; i < sources.length; i++) {
    var src = sources[i];
    var cleanTitle = (src.title || '')
      .replace(/\s*[\u2014\u2013-]\s*(character bible|questline design|technical design|workflow guide|design|overview|profile)$/i, '')
      .trim();
    if (cleanTitle.length > 2 && originalLower.indexOf(cleanTitle.toLowerCase()) === -1) {
      terms.add(cleanTitle);
    }
  }
  return Array.from(terms).slice(0, 5);
}

function normalizeRagResults(result) {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (Array.isArray(result.results)) return result.results;
  return [];
}

function sourceKey(source, fallback) {
  if (source && source.id != null) return String(source.id);
  if (source && source.sourceId != null) return String(source.sourceId);
  return 'source-' + fallback;
}

async function runExtendedSearch(query, appAPI, searchOptions) {
  var topK = searchOptions.topK || 5;
  var minRelevance = searchOptions.minRelevance || 0.10;

  var initial = appAPI.ragSearch ? await appAPI.ragSearch({ query: query, topK: topK }) : null;
  var initialResults = normalizeRagResults(initial);
  if (initialResults.length === 0) {
    return { sources: [], numberedContext: '', rounds: 1 };
  }

  var allSources = initialResults.slice();
  var seenIds = new Set(allSources.map(function (s, idx) { return sourceKey(s, idx); }));

  var followUpTerms = extractFollowUpTerms(allSources, query);
  for (var i = 0; i < followUpTerms.length; i++) {
    var expanded = await appAPI.ragSearch({ query: followUpTerms[i], topK: topK });
    var expandedResults = normalizeRagResults(expanded);
    if (expandedResults.length > 0) {
      for (var j = 0; j < expandedResults.length; j++) {
        var exp = expandedResults[j];
        var expKey = sourceKey(exp, allSources.length + j);
        if (!seenIds.has(expKey)) {
          seenIds.add(expKey);
          allSources.push(exp);
        }
      }
    }
  }

  var wide = await appAPI.ragSearch({ query: query, topK: topK * 2 });
  var wideResults = normalizeRagResults(wide);
  if (wideResults.length > 0) {
    for (var k = 0; k < wideResults.length; k++) {
      var wideRes = wideResults[k];
      var wideKey = sourceKey(wideRes, allSources.length + k);
      if (!seenIds.has(wideKey)) {
        seenIds.add(wideKey);
        allSources.push(wideRes);
      }
    }
  }

  if (minRelevance > 0) {
    allSources = allSources.filter(function (s) {
      var sim = Number(s && s.similarity);
      return !Number.isFinite(sim) || sim >= minRelevance;
    });
  }

  var numberedContext = allSources.map(function (s, idx) {
    var contextText = s.contextText || s.parentText || s.text || '';
    return '[SOURCE ' + (idx + 1) + '] ' + (s.title || 'Untitled') + ' (' + (s.sourceLabel || s.sourceKind || 'unknown') + ')\n' + contextText;
  }).join('\n\n');

  return { sources: allSources, numberedContext: numberedContext, rounds: 3, followUpTerms: followUpTerms };
}

// === HELPERS ===================================================================

function formatRequestLog(url, model, temperature, isOpenAI, hasAuth, systemPrompt, userMessage) {
  var sp = systemPrompt.length > 600 ? systemPrompt.slice(0, 600) + '\n... (' + systemPrompt.length + ' chars total)' : systemPrompt;
  return [
    'POST ' + url, 'Format: ' + (isOpenAI ? 'OpenAI' : 'Ollama'), 'Model: ' + model,
    'Temperature: ' + temperature, 'Auth: ' + (hasAuth ? 'Bearer ****' : 'none'), '',
    'System Prompt:', sp, '', 'User Message:', userMessage,
  ].join('\n');
}

// === IMAGE GENERATION ===========================================================

function generateImage(prompt, opts) {
  var cfg = loadConfig();
  var apiKey = cfg.apiKey || '';
  var size = (opts && opts.size) || '512x512';
  var provider = cfg.provider || 'ollama';
  var format = cfg.format || 'ollama';

  if (provider !== 'luna' && provider !== 'openai' && format !== 'openai') {
    return Promise.resolve({ ok: false, error: 'Image generation requires Luna or OpenAI provider' });
  }

  var chatUrl = resolveApiUrl(cfg, true);

  var url;
  if (provider === 'luna') {
    // Luna gateway: chat is /api/chat/completions, images is /api/v1/images/generations
    if (chatUrl && chatUrl.indexOf('/api/') !== -1) {
      url = chatUrl.replace(/\/api\/.*$/, '/api/v1/images/generations');
    } else if (chatUrl) {
      url = chatUrl.replace(/\/[^/]*$/, '') + '/v1/images/generations';
    } else {
      return Promise.resolve({ ok: false, error: 'No API URL configured \u2014 set a gateway URL in AI settings' });
    }
  } else if (chatUrl && chatUrl.indexOf('/chat/completions') !== -1) {
    url = chatUrl.replace(/\/chat\/completions\/?$/, '/images/generations');
  } else if (chatUrl && chatUrl.indexOf('/v1/') !== -1) {
    url = chatUrl.replace(/\/v1\/.*$/, '/v1/images/generations');
  } else if (provider === 'openai') {
    url = 'https://api.openai.com/v1/images/generations';
  } else if (chatUrl) {
    var _base = chatUrl.replace(/\/[^/]*$/, '');
    url = _base + '/images/generations';
  } else {
    return Promise.resolve({ ok: false, error: 'No API URL configured \u2014 set a gateway URL in AI settings' });
  }
  console.log('[AI:Image] Derived image URL:', url, 'from chat URL:', chatUrl);

  var headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;

  var model = (opts && opts.model) || cfg.imageModel || 'dall-e-3';
  var body = JSON.stringify({ model: model, prompt: prompt, n: 1, size: size, response_format: 'b64_json' });

  return httpRequest(url, 'POST', headers, body).then(function (res) {
    if (!res.ok) return { ok: false, error: 'Image API returned ' + res.status + ': ' + (res.body || '').slice(0, 200) };
    try {
      var data = JSON.parse(res.body);
      var imgData = data.data && data.data[0];
      if (imgData && imgData.b64_json) {
        return { ok: true, imageUrl: 'data:image/png;base64,' + imgData.b64_json, revised_prompt: imgData.revised_prompt || '' };
      }
      if (imgData && imgData.url) {
        return { ok: true, imageUrl: imgData.url, revised_prompt: imgData.revised_prompt || '' };
      }
      return { ok: false, error: 'No image data in response' };
    } catch (e) {
      return { ok: false, error: 'Failed to parse image response: ' + e.message };
    }
  }).catch(function (err) {
    return { ok: false, error: 'Image generation failed: ' + (err.message || err) };
  });
}

// === TOKEN ESTIMATION ===========================================================

function estimateTokens(messages, expectedCompletion) {
  var totalChars = 0;
  if (Array.isArray(messages)) {
    for (var i = 0; i < messages.length; i++) {
      var c = messages[i].content;
      if (typeof c === 'string') totalChars += c.length;
      else if (Array.isArray(c)) {
        for (var j = 0; j < c.length; j++) {
          if (c[j].type === 'text') totalChars += (c[j].text || '').length;
          else if (c[j].type === 'image_url') totalChars += 1000;
        }
      }
    }
  }
  var inputTokens = Math.ceil(totalChars / 4);
  var completionTokens = expectedCompletion || 1000;
  return { inputTokens: inputTokens, completionTokens: completionTokens, total: inputTokens + completionTokens };
}

// === SERVICE INIT / DESTROY ====================================================

var _previousApiBindings = null;

function init(appAPI) {
  var cfg = loadConfig();
  console.log('[AI] Service initializing... provider=' + cfg.provider + ' model=' + cfg.model);

  var existing = {
    aiCheck: appAPI.aiCheck,
    aiChat: appAPI.aiChat,
    aiGenerate: appAPI.aiGenerate,
    aiCallLLM: appAPI.aiCallLLM,
    aiTestConnection: appAPI.aiTestConnection,
    aiGetConfig: appAPI.aiGetConfig,
    aiSetConfig: appAPI.aiSetConfig,
    aiGetPresets: appAPI.aiGetPresets,
    aiExtendedSearch: appAPI.aiExtendedSearch,
    aiGetCostSummary: appAPI.aiGetCostSummary,
    aiIsAgentic: appAPI.aiIsAgentic,
    ollamaCheck: appAPI.ollamaCheck,
    ollamaGenerate: appAPI.ollamaGenerate,
  };
  _previousApiBindings = existing;

  appAPI.aiGetConfig = typeof existing.aiGetConfig === 'function'
    ? function () { return existing.aiGetConfig(); }
    : function () { return loadConfig(); };

  appAPI.aiSetConfig = typeof existing.aiSetConfig === 'function'
    ? function (partial) { return existing.aiSetConfig(partial); }
    : function (partial) { return saveConfig(partial); };

  appAPI.aiGetPresets = function () {
    if (typeof existing.aiGetPresets !== 'function') return PRESETS;
    return Promise.resolve(existing.aiGetPresets()).then(function (base) {
      return Object.assign({}, PRESETS, base || {});
    }).catch(function () {
      return PRESETS;
    });
  };

  appAPI.aiCheck = function () {
    var c = loadConfig();
    if (c.format === 'anthropic') {
      return testConnection(c).then(function (res) {
        return res.ok
          ? { ok: true, provider: c.provider, model: res.model || c.model, models: [c.model] }
          : { ok: false, error: res.error, _claudeAuthMissing: !!res._claudeAuthMissing };
      });
    }
    if (typeof existing.aiCheck === 'function') return existing.aiCheck();
    if (c.format === 'ollama' || c.provider === 'ollama') {
      return checkOllama().then(function (res) {
        return res.ok ? Object.assign({}, res, { provider: 'ollama', model: c.model || (res.models && res.models[0]) }) : res;
      });
    }
    return testConnection(c).then(function (res) {
      return res.ok ? { ok: true, provider: c.provider, model: res.model || c.model, models: [c.model] } : { ok: false, error: res.error };
    });
  };

  appAPI.aiTestConnection = function (overrideConfig) {
    var cfg = overrideConfig || loadConfig();
    if (cfg && cfg.format === 'anthropic') return testConnection(cfg);
    if (typeof existing.aiTestConnection === 'function') return existing.aiTestConnection(overrideConfig);
    return testConnection(cfg);
  };

  appAPI.aiChat = function (params) {
    var p = params || {};
    var cfg = loadConfig();
    if (cfg.format === 'anthropic') {
      var msgs = p.messages || p;
      var chatParams = Array.isArray(msgs) ? msgs : [msgs];
      var extra = null;
      if (Array.isArray(p.tools)) extra = { tools: p.tools, tool_choice: p.tool_choice };
      if (p.max_tokens) extra = Object.assign({}, extra || {}, { max_tokens: p.max_tokens });
      return chatWithMessages(chatParams, cfg, extra);
    }
    if (typeof existing.aiChat === 'function') return existing.aiChat(p);
    var msgs2 = p.messages || p;
    var chatParams2 = Array.isArray(msgs2) ? msgs2 : [msgs2];
    if (Array.isArray(p.tools)) {
      return chatWithMessages(chatParams2, cfg, { tools: p.tools, tool_choice: p.tool_choice });
    }
    return chatWithMessages(chatParams2, cfg);
  };

  appAPI.aiGenerate = function (params) {
    var cfg = loadConfig();
    if (cfg.format === 'anthropic') {
      var prompt = (params && params.prompt) || params;
      return chatWithMessages([{ role: 'user', content: prompt }], cfg);
    }
    if (typeof existing.aiGenerate === 'function') return existing.aiGenerate(params);
    var prompt2 = (params && params.prompt) || params;
    return chatWithMessages([{ role: 'user', content: prompt2 }], cfg);
  };

  appAPI.aiCallLLM = function (params) {
    var p = params || {};
    var _curCfg = loadConfig();
    if (_curCfg.format === 'anthropic') {
      var startedA = Date.now();
      var msgs = Array.isArray(p.messages) && p.messages.length > 0
        ? p.messages
        : [
            { role: 'system', content: p.systemPrompt || '' },
            { role: 'user', content: p.userMessage || p.query || '' },
          ];
      return chatWithMessages(msgs, _curCfg, p.max_tokens ? { max_tokens: p.max_tokens } : null).then(function (res) {
        if (!res || !res.ok) return res || { ok: false, error: 'Anthropic call failed' };
        return {
          ok: true,
          content: res.content || res.response || '',
          usage: res.usage || null,
          elapsed: res.elapsed || (Date.now() - startedA),
          model: res.model || _curCfg.model || '',
        };
      });
    }
    var useMessages = Array.isArray(p.messages) && p.messages.length > 0;
    if (useMessages && typeof existing.aiChat === 'function' && !p.onLog) {
      var startedMulti = Date.now();
      var cfgPromiseM = typeof appAPI.aiGetConfig === 'function' ? appAPI.aiGetConfig() : loadConfig();
      return Promise.resolve(cfgPromiseM).then(function (cfgNow) {
        return Promise.resolve(existing.aiChat({ messages: p.messages })).then(function (res) {
          if (!res || !res.ok) return res || { ok: false, error: 'LLM call failed' };
          return {
            ok: true,
            content: res.content || res.response || '',
            usage: res.usage || null,
            elapsed: Date.now() - startedMulti,
            model: res.model || cfgNow?.model || '',
          };
        });
      });
    }
    if (typeof existing.aiCallLLM === 'function') {
      return existing.aiCallLLM(p);
    }
    if (typeof existing.aiChat === 'function' && !p.onLog) {
      var started = Date.now();
      var cfgPromise = typeof appAPI.aiGetConfig === 'function' ? appAPI.aiGetConfig() : loadConfig();
      return Promise.resolve(cfgPromise).then(function (cfgNow) {
        var messages = [
          { role: 'system', content: p.systemPrompt || '' },
          { role: 'user', content: p.userMessage || p.query || '' },
        ];
        return Promise.resolve(existing.aiChat({ messages: messages })).then(function (res) {
          if (!res || !res.ok) return res || { ok: false, error: 'LLM call failed' };
          return {
            ok: true,
            content: res.content || res.response || '',
            usage: res.usage || null,
            elapsed: Date.now() - started,
            model: res.model || cfgNow?.model || '',
          };
        });
      });
    }
    return callLLM(
      p.config || loadConfig(),
      p.systemPrompt || '',
      p.userMessage || p.query || '',
      p.onLog || null
    );
  };

  appAPI.aiExtendedSearch = function (params) {
    var p = params || {};
    if (typeof existing.aiExtendedSearch === 'function') {
      return existing.aiExtendedSearch(p);
    }
    return runExtendedSearch(p.query || '', appAPI, {
      topK: p.topK || loadConfig().topK,
      minRelevance: p.minRelevance || loadConfig().minRelevance,
    });
  };

  appAPI.aiGetCostSummary = typeof existing.aiGetCostSummary === 'function'
    ? function (calls) { return existing.aiGetCostSummary(calls); }
    : function (calls) { return formatCostSummary(calls); };

  appAPI.ollamaCheck = typeof existing.ollamaCheck === 'function'
    ? function () { return existing.ollamaCheck(); }
    : function () { return checkOllama(); };

  appAPI.ollamaGenerate = typeof existing.ollamaGenerate === 'function'
    ? function (params) { return existing.ollamaGenerate(params); }
    : function (params) {
      var c = loadConfig();
      var model = params.model || c.model || 'llama3.2';
      return httpViaFetch('http://localhost:11434/api/generate', 'POST',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ model: model, prompt: params.prompt || '', stream: false })
      ).then(function (res) {
        if (!res.ok) return { ok: false, error: 'Ollama returned ' + res.status };
        var data = JSON.parse(res.body);
        return { ok: true, response: data.response || '' };
      }).catch(function (err) {
        return { ok: false, error: err.message || 'Generation failed' };
      });
    };

  appAPI.aiIsAgentic = typeof existing.aiIsAgentic === 'function'
    ? function () { return existing.aiIsAgentic(); }
    : function () {
      var c = loadConfig();
      return !!c.agenticEnabled;
    };

  appAPI.aiGenerateImage = function (prompt, opts) { return generateImage(prompt, opts); };
  appAPI.aiGetModels = function () { return LUNA_MODELS; };
  appAPI.aiGetClaudeModels = function () { return CLAUDE_MODELS.slice(); };
  appAPI.aiEstimateTokens = function (messages, expected) { return estimateTokens(messages, expected); };
  appAPI.aiGetTokenBudget = function () { return loadConfig().maxTokenBudget || 0; };

  // Claude OAuth bridge
  appAPI.claudeOAuthStart = function () { return claudeOAuth.startOAuthFlow(); };
  appAPI.claudeOAuthComplete = function (code) { return claudeOAuth.completeOAuthFlow(code); };
  appAPI.claudeOAuthRefresh = function () { return claudeOAuth.refreshAccessToken(); };
  appAPI.claudeOAuthStatus = function () { return claudeOAuth.getStatus(); };
  appAPI.claudeOAuthSignOut = function () { return claudeOAuth.signOut(); };

  if (window.electronAPI && window.electronAPI !== appAPI) {
    var aiKeys = ['aiCheck', 'aiChat', 'aiGenerate', 'aiCallLLM', 'aiTestConnection',
      'aiGetConfig', 'aiSetConfig', 'aiGetPresets', 'aiExtendedSearch', 'aiGetCostSummary',
      'aiIsAgentic', 'ollamaCheck', 'ollamaGenerate', 'aiGenerateImage', 'aiGetModels', 'aiGetClaudeModels',
      'aiEstimateTokens', 'aiGetTokenBudget',
      'claudeOAuthStart', 'claudeOAuthComplete', 'claudeOAuthRefresh', 'claudeOAuthStatus', 'claudeOAuthSignOut'];
    aiKeys.forEach(function (key) { window.electronAPI[key] = appAPI[key]; });
  }

  console.log('[AI] Service ready. Provider: ' + cfg.provider + ', Model: ' + cfg.model);
}

function destroy(appAPI) {
  var aiKeys = ['aiCheck', 'aiChat', 'aiGenerate', 'aiCallLLM', 'aiTestConnection',
    'aiGetConfig', 'aiSetConfig', 'aiGetPresets', 'aiExtendedSearch', 'aiGetCostSummary',
    'aiIsAgentic', 'ollamaCheck', 'ollamaGenerate', 'aiGenerateImage', 'aiGetModels', 'aiGetClaudeModels',
    'aiEstimateTokens', 'aiGetTokenBudget',
    'claudeOAuthStart', 'claudeOAuthComplete', 'claudeOAuthRefresh', 'claudeOAuthStatus', 'claudeOAuthSignOut'];
  aiKeys.forEach(function (key) {
    var prev = _previousApiBindings && _previousApiBindings[key];
    if (typeof prev === 'function') {
      appAPI[key] = prev;
      if (window.electronAPI && window.electronAPI !== appAPI) window.electronAPI[key] = prev;
    } else {
      delete appAPI[key];
      if (window.electronAPI && window.electronAPI !== appAPI) delete window.electronAPI[key];
    }
  });
  _previousApiBindings = null;
  _config = null;
  console.log('[AI] Service destroyed.');
}

module.exports = { init: init, destroy: destroy };
