/* =========================================================================
 *  Multi-Agent Orchestrator — Decomposes complex tasks into parallel
 *  sub-tasks, dispatches them to independent agent workers, and
 *  synthesizes a unified response.
 *
 *  Flow: planTasks → dispatch workers → collect results → synthesize
 * ========================================================================= */

import { runAgentLoop, buildProjectContext } from './agentLoop.js';

var MAX_WORKERS = 4;
var PLAN_SYSTEM_PROMPT = [
  'You are a task planning assistant. Your job is to analyze a user request and decompose it into independent sub-tasks that can be worked on in parallel by separate AI agents.',
  '',
  'Rules:',
  '1. Return a JSON array of task objects. Each task has: id (string), title (short label), instruction (detailed instructions for the worker agent), dependsOn (optional array of task IDs that must complete first).',
  '2. If the request is simple and does NOT benefit from parallelism, return a SINGLE task.',
  '3. Maximum 5 tasks. Prefer 2-3 focused tasks over many tiny ones.',
  '4. Each task instruction must be self-contained — the worker agent will not see the other tasks or the original user message.',
  '5. Tasks without dependsOn run in parallel. Tasks with dependsOn wait for those tasks to finish first.',
  '6. Return ONLY the JSON array, no explanation or markdown fences.',
  '',
  'Example output:',
  '[',
  '  {"id":"t1","title":"Analyze structure","instruction":"Read the project structure and list all component files with their purposes."},',
  '  {"id":"t2","title":"Check dependencies","instruction":"Read package.json and list all dependencies with their versions."},',
  '  {"id":"t3","title":"Write summary","instruction":"Based on the analysis, write a project overview document.","dependsOn":["t1","t2"]}',
  ']',
].join('\n');

var SYNTHESIZE_SYSTEM_PROMPT = [
  'You are a synthesis assistant. Multiple AI agents have worked on sub-tasks of a larger request. Below are their results.',
  'Produce a single, unified response that combines all their work into a coherent answer for the user.',
  'Do not repeat yourself. Organize the information logically. If any agent failed, note what could not be completed.',
].join('\n');

// ─── Plan decomposition ─────────────────────────────────────────────────────

async function planTasks(userMessage, callLLM, projectContext) {
  console.log('[MultiAgent] Planning tasks for:', userMessage.slice(0, 100));
  var t0 = performance.now();

  var messages = [
    { role: 'system', content: PLAN_SYSTEM_PROMPT + (projectContext ? '\n\nProject context:\n' + projectContext : '') },
    { role: 'user', content: userMessage },
  ];

  try {
    var result = await callLLM({ messages: messages, max_tokens: 2048 });
    var text = result?.content || result?.response || '';
    if (result?._raw?.choices?.[0]?.message?.content) {
      text = result._raw.choices[0].message.content;
    }

    var jsonStr = text.trim();
    if (jsonStr.indexOf('```') >= 0) {
      var fenceMatch = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
      if (fenceMatch) jsonStr = fenceMatch[1].trim();
    }

    var tasks;
    try {
      tasks = JSON.parse(jsonStr);
    } catch (parseErr) {
      var arrayMatch = jsonStr.match(/\[[\s\S]*\]/);
      if (arrayMatch) {
        tasks = JSON.parse(arrayMatch[0]);
      } else {
        console.warn('[MultiAgent] Could not parse plan, falling back to single task');
        return [{ id: 't1', title: 'Execute request', instruction: userMessage }];
      }
    }

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return [{ id: 't1', title: 'Execute request', instruction: userMessage }];
    }

    tasks = tasks.slice(0, MAX_WORKERS + 1);
    for (var i = 0; i < tasks.length; i++) {
      if (!tasks[i].id) tasks[i].id = 't' + (i + 1);
      if (!tasks[i].title) tasks[i].title = 'Task ' + (i + 1);
      if (!tasks[i].instruction) tasks[i].instruction = userMessage;
    }

    var elapsed = Math.round(performance.now() - t0);
    console.log('[MultiAgent] Planned', tasks.length, 'tasks in', elapsed + 'ms:', tasks.map(function (t) { return t.title; }));
    return tasks;
  } catch (e) {
    console.error('[MultiAgent] Planning failed:', e);
    return [{ id: 't1', title: 'Execute request', instruction: userMessage }];
  }
}

