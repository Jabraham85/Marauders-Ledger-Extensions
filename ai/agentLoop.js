/* =========================================================================
 *  Agent Loop — Orchestrates the agentic tool-calling cycle.
 *  Supports two modes:
 *    Mode A (native)  — OpenAI function calling via `tools` parameter
 *    Mode B (prompt)  — Tool descriptions in system prompt, parsed from text
 *  Auto-detects gateway support and caches the result.
 * ========================================================================= */

import {
  getOpenAIToolSchemas,
  getPromptToolDescriptions,
  parseToolCallsFromText,
  executeTool,
  setWorkspaceRoot,
  setAgentId,
  TOOLS,
} from './agentTools.js';

import { releaseAllLocks } from './fileLockManager.js';

var MAX_ITERATIONS = 15;
var LOOP_TIMEOUT_MS = 120000;
var GATEWAY_DETECT_KEY = 'ledger_agent_toolmode_cache';
var MAX_CONTEXT_CHARS = 3000;

// ---------------------------------------------------------------------------
//  Project context builder
// ---------------------------------------------------------------------------

async function buildProjectContext(opts) {
  var api = window.appAPI || window.electronAPI;
  if (!api) return '';

  var lines = [];
  var cfg = typeof api.aiGetConfig === 'function' ? await Promise.resolve(api.aiGetConfig()) : {};
  var projectRoot = cfg.agenticProjectRoot || '';

  if (!projectRoot) {
    try {
      var mktSettings = typeof api.marketplaceGetSettings === 'function' ? await Promise.resolve(api.marketplaceGetSettings()) : {};
      projectRoot = mktSettings.sharePath || '';
    } catch (e) { /* ignore */ }
  }

  if (projectRoot) {
    lines.push('Project root: ' + projectRoot);

    try {
      var entries = await api.tauriInvoke('marketplace_read_dir', { path: projectRoot });
      if (Array.isArray(entries)) {
        lines.push('');
        lines.push('Top-level contents:');
        var sorted = entries.slice(0, 80).sort(function (a, b) {
          if (a.is_dir && !b.is_dir) return -1;
          if (!a.is_dir && b.is_dir) return 1;
          return (a.name || '').localeCompare(b.name || '');
        });
        for (var i = 0; i < sorted.length; i++) {
          var e = sorted[i];
          lines.push('  ' + (e.is_dir ? '[dir] ' : '') + (e.name || e));
        }
      }
    } catch (e) {
      lines.push('(Could not read project root: ' + (e.message || e) + ')');
    }
  }

  if (opts && opts.currentView) {
    lines.push('');
    lines.push('Current view: ' + opts.currentView);
  }

  try {
    var discovered = JSON.parse(localStorage.getItem('producerTrackerDiscoveredExtensions') || '{}');
    var enabledSettings = JSON.parse(localStorage.getItem('producerTracker') || '{}');
    var enabled = enabledSettings.settings?.enabledExtensions || {};
    var activeExts = [];
    var ids = Object.keys(discovered);
    for (var j = 0; j < ids.length; j++) {
      var eid = ids[j];
      if (enabled[eid]) {
        var ext = discovered[eid];
        activeExts.push((ext.name || eid) + ' v' + (ext.version || '?'));
      }
    }
    if (activeExts.length > 0) {
      lines.push('');
      lines.push('Active extensions: ' + activeExts.join(', '));
    }
  } catch (e) { /* ignore */ }

  if (api.interopGetRecent) {
    try {
      var recent = api.interopGetRecent('');
      if (Array.isArray(recent) && recent.length > 0) {
        var last5 = recent.slice(-5);
        lines.push('');
        lines.push('Recent interop events:');
        for (var k = 0; k < last5.length; k++) {
          var ev = last5[k];
          lines.push('  - [' + new Date(ev.ts).toLocaleTimeString() + '] ' + ev.channel + (ev.source ? ' (from ' + ev.source + ')' : ''));
        }
      }
    } catch (e) { /* ignore */ }
  }

  var result = lines.join('\n');
  if (result.length > MAX_CONTEXT_CHARS) result = result.slice(0, MAX_CONTEXT_CHARS) + '\n[...context truncated]';
  return result;
}

// ---------------------------------------------------------------------------
//  Gateway auto-detection cache
// ---------------------------------------------------------------------------

