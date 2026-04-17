/* =========================================================================
 *  Continuous Autonomous Agent — Multi-phase orchestrator that self-manages
 *  a token budget across PLAN → IMPLEMENT → VERIFY → DEBUG lifecycle.
 *  Calls runAgentLoop internally with phase-specific prompts and modes.
 * ========================================================================= */

import { runAgentLoop } from './agentLoop.js';

var PHASE_PROMPTS = {
  plan: 'You are in the PLAN phase. Explore the codebase thoroughly using readFile, listDirectory, searchContent, and searchFiles. Do NOT modify any files. Produce a clear, numbered step-by-step implementation plan. Use the "think" tool to reason about your approach. End your final response with a JSON block:\n```plan\n{"steps": ["step 1 description", "step 2 description", ...]}\n```',
  implement: 'You are in the IMPLEMENT phase, executing a pre-defined plan. Be precise and complete. After writing a file, read it back to verify correctness. If a step requires multiple file changes, complete all changes for that step before moving on.',
  verify: 'You are in the VERIFY phase. Check the implementation thoroughly:\n1. Read back each modified file and confirm changes look correct\n2. Search for common error patterns (undefined variables, missing imports, syntax issues)\n3. If test scripts exist in package.json, run them\n4. Report PASS or FAIL for each check with a brief reason',
  debug: 'You are in the DEBUG phase. Verification failed. Diagnose the root cause using the failure details provided. Apply targeted fixes — do not rewrite everything. After fixing, your changes will be verified again.',
  wrapup: 'Token budget is running low. Finish your current change, ensure all files are in a working state, and report what is done vs what remains.',
};

function getBudgetTier(state) {
  if (state.tokenBudget <= 0) return 'unlimited';
  var pct = state.tokensUsed / state.tokenBudget;
  if (pct < 0.4) return 'explore';
  if (pct < 0.7) return 'focused';
  if (pct < 0.9) return 'wrapup';
  return 'emergency';
}

function parsePlanFromContent(content) {
  var match = content.match(/```plan\s*\n?([\s\S]*?)```/);
  if (match) {
    try {
      var parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed.steps)) return parsed.steps;
    } catch (e) { /* fall through */ }
  }
  var numbered = content.match(/^\d+\.\s+.+$/gm);
  if (numbered && numbered.length > 0) {
    return numbered.map(function (line) { return line.replace(/^\d+\.\s+/, '').trim(); });
  }
  return [];
}

function parseVerifyResults(content) {
  var results = [];
  var lines = content.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (/^(PASS|FAIL|✓|✗|✘|☑|☒)/i.test(line)) {
      results.push({
        passed: /^(PASS|✓|☑)/i.test(line),
        detail: line,
      });
    }
  }
  if (results.length === 0) {
    var hasError = /fail|error|bug|broken|issue/i.test(content);
    results.push({ passed: !hasError, detail: hasError ? 'Issues detected' : 'No issues found' });
  }
  return results;
}