// ─── Worker dispatch ─────────────────────────────────────────────────────────

async function runMultiAgent(opts) {
  var tasks = opts.tasks || [];
  var callLLM = opts.callLLM;
  var onEvent = opts.onEvent || function () {};
  var onConfirm = opts.onConfirm || function () { return Promise.resolve(true); };
  var workspaceRoot = opts.workspaceRoot || '';
  var projectContext = opts.projectContext || '';
  var allowedTools = opts.allowedTools || null;
  var confirmWrites = opts.confirmWrites !== false;
  var confirmCommands = opts.confirmCommands !== false;
  var toolMode = opts.toolMode || 'auto';
  var systemPromptPrefix = opts.systemPromptPrefix || '';

  if (tasks.length === 0) return { ok: false, error: 'No tasks to run', results: [] };
  if (tasks.length === 1) {
    console.log('[MultiAgent] Single task — running directly');
    var single = await _runWorker(tasks[0], {
      callLLM: callLLM, onEvent: onEvent, onConfirm: onConfirm, workspaceRoot: workspaceRoot,
      projectContext: projectContext, allowedTools: allowedTools, confirmWrites: confirmWrites,
      confirmCommands: confirmCommands, toolMode: toolMode, systemPromptPrefix: systemPromptPrefix,
      completedResults: {},
    });
    return { ok: true, results: [single], single: true };
  }

  console.log('[MultiAgent] Dispatching', tasks.length, 'workers');
  onEvent('multi-agent-start', { taskCount: tasks.length, tasks: tasks.map(function (t) { return { id: t.id, title: t.title }; }) });

  var completedResults = {};
  var allResults = [];
  var taskMap = {};
  for (var i = 0; i < tasks.length; i++) taskMap[tasks[i].id] = tasks[i];

  var independent = tasks.filter(function (t) { return !t.dependsOn || t.dependsOn.length === 0; });
  var dependent = tasks.filter(function (t) { return t.dependsOn && t.dependsOn.length > 0; });

  var sharedOpts = {
    callLLM: callLLM, onEvent: onEvent, onConfirm: onConfirm, workspaceRoot: workspaceRoot,
    projectContext: projectContext, allowedTools: allowedTools, confirmWrites: confirmWrites,
    confirmCommands: confirmCommands, toolMode: toolMode, systemPromptPrefix: systemPromptPrefix,
    completedResults: completedResults,
  };

  var concurrency = Math.min(independent.length, MAX_WORKERS);
  var batch = independent.slice(0, concurrency);
  var promises = batch.map(function (task) { return _runWorker(task, sharedOpts); });
  var batchResults = await Promise.allSettled(promises);

  for (var j = 0; j < batchResults.length; j++) {
    var br = batchResults[j].status === 'fulfilled' ? batchResults[j].value : { taskId: batch[j].id, ok: false, error: batchResults[j].reason };
    completedResults[br.taskId] = br;
    allResults.push(br);
    onEvent('worker-done', { taskId: br.taskId, ok: br.ok });
  }

  var remaining = independent.slice(concurrency);
  for (var k = 0; k < remaining.length; k++) {
    var extra = await _runWorker(remaining[k], sharedOpts);
    completedResults[extra.taskId] = extra;
    allResults.push(extra);
    onEvent('worker-done', { taskId: extra.taskId, ok: extra.ok });
  }

  for (var d = 0; d < dependent.length; d++) {
    var depTask = dependent[d];
    var depsReady = true;
    for (var dd = 0; dd < (depTask.dependsOn || []).length; dd++) {
      if (!completedResults[depTask.dependsOn[dd]]) { depsReady = false; break; }
    }
    if (!depsReady) {
      console.warn('[MultiAgent] Dependencies not met for', depTask.id, '— skipping');
      allResults.push({ taskId: depTask.id, ok: false, error: 'Dependencies not met' });
      continue;
    }

    var depContext = (depTask.dependsOn || []).map(function (did) {
      var prev = completedResults[did];
      return prev ? ('Result of "' + (prev.title || did) + '":\n' + (prev.content || prev.error || '(no output)')) : '';
    }).filter(Boolean).join('\n\n');
    sharedOpts._depContext = depContext;

    var depResult = await _runWorker(depTask, sharedOpts);
    completedResults[depResult.taskId] = depResult;
    allResults.push(depResult);
    onEvent('worker-done', { taskId: depResult.taskId, ok: depResult.ok });
  }

  onEvent('multi-agent-done', { results: allResults.map(function (r) { return { taskId: r.taskId, ok: r.ok }; }) });
  return { ok: true, results: allResults };
}