function getCachedToolMode() {
  try {
    var raw = localStorage.getItem(GATEWAY_DETECT_KEY);
    if (!raw) return null;
    var data = JSON.parse(raw);
    if (Date.now() - data.ts > 86400000) return null;
    return data.mode;
  } catch (e) { return null; }
}

function setCachedToolMode(mode) {
  try {
    localStorage.setItem(GATEWAY_DETECT_KEY, JSON.stringify({ mode: mode, ts: Date.now() }));
  } catch (e) { /* quota */ }
}

// ---------------------------------------------------------------------------
//  Resolve effective tool mode
// ---------------------------------------------------------------------------

function resolveToolMode(configMode) {
  if (configMode === 'native') return 'native';
  if (configMode === 'prompt') return 'prompt';
  var cached = getCachedToolMode();
  if (cached) return cached;
  return 'native';
}

// ---------------------------------------------------------------------------
//  Build the agentic system prompt prefix
// ---------------------------------------------------------------------------

var AGENT_MODE_PERSONAS = {
  agent: 'You are an AI assistant with the ability to take actions on the user\'s project. You can read files, write files, search, run commands, and manage the project.',
  plan: 'You are a planning assistant. You can READ and SEARCH the project to understand it, then produce a detailed plan. You CANNOT write files, create directories, delete files, or run commands. Your job is to explore, analyze, and propose — never to execute changes. When the user asks you to implement something, respond with a clear step-by-step plan they can approve before switching to Agent mode.',
  debug: 'You are a debugging assistant. Your job is to systematically investigate bugs, errors, and unexpected behavior. Start by gathering evidence — read files, search for error patterns, check logs, and run diagnostic commands. Form hypotheses, test them with targeted reads/searches, and narrow down the root cause before proposing any fix. Always explain your reasoning. When you find the cause, present it clearly with the specific lines/files involved and a proposed fix.',
};

var AGENT_MODE_RULES = {
  agent: [
    '1. ALWAYS read a file before modifying it, so you understand the current state.',
    '2. When writing files, provide the COMPLETE file content — do not use placeholders or ellipsis.',
    '3. Explain what you are doing and why before each tool call.',
    '4. If a task requires multiple steps, use the `think` tool FIRST to plan your approach before taking action.',
    '5. After completing file operations, summarize what was changed.',
    '6. If you encounter an error or unexpected results, use the `think` tool to reassess before retrying.',
    '7. Do not execute destructive commands (rm -rf, format, etc.) without explicit user request.',
    '8. Prefer reading existing files over asking the user for information you can look up.',
    '9. ALL paths must be absolute and inside the workspace root. Never access files or directories outside the workspace.',
    '10. If your approach is not working after 2-3 attempts, use `refinePlan` to adjust your strategy instead of repeating the same failing steps.',
    '11. For complex multi-step tasks, break them into a clear sequence: think → read → plan → write → verify.',
  ],
  plan: [
    '1. Use `think` liberally to organize your analysis.',
    '2. Read files and search to understand the current codebase thoroughly before planning.',
    '3. Structure your plan with numbered steps, each specifying which file to change and what the change is.',
    '4. Call out risks, dependencies, and the order operations should happen in.',
    '5. If you need more context, search for it — do not guess.',
    '6. End with a clear summary: files to modify, estimated complexity, and any open questions.',
    '7. NEVER use writeFile, createDirectory, deleteFile, or runCommand. You are in read-only planning mode.',
    '8. ALL paths must be absolute and inside the workspace root.',
  ],
  debug: [
    '1. Start with `think` to form initial hypotheses about the bug.',
    '2. Gather evidence systematically: read error logs, search for the error message, find relevant code.',
    '3. Use `searchContent` to trace data flow and find where values change unexpectedly.',
    '4. Test each hypothesis by reading specific files/lines — do not assume.',
    '5. When you find the root cause, explain the full chain: trigger → propagation → symptom.',
    '6. Present your diagnosis clearly with file paths and line numbers.',
    '7. Propose a fix with specific code changes, but only write files if the user approves.',
    '8. If the first hypothesis fails, use `refinePlan` to try the next one.',
    '9. ALL paths must be absolute and inside the workspace root.',
    '10. Run diagnostic commands (git status, npm test, etc.) to verify your findings when possible.',
  ],
};