async function runContinuousAgent(opts) {
  var task = opts.task || '';
  var tokenBudget = opts.tokenBudget || 100000;
  var callLLM = opts.callLLM;
  var onEvent = opts.onEvent || function () {};
  var onConfirm = opts.onConfirm || function () { return Promise.resolve(true); };
  var workspaceRoot = opts.workspaceRoot || '';
  var confirmWrites = opts.confirmWrites;
  var confirmCommands = opts.confirmCommands;
  var allowedTools = opts.allowedTools || null;
  var projectContext = opts.projectContext || '';

  var state = {
    phase: 'plan',
    tokensUsed: 0,
    tokenBudget: tokenBudget,
    currentPlan: null,
    completedSteps: [],
    modifiedFiles: [],
    verifyResults: [],
    debugAttempts: 0,
    maxDebugAttempts: 3,
    phaseHistory: [],
  };

  onEvent('continuous-start', { task: task, tokenBudget: tokenBudget });

  while (state.tokensUsed < state.tokenBudget) {
    var tier = getBudgetTier(state);
    if (tier === 'emergency') {
      onEvent('continuous-phase', { phase: 'emergency-stop', tier: tier });
      break;
    }

    onEvent('continuous-phase', { phase: state.phase, tier: tier, tokensUsed: state.tokensUsed, tokenBudget: state.tokenBudget, completedSteps: state.completedSteps.length, totalSteps: state.currentPlan ? state.currentPlan.length : 0 });

    var phasePrompt = PHASE_PROMPTS[tier === 'wrapup' ? 'wrapup' : state.phase] || PHASE_PROMPTS.implement;
    var budgetNote = '=== TOKEN BUDGET STATUS ===\nUsed: ' + state.tokensUsed + ' / ' + state.tokenBudget + ' (' + Math.round((state.tokensUsed / state.tokenBudget) * 100) + '%)\nTier: ' + tier + '\n';

    var systemContent = budgetNote + '\n' + phasePrompt;

    if (state.phase === 'implement' && state.currentPlan) {
      var stepIdx = state.completedSteps.length;
      if (stepIdx < state.currentPlan.length) {
        systemContent += '\n\n=== CURRENT PLAN ===\n';
        for (var si = 0; si < state.currentPlan.length; si++) {
          var prefix = si < stepIdx ? '[DONE] ' : si === stepIdx ? '[CURRENT] ' : '[ ] ';
          systemContent += prefix + (si + 1) + '. ' + state.currentPlan[si] + '\n';
        }
        systemContent += '\nFocus on step ' + (stepIdx + 1) + ': ' + state.currentPlan[stepIdx];
      }
    }

    if (state.phase === 'debug' && state.verifyResults.length > 0) {
      systemContent += '\n\n=== VERIFICATION FAILURES ===\n';
      state.verifyResults.forEach(function (r) {
        if (!r.passed) systemContent += '- ' + r.detail + '\n';
      });
    }

    var userContent = state.phase === 'plan' ? task : (
      state.phase === 'implement' ? 'Continue implementing the plan.' :
      state.phase === 'verify' ? 'Verify the implementation thoroughly.' :
      state.phase === 'debug' ? 'Debug and fix the verification failures.' : task
    );

    var agentMode = state.phase === 'plan' ? 'plan' :
      state.phase === 'verify' ? 'debug' :
      state.phase === 'debug' ? 'debug' : 'agent';

    var phaseResult;
    try {
      phaseResult = await runAgentLoop({
        messages: [
          { role: 'system', content: systemContent },
          { role: 'user', content: userContent },
        ],
        projectContext: projectContext,
        toolMode: 'auto',
        maxIterations: tier === 'wrapup' ? 5 : 15,
        dryRun: false,
        confirmWrites: confirmWrites,
        confirmCommands: confirmCommands,
        onEvent: function (type, data) {
          data = data || {};
          data._continuousPhase = state.phase;
          onEvent(type, data);
        },
        onConfirm: onConfirm,
        callLLM: callLLM,
        allowedTools: agentMode === 'plan' ? ['readFile', 'listDirectory', 'searchFiles', 'searchContent', 'pathExists', 'think', 'refinePlan'] : allowedTools,
        workspaceRoot: workspaceRoot,
        agentMode: agentMode,
        maxTokenBudget: Math.max(0, state.tokenBudget - state.tokensUsed),
      });
    } catch (e) {
      onEvent('continuous-error', { phase: state.phase, error: e.message || String(e) });
      break;
    }

    state.tokensUsed += phaseResult.totalTokens || 0;
    state.phaseHistory.push({ phase: state.phase, tokens: phaseResult.totalTokens || 0, ok: phaseResult.ok });

    var content = phaseResult.content || '';

    if (state.phase === 'plan') {
      var steps = parsePlanFromContent(content);
      if (steps.length > 0) {
        state.currentPlan = steps;
        onEvent('continuous-plan', { steps: steps });
        state.phase = 'implement';
      } else {
        state.phase = 'implement';
        state.currentPlan = [task];
      }
    } else if (state.phase === 'implement') {
      if (state.currentPlan && state.completedSteps.length < state.currentPlan.length) {
        state.completedSteps.push(state.currentPlan[state.completedSteps.length]);
      }

      if (phaseResult.toolTrace) {
        phaseResult.toolTrace.forEach(function (t) {
          if ((t.tool === 'writeFile' || t.tool === 'createFile') && t.args?.path) {
            if (state.modifiedFiles.indexOf(t.args.path) < 0) state.modifiedFiles.push(t.args.path);
          }
        });
      }

      var allStepsDone = state.currentPlan && state.completedSteps.length >= state.currentPlan.length;
      if (allStepsDone || tier === 'wrapup') {
        state.phase = 'verify';
      }
    } else if (state.phase === 'verify') {
      state.verifyResults = parseVerifyResults(content);
      var allPassed = state.verifyResults.every(function (r) { return r.passed; });
      onEvent('continuous-verify', { results: state.verifyResults, allPassed: allPassed });

      if (allPassed) {
        state.phase = 'done';
      } else if (state.debugAttempts < state.maxDebugAttempts && tier !== 'wrapup') {
        state.phase = 'debug';
        state.debugAttempts++;
      } else {
        state.phase = 'done';
      }
    } else if (state.phase === 'debug') {
      state.phase = 'verify';
    }

    if (state.phase === 'done') break;
  }

  var finalReport = buildFinalReport(state);
  onEvent('continuous-done', finalReport);
  return finalReport;
}

function buildFinalReport(state) {
  var passCount = state.verifyResults.filter(function (r) { return r.passed; }).length;
  var totalChecks = state.verifyResults.length;
  var confidence = totalChecks === 0 ? 'unknown' :
    passCount === totalChecks ? 'high' :
    passCount >= totalChecks * 0.7 ? 'medium' : 'low';

  return {
    ok: true,
    phase: state.phase,
    tokensUsed: state.tokensUsed,
    tokenBudget: state.tokenBudget,
    planSteps: state.currentPlan || [],
    completedSteps: state.completedSteps,
    modifiedFiles: state.modifiedFiles,
    verifyResults: state.verifyResults,
    debugAttempts: state.debugAttempts,
    phaseHistory: state.phaseHistory,
    confidence: confidence,
    summary: 'Completed ' + state.completedSteps.length + '/' + (state.currentPlan ? state.currentPlan.length : 0) + ' steps. ' +
      state.modifiedFiles.length + ' files modified. ' +
      passCount + '/' + totalChecks + ' verification checks passed. ' +
      'Confidence: ' + confidence + '. ' +
      'Tokens: ' + state.tokensUsed + '/' + state.tokenBudget + ' (' + Math.round((state.tokensUsed / state.tokenBudget) * 100) + '%).',
  };
}

export { runContinuousAgent };