async function _runWorker(task, sharedOpts) {
  var agentId = 'worker_' + task.id + '_' + Date.now().toString(36);
  console.log('[MultiAgent:Worker]', agentId, 'starting:', task.title);
  var t0 = performance.now();

  sharedOpts.onEvent('worker-start', { taskId: task.id, title: task.title, agentId: agentId });

  var systemContent = (sharedOpts.systemPromptPrefix || '') +
    '\nYou are a focused worker agent. Your specific task:\n\n' +
    '=== TASK: ' + task.title + ' ===\n' + task.instruction + '\n=== END TASK ===';

  if (sharedOpts._depContext) {
    systemContent += '\n\n=== RESULTS FROM PREREQUISITE TASKS ===\n' + sharedOpts._depContext + '\n=== END PREREQUISITE RESULTS ===';
  }

  var workerOnEvent = function (type, data) {
    sharedOpts.onEvent(type, Object.assign({}, data, { agentId: agentId, taskId: task.id }));
  };

  try {
    var result = await runAgentLoop({
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: task.instruction },
      ],
      projectContext: sharedOpts.projectContext,
      toolMode: sharedOpts.toolMode,
      maxIterations: 15,
      onEvent: workerOnEvent,
      onConfirm: sharedOpts.onConfirm,
      callLLM: sharedOpts.callLLM,
      allowedTools: sharedOpts.allowedTools,
      workspaceRoot: sharedOpts.workspaceRoot,
      confirmWrites: sharedOpts.confirmWrites,
      confirmCommands: sharedOpts.confirmCommands,
      agentId: agentId,
      agentMode: sharedOpts.agentMode || 'agent',
      maxTokenBudget: sharedOpts.maxTokenBudget || 0,
    });

    var elapsed = Math.round(performance.now() - t0);
    console.log('[MultiAgent:Worker]', agentId, 'done in', elapsed + 'ms. OK:', result.ok);
    return {
      taskId: task.id,
      title: task.title,
      agentId: agentId,
      ok: result.ok,
      content: result.content || '',
      error: result.error || '',
      toolTrace: result.toolTrace || [],
      iterations: result.iterations || 0,
      totalTokens: result.totalTokens || 0,
      elapsed: elapsed,
    };
  } catch (e) {
    console.error('[MultiAgent:Worker]', agentId, 'error:', e);
    return {
      taskId: task.id,
      title: task.title,
      agentId: agentId,
      ok: false,
      content: '',
      error: String(e.message || e),
      toolTrace: [],
      iterations: 0,
      totalTokens: 0,
      elapsed: Math.round(performance.now() - t0),
    };
  }
}

// ─── Result synthesis ────────────────────────────────────────────────────────

async function synthesizeResults(results, callLLM, userMessage) {
  console.log('[MultiAgent] Synthesizing', results.length, 'results');

  var resultSummaries = results.map(function (r, i) {
    return '=== Agent ' + (i + 1) + ': ' + (r.title || r.taskId) + ' (' + (r.ok ? 'SUCCESS' : 'FAILED') + ') ===\n' +
      (r.content || r.error || '(no output)') +
      '\n=== END Agent ' + (i + 1) + ' ===';
  }).join('\n\n');

  try {
    var result = await callLLM({
      messages: [
        { role: 'system', content: SYNTHESIZE_SYSTEM_PROMPT },
        { role: 'user', content: 'Original request: ' + userMessage + '\n\nAgent results:\n\n' + resultSummaries },
      ],
      max_tokens: 4096,
    });

    var text = result?.content || result?.response || '';
    if (result?._raw?.choices?.[0]?.message?.content) {
      text = result._raw.choices[0].message.content;
    }
    return text || '(No synthesis produced)';
  } catch (e) {
    console.error('[MultiAgent] Synthesis failed:', e);
    return results.map(function (r) {
      return '**' + (r.title || r.taskId) + '** (' + (r.ok ? 'done' : 'failed') + '):\n' + (r.content || r.error || '');
    }).join('\n\n---\n\n');
  }
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export {
  planTasks,
  runMultiAgent,
  synthesizeResults,
  MAX_WORKERS,
};