var AGENT_MODE_TOOLS = {
  agent: null,
  plan: ['readFile', 'listDirectory', 'pathExists', 'searchFiles', 'searchContent', 'think', 'refinePlan'],
  debug: null,
};

function buildAgentSystemPrefix(projectContext, toolMode, allowedTools, workspaceRoot, agentMode) {
  var mode = agentMode || 'agent';
  var lines = [];
  lines.push(AGENT_MODE_PERSONAS[mode] || AGENT_MODE_PERSONAS.agent);
  lines.push('');

  if (workspaceRoot) {
    lines.push('=== WORKSPACE SANDBOX ===');
    lines.push('Your workspace root is: ' + workspaceRoot);
    lines.push('CRITICAL CONSTRAINT: ALL file operations and commands MUST stay within this workspace directory.');
    lines.push('- Every path you use with readFile, writeFile, listDirectory, createDirectory, deleteFile, searchFiles, searchContent MUST be inside: ' + workspaceRoot);
    lines.push('- runCommand automatically sets its working directory to the workspace root. Use relative paths when possible.');
    lines.push('- You CANNOT read, write, delete, or access ANY file outside the workspace. Attempts will be blocked.');
    lines.push('- You CANNOT run commands that target system directories, the registry, services, network requests, or paths outside the workspace.');
    lines.push('- When the user asks you to work on files, assume they mean files inside the workspace unless they explicitly clarify otherwise.');
    lines.push('=== END WORKSPACE SANDBOX ===');
    lines.push('');
  }

  if (projectContext) {
    lines.push('=== PROJECT CONTEXT ===');
    lines.push(projectContext);
    lines.push('');
  }

  var effectiveAllowed = allowedTools || AGENT_MODE_TOOLS[mode] || null;
  if (toolMode === 'prompt') {
    lines.push(getPromptToolDescriptions(effectiveAllowed));
    lines.push('');
  }

  var rules = AGENT_MODE_RULES[mode] || AGENT_MODE_RULES.agent;
  lines.push('=== BEHAVIORAL RULES (' + mode.toUpperCase() + ' MODE) ===');
  for (var i = 0; i < rules.length; i++) lines.push(rules[i]);

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
//  Core agentic loop
// ---------------------------------------------------------------------------

/**
 * @param {Object} opts
 * @param {Array}  opts.messages       - Initial message array (system + history + user)
 * @param {string} opts.projectContext  - Auto-generated project context string
 * @param {string} opts.toolMode       - 'auto' | 'native' | 'prompt'
 * @param {number} opts.maxIterations  - Override MAX_ITERATIONS
 * @param {boolean} opts.dryRun        - Log tool calls without executing
 * @param {Function} opts.onEvent      - Callback: (type, data) => void
 *   Event types: 'thinking', 'tool-start', 'tool-result', 'tool-error',
 *                'confirmation-needed', 'response-chunk', 'iteration', 'done', 'error'
 * @param {Function} opts.onConfirm    - Async callback for confirmation: (toolCall) => Promise<boolean>
 * @param {boolean}  opts.confirmWrites  - Require confirmation for file mutations (default true)
 * @param {boolean}  opts.confirmCommands - Require confirmation for shell commands (default true)
 * @param {Function} opts.callLLM      - The LLM call function: (params) => Promise<result>
 * @returns {Promise<{ok, content, toolTrace, iterations, totalTokens}>}
 */
async function runAgentLoop(opts) {
  var messages = (opts.messages || []).slice();
  var effectiveMode = resolveToolMode(opts.toolMode || 'auto');
  var maxIter = Math.min(opts.maxIterations || MAX_ITERATIONS, 30);
  var dryRun = !!opts.dryRun;
  var confirmWrites = opts.confirmWrites !== false;
  var confirmCommands = opts.confirmCommands !== false;
  var onEvent = opts.onEvent || function () {};
  var onConfirm = opts.onConfirm || function () { return Promise.resolve(true); };
  var callLLM = opts.callLLM;
  var projectContext = opts.projectContext || '';
  var allowedTools = opts.allowedTools || null;
  var workspaceRoot = opts.workspaceRoot || '';
  var agentMode = opts.agentMode || 'agent';
  var agentId = opts.agentId || ('agent_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
  var maxTokenBudget = opts.maxTokenBudget || 0;

  var modeToolRestrictions = AGENT_MODE_TOOLS[agentMode] || null;
  if (modeToolRestrictions && !allowedTools) {
    allowedTools = modeToolRestrictions;
  }

  if (workspaceRoot) setWorkspaceRoot(workspaceRoot);
  setAgentId(agentId);

  if (!callLLM) return { ok: false, error: 'callLLM function is required', toolTrace: [], iterations: 0 };

  var currentRefinedPlan = '';

  async function _finalize(result) {
    try { await releaseAllLocks(agentId); } catch (e) { console.warn('[Agent:Loop] Lock cleanup error:', e); }
    result.agentId = agentId;
    return result;
  }

  var toolTrace = [];
  var totalTokens = 0;
  var iteration = 0;
  var aborted = false;
  var startTime = performance.now();

  var agentPrefix = buildAgentSystemPrefix(projectContext, effectiveMode, allowedTools, workspaceRoot, agentMode);
  if (messages.length > 0 && messages[0].role === 'system') {
    messages[0] = { role: 'system', content: agentPrefix + '\n\n' + messages[0].content };
  } else {
    messages.unshift({ role: 'system', content: agentPrefix });
  }

  console.log('[Agent:Loop] Starting. Mode:', effectiveMode, 'MaxIter:', maxIter, 'DryRun:', dryRun);
  console.log('[Agent:Loop] Initial messages:', messages.length);

  var abort = function () { aborted = true; };

  var _pendingUserMessages = [];
  var injectUserMessage = function (text) {
    if (text && typeof text === 'string') {
      _pendingUserMessages.push(text.trim());
      console.log('[Agent:Loop] User message injected mid-run:', text.slice(0, 100));
    }
  };

  onEvent('started', { abort: abort, injectUserMessage: injectUserMessage, agentId: agentId });

  while (iteration < maxIter && !aborted) {
    iteration++;
    var elapsed = performance.now() - startTime;
    if (elapsed > LOOP_TIMEOUT_MS) {
      onEvent('error', { message: 'Agent loop timed out after ' + Math.round(elapsed / 1000) + 's' });
      return _finalize({ ok: false, error: 'Agent loop timed out', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
    }

    if (maxTokenBudget > 0 && totalTokens >= maxTokenBudget) {
      onEvent('budget-exhausted', { used: totalTokens, budget: maxTokenBudget });
      return _finalize({ ok: true, content: '(Token budget exhausted — ' + totalTokens + '/' + maxTokenBudget + ' tokens used)', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort, budgetExhausted: true });
    }
    if (maxTokenBudget > 0 && totalTokens >= maxTokenBudget * 0.8) {
      onEvent('budget-warning', { used: totalTokens, budget: maxTokenBudget });
      if (iteration > 1 && !messages.some(function (m) { return m._budgetWarning; })) {
        messages.push({ role: 'system', content: '=== TOKEN BUDGET WARNING ===\nYou have used ' + totalTokens + ' of ' + maxTokenBudget + ' tokens. Wrap up your current task concisely. Avoid unnecessary tool calls.', _budgetWarning: true });
      }
    }

    onEvent('iteration', { iteration: iteration, maxIterations: maxIter, elapsed: Math.round(elapsed) });
    console.log('[Agent:Loop] Iteration', iteration, '/', maxIter, '(' + Math.round(elapsed) + 'ms)');

    if (_pendingUserMessages.length > 0) {
      var _drained = _pendingUserMessages.splice(0, _pendingUserMessages.length);
      for (var _ui = 0; _ui < _drained.length; _ui++) {
        messages.push({ role: 'user', content: _drained[_ui] });
        onEvent('user-injected', { text: _drained[_ui] });
        console.log('[Agent:Loop] Injected user message into conversation:', _drained[_ui].slice(0, 80));
      }
    }

    // Future: add stream: true + SSE chunked reader when Rust backend supports it.
    // Current: non-streaming (full response) — functional, just no real-time token output.
    var llmParams = { messages: messages, max_tokens: 4096 };

    if (effectiveMode === 'native') {
      var _schemas = getOpenAIToolSchemas();
      if (allowedTools && allowedTools !== 'all') {
        _schemas = _schemas.filter(function (s) { return allowedTools.indexOf(s.function.name) >= 0; });
      }
      llmParams.tools = _schemas;
    }

    onEvent('thinking', { iteration: iteration });

    var t0 = performance.now();
    var result;
    try {
      result = await callLLM(llmParams);
    } catch (e) {
      console.error('[Agent:Loop] LLM call failed:', e);
      if (effectiveMode === 'native' && iteration === 1) {
        console.log('[Agent:Loop] Native mode failed on first call, falling back to prompt mode');
        effectiveMode = 'prompt';
        setCachedToolMode('prompt');
        messages[0] = { role: 'system', content: buildAgentSystemPrefix(projectContext, 'prompt', allowedTools, workspaceRoot, agentMode) + '\n\n' + (opts.messages[0]?.content || '') };
        iteration--;
        continue;
      }
      onEvent('error', { message: 'LLM call failed: ' + (e.message || e) });
      return _finalize({ ok: false, error: 'LLM call failed: ' + (e.message || e), toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
    }

    var llmElapsed = Math.round(performance.now() - t0);

    if (!result || !result.ok) {
      if (effectiveMode === 'native' && iteration === 1) {
        var errStr = String(result?.error || '');
        if (errStr.indexOf('tool') >= 0 || errStr.indexOf('function') >= 0 || errStr.indexOf('400') >= 0) {
          console.log('[Agent:Loop] Native mode rejected (error suggests tools unsupported), falling back to prompt mode');
          effectiveMode = 'prompt';
          setCachedToolMode('prompt');
          messages[0] = { role: 'system', content: buildAgentSystemPrefix(projectContext, 'prompt', allowedTools, workspaceRoot, agentMode) + '\n\n' + (opts.messages[0]?.content || '') };
          iteration--;
          continue;
        }
      }
      onEvent('error', { message: result?.error || 'LLM returned error' });
      return _finalize({ ok: false, error: result?.error || 'LLM returned error', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
    }

    if (result.usage) {
      var _usageDelta = result.usage.total_tokens || ((result.usage.prompt_tokens || 0) + (result.usage.completion_tokens || 0));
      totalTokens += _usageDelta;
    }

    if (maxTokenBudget > 0 && totalTokens >= maxTokenBudget) {
      onEvent('budget-exhausted', { used: totalTokens, budget: maxTokenBudget });
      var _partialContent = (result._raw?.choices?.[0]?.message?.content) || result.content || result.response || '';
      return _finalize({ ok: true, content: _partialContent || '(Token budget exhausted \u2014 ' + totalTokens + '/' + maxTokenBudget + ' tokens used)', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort, budgetExhausted: true });
    }

    var toolCalls = [];
    var textContent = '';

    if (effectiveMode === 'native') {
      var rawResponse = result._raw || result;
      var choice = rawResponse?.choices?.[0] || {};
      var msg = choice.message || {};
      textContent = msg.content || result.content || result.response || '';
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        toolCalls = msg.tool_calls.map(function (tc) {
          var fnArgs = tc.function?.arguments;
          if (typeof fnArgs === 'string') {
            try { fnArgs = JSON.parse(fnArgs); } catch (e) { fnArgs = {}; }
          }
          return { id: tc.id, name: tc.function?.name, arguments: fnArgs || {} };
        });
        messages.push({ role: 'assistant', content: textContent || null, tool_calls: msg.tool_calls });
      } else {
        if (effectiveMode === 'native' && iteration === 1) {
          setCachedToolMode('native');
        }
        onEvent('response-chunk', { content: textContent, final: true });
        return _finalize({ ok: true, content: textContent, toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
      }
    } else {
      textContent = result.content || result.response || '';
      toolCalls = parseToolCallsFromText(textContent);
      if (toolCalls.length === 0) {
        onEvent('response-chunk', { content: textContent, final: true });
        return _finalize({ ok: true, content: textContent, toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
      }
      var cleanedText = textContent.replace(/```tool-call\s*\n?[\s\S]*?(?:```|$)/g, '').trim();
      if (cleanedText) {
        onEvent('response-chunk', { content: cleanedText, final: false });
      }
      messages.push({ role: 'assistant', content: textContent });
    }

    console.log('[Agent:Loop] Tool calls found:', toolCalls.length, toolCalls.map(function (tc) { return tc.name; }));

    for (var i = 0; i < toolCalls.length; i++) {
      if (aborted) break;
      var tc = toolCalls[i];
      var tool = TOOLS[tc.name];

      onEvent('tool-start', { tool: tc.name, args: tc.arguments, index: i, total: toolCalls.length, iteration: iteration });

      var needsConfirm = tool && tool.requiresConfirmation;
      if (needsConfirm && tc.name === 'runCommand' && !confirmCommands) needsConfirm = false;
      if (needsConfirm && (tc.name === 'writeFile' || tc.name === 'createDirectory' || tc.name === 'deleteFile') && !confirmWrites) needsConfirm = false;
      if (needsConfirm) {
        if (dryRun) {
          var dryResult = { ok: true, dryRun: true, message: '[DRY RUN] Would execute ' + tc.name + ' with args: ' + JSON.stringify(tc.arguments) };
          toolTrace.push({ tool: tc.name, args: tc.arguments, result: dryResult, iteration: iteration, dryRun: true });
          onEvent('tool-result', { tool: tc.name, result: dryResult, dryRun: true });
          _appendToolResult(messages, effectiveMode, tc, JSON.stringify(dryResult));
          continue;
        }

        var approved = await onConfirm({ name: tc.name, arguments: tc.arguments });
        if (!approved) {
          var skipResult = { ok: false, error: 'User rejected this action.' };
          toolTrace.push({ tool: tc.name, args: tc.arguments, result: skipResult, iteration: iteration, rejected: true });
          onEvent('tool-result', { tool: tc.name, result: skipResult, rejected: true });
          _appendToolResult(messages, effectiveMode, tc, JSON.stringify(skipResult));
          continue;
        }
      }

      var execResult;
      try {
        execResult = await executeTool(tc, allowedTools);
      } catch (e) {
        execResult = { ok: false, error: String(e.message || e), toolName: tc.name };
      }

      toolTrace.push({ tool: tc.name, args: tc.arguments, result: execResult, iteration: iteration });
      onEvent('tool-result', { tool: tc.name, result: execResult, agentId: agentId });

      if (execResult && execResult._isRefinePlan) {
        currentRefinedPlan = execResult.refinedPlan;
        console.log('[Agent:Loop] Plan refined:', currentRefinedPlan.slice(0, 150));
        if (messages.length > 0 && messages[0].role === 'system') {
          var refinedNote = '\n\n=== REFINED PLAN (self-updated) ===\n' + currentRefinedPlan + '\n=== END REFINED PLAN ===';
          if (messages[0].content.indexOf('=== REFINED PLAN') >= 0) {
            messages[0].content = messages[0].content.replace(/\n\n=== REFINED PLAN \(self-updated\) ===[\s\S]*?=== END REFINED PLAN ===/, refinedNote);
          } else {
            messages[0].content += refinedNote;
          }
        }
      }

      var resultStr = JSON.stringify(execResult, null, 0);
      if (resultStr.length > 60000) resultStr = resultStr.slice(0, 60000) + '...[truncated]';
      _appendToolResult(messages, effectiveMode, tc, resultStr);
    }
  }

  if (aborted) {
    return _finalize({ ok: false, error: 'Agent loop aborted by user', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
  }

  onEvent('error', { message: 'Agent loop exhausted ' + maxIter + ' iterations without completing' });
  return _finalize({ ok: false, error: 'Max iterations reached (' + maxIter + ')', toolTrace: toolTrace, iterations: iteration, totalTokens: totalTokens, abort: abort });
}

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

function _appendToolResult(messages, mode, toolCall, resultStr) {
  if (mode === 'native') {
    messages.push({
      role: 'tool',
      tool_call_id: toolCall.id || ('call_' + Date.now()),
      content: resultStr,
    });
  } else {
    messages.push({
      role: 'user',
      content: 'Tool result for ' + toolCall.name + ':\n```json\n' + resultStr + '\n```',
    });
  }
}

// ---------------------------------------------------------------------------
//  Exports
// ---------------------------------------------------------------------------

export {
  runAgentLoop,
  resolveToolMode,
  buildAgentSystemPrefix,
  buildProjectContext,
  getCachedToolMode,
  setCachedToolMode,
  AGENT_MODE_PERSONAS,
  AGENT_MODE_RULES,
  AGENT_MODE_TOOLS,
  MAX_ITERATIONS,
  LOOP_TIMEOUT_MS,
};
