/* =========================================================================
 *  Agent Tools — Tool definitions, schemas, and executors for the
 *  agentic AI loop. Each tool maps to existing Tauri / appAPI primitives.
 *
 *  WORKSPACE SANDBOX: All path-based tools are confined to the active
 *  workspace root. Paths outside the workspace are rejected before any
 *  I/O occurs. runCommand sets its CWD to the workspace and blocks
 *  shell patterns that escape the boundary.
 * ========================================================================= */

import {
  acquireLock,
  releaseLock,
  readWorkingCopy,
  writeWorkingCopy,
} from './fileLockManager.js';

import { queryIndex, updateFile as trigramUpdateFile } from './trigramIndex.js';

var MAX_FILE_CHARS = 60000;
var MAX_DIR_ENTRIES = 200;
var MAX_SEARCH_CHARS = 40000;
var MAX_COMMAND_OUTPUT = 20000;
var LOCK_RETRY_MS = 30000;
var LOCK_MAX_RETRIES = 3;

// ---------------------------------------------------------------------------
//  Workspace sandbox — module-level root, set once before each agent loop
// ---------------------------------------------------------------------------

var _workspaceRoot = '';
var _workspaceRootOrigCase = '';
var _currentAgentId = 'default';

function setWorkspaceRoot(root) {
  _workspaceRootOrigCase = String(root || '').replace(/\//g, '\\').replace(/\\+$/, '');
  _workspaceRoot = _normPath(root || '');
  if (_workspaceRoot) console.log('[Sandbox] Workspace root set:', _workspaceRoot);
}

function getWorkspaceRoot() {
  return _workspaceRootOrigCase || _workspaceRoot;
}

function setAgentId(id) {
  _currentAgentId = String(id || 'default');
}

function getAgentId() {
  return _currentAgentId;
}

function _normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function _resolvedNorm(p) {
  var raw = String(p || '').replace(/\//g, '\\');
  var parts = raw.split('\\');
  var resolved = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] === '..') { resolved.pop(); }
    else if (parts[i] !== '.' && parts[i] !== '') { resolved.push(parts[i]); }
  }
  var out = resolved.join('\\');
  if (/^[a-zA-Z]:/.test(raw)) return out.toLowerCase();
  return out.toLowerCase();
}

function _isInsideWorkspace(inputPath) {
  if (!_workspaceRoot) return true;
  var norm = _resolvedNorm(inputPath);
  return norm === _workspaceRoot || norm.indexOf(_workspaceRoot + '\\') === 0;
}

function _assertWorkspace(inputPath, toolName) {
  if (!_workspaceRoot) return;
  if (!_isInsideWorkspace(inputPath)) {
    console.warn('[Sandbox:BLOCKED] ' + toolName + ' tried to access outside workspace:', inputPath, '| root:', _workspaceRoot);
    throw new Error('SANDBOX: Path "' + inputPath + '" is outside the workspace. All operations must stay within: ' + _workspaceRoot);
  }
}

// ---------------------------------------------------------------------------
//  Tool registry
// ---------------------------------------------------------------------------

var TOOLS = {
  readFile: {
    name: 'readFile',
    description: 'Read the contents of a file at the given path. Returns the text content. The path MUST be inside the active workspace. If the file has a working copy from a current editing session, that version is returned.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file to read (must be inside the workspace).' },
      },
      required: ['path'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'readFile');
      try {
        var wipContent = await readWorkingCopy(path, _currentAgentId);
        var text = wipContent != null ? wipContent : await _invoke('marketplace_read_text_file', { path: path });
        if (text == null) return { ok: false, error: 'File not found or empty: ' + path };
        var truncated = text.length > MAX_FILE_CHARS;
        return {
          ok: true,
          content: truncated ? text.slice(0, MAX_FILE_CHARS) + '\n\n[...truncated at ' + MAX_FILE_CHARS + ' chars]' : text,
          charCount: text.length,
          truncated: truncated,
          fromWorkingCopy: wipContent != null,
        };
      } catch (e) {
        return { ok: false, error: 'Failed to read file: ' + (e.message || e) };
      }
    },
  },

  writeFile: {
    name: 'writeFile',
    description: 'Write content to a file, creating it if it does not exist or overwriting if it does. The path MUST be inside the active workspace. Uses copy-on-write locking for safe concurrent editing.',
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file to write (must be inside the workspace).' },
        content: { type: 'string', description: 'The full text content to write to the file.' },
      },
      required: ['path', 'content'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      var content = args.content != null ? String(args.content) : '';
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'writeFile');

      for (var attempt = 0; attempt < LOCK_MAX_RETRIES; attempt++) {
        var lockResult = await acquireLock(path, _currentAgentId);
        if (lockResult.locked) {
          console.log('[writeFile] File locked by', lockResult.holder, '— waiting', LOCK_RETRY_MS / 1000, 's (attempt', attempt + 1 + ')');
          if (attempt < LOCK_MAX_RETRIES - 1) {
            await new Promise(function (r) { setTimeout(r, LOCK_RETRY_MS); });
            continue;
          }
          return { ok: false, error: 'File "' + path + '" is currently being edited by agent "' + lockResult.holder + '". Try again in 30-60 seconds.', retryAfterMs: LOCK_RETRY_MS };
        }
        break;
      }

      try {
        await writeWorkingCopy(path, _currentAgentId, content);
        try { trigramUpdateFile(path, content); } catch (e) { /* non-critical */ }
        return { ok: true, path: path, bytesWritten: content.length, workingCopy: true };
      } catch (e) {
        return { ok: false, error: 'Failed to write file: ' + (e.message || e) };
      }
    },
  },

  listDirectory: {
    name: 'listDirectory',
    description: 'List all files and folders in a directory. The path MUST be inside the active workspace.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the directory to list (must be inside the workspace).' },
      },
      required: ['path'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'listDirectory');
      try {
        var entries = await _invoke('marketplace_read_dir', { path: path });
        if (!Array.isArray(entries)) return { ok: false, error: 'Not a directory or cannot read: ' + path };
        var capped = entries.length > MAX_DIR_ENTRIES;
        var list = entries.slice(0, MAX_DIR_ENTRIES).map(function (e) {
          return { name: e.name || e, isDir: !!e.is_dir, size: e.size || 0 };
        });
        return { ok: true, path: path, entries: list, totalEntries: entries.length, truncated: capped };
      } catch (e) {
        return { ok: false, error: 'Failed to list directory: ' + (e.message || e) };
      }
    },
  },

  pathExists: {
    name: 'pathExists',
    description: 'Check whether a file or directory exists at the given path. The path MUST be inside the active workspace.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to check (must be inside the workspace).' },
      },
      required: ['path'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'pathExists');
      try {
        var exists = await _invoke('marketplace_path_exists', { path: path });
        return { ok: true, path: path, exists: !!exists };
      } catch (e) {
        return { ok: false, error: 'Failed to check path: ' + (e.message || e) };
      }
    },
  },

  searchFiles: {
    name: 'searchFiles',
    description: 'Search for files matching a name pattern in a directory tree. The directory MUST be inside the active workspace.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Root directory to search in (must be inside the workspace).' },
        pattern: { type: 'string', description: 'Filename pattern to match (e.g. "*.jsx", "manifest.json", "*.test.*").' },
        maxResults: { type: 'number', description: 'Maximum number of results to return. Default 50.' },
      },
      required: ['directory', 'pattern'],
    },
    async execute(args) {
      var dir = String(args.directory || '').trim();
      var pattern = String(args.pattern || '').trim();
      var maxResults = Math.min(Number(args.maxResults) || 50, 200);
      if (!dir || !pattern) return { ok: false, error: 'directory and pattern are required' };
      _assertWorkspace(dir, 'searchFiles');
      try {
        var script = '$results = Get-ChildItem -Path "' + _psEscape(dir) + '" -Recurse -Filter "' + _psEscape(pattern) + '" -ErrorAction SilentlyContinue | Select-Object -First ' + maxResults + ' | ForEach-Object { $_.FullName }; $results -join "`n"';
        var output = await _invoke('run_powershell', { script: script });
        var lines = _psOutput(output).trim().split('\n').filter(Boolean);
        return { ok: true, matches: lines, count: lines.length };
      } catch (e) {
        return { ok: false, error: 'Search failed: ' + (e.message || e) };
      }
    },
  },

  searchContent: {
    name: 'searchContent',
    description: 'Search for text content inside files (like grep). The directory MUST be inside the active workspace.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Root directory to search in (must be inside the workspace).' },
        pattern: { type: 'string', description: 'Text or regex pattern to search for in file contents.' },
        fileFilter: { type: 'string', description: 'Optional file extension filter (e.g. "*.jsx", "*.js"). Default: all text files.' },
        maxResults: { type: 'number', description: 'Maximum number of matching lines. Default 40.' },
      },
      required: ['directory', 'pattern'],
    },
    async execute(args) {
      var dir = String(args.directory || '').trim();
      var pattern = String(args.pattern || '').trim();
      var fileFilter = String(args.fileFilter || '').trim();
      var maxResults = Math.min(Number(args.maxResults) || 40, 100);
      if (!dir || !pattern) return { ok: false, error: 'directory and pattern are required' };
      _assertWorkspace(dir, 'searchContent');
      try {
        var candidates = queryIndex(pattern);
        var usedIndex = candidates.length > 0 && candidates.length < 500;
        var script;
        if (usedIndex) {
          var filePaths = candidates.slice(0, 200).map(function (f) { return '"' + _psEscape(f) + '"'; }).join(',');
          script = 'Select-String -Path ' + filePaths + ' -Pattern "' + _psEscape(pattern) + '" -ErrorAction SilentlyContinue | Select-Object -First ' + maxResults + ' | ForEach-Object { "$($_.Path):$($_.LineNumber): $($_.Line.TrimStart())" }';
        } else {
          var includeClause = fileFilter ? ' -Include "' + _psEscape(fileFilter) + '"' : ' -Include "*.js","*.jsx","*.ts","*.tsx","*.json","*.css","*.md","*.txt","*.mjs","*.cjs"';
          script = 'Get-ChildItem -Path "' + _psEscape(dir) + '" -Recurse' + includeClause + ' -ErrorAction SilentlyContinue | Select-String -Pattern "' + _psEscape(pattern) + '" -ErrorAction SilentlyContinue | Select-Object -First ' + maxResults + ' | ForEach-Object { "$($_.Path):$($_.LineNumber): $($_.Line.TrimStart())" }';
        }
        var output = await _invoke('run_powershell', { script: script });
        var text = _psOutput(output).trim();
        if (text.length > MAX_SEARCH_CHARS) text = text.slice(0, MAX_SEARCH_CHARS) + '\n[...truncated]';
        var lines = text.split('\n').filter(Boolean);
        return { ok: true, matches: lines, count: lines.length, usedTrigramIndex: usedIndex, candidateCount: usedIndex ? candidates.length : undefined };
      } catch (e) {
        return { ok: false, error: 'Content search failed: ' + (e.message || e) };
      }
    },
  },

  runCommand: {
    name: 'runCommand',
    description: 'Execute a PowerShell command INSIDE the workspace directory and return its output. The command is automatically run with Set-Location to the workspace root. Commands that try to escape the workspace or access system directories are blocked. Use for build tools, git, npm, or project-scoped operations.',
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The PowerShell command or script to execute. It runs with CWD set to the workspace root. Do NOT use absolute paths outside the workspace.' },
      },
      required: ['command'],
    },
    async execute(args) {
      var command = String(args.command || '').trim();
      if (!command) return { ok: false, error: 'command is required' };

      var violation = _detectCommandEscape(command);
      if (violation) {
        console.warn('[Sandbox:BLOCKED] runCommand blocked:', violation, '| cmd:', command);
        return { ok: false, error: 'SANDBOX: Command blocked — ' + violation + '. All commands must operate within the workspace.' };
      }

      var wsRoot = _workspaceRootOrigCase || '';
      var wrappedScript = command;
      if (wsRoot) {
        wrappedScript = 'Set-Location -LiteralPath "' + _psEscape(wsRoot) + '"; ' + command;
      }

      try {
        var output = await _invoke('run_powershell', { script: wrappedScript });
        var psResult = _psOutput(output);
        var stderr = (output && output.stderr) || '';
        var text = (psResult + (stderr ? '\n[STDERR] ' + stderr : '')).trim();
        var truncated = text.length > MAX_COMMAND_OUTPUT;
        if (truncated) text = text.slice(0, MAX_COMMAND_OUTPUT) + '\n[...truncated at ' + MAX_COMMAND_OUTPUT + ' chars]';
        return { ok: true, output: text, truncated: truncated, workingDir: wsRoot || '(none)', exitCode: output?.exit_code };
      } catch (e) {
        return { ok: false, error: 'Command failed: ' + (e.message || e) };
      }
    },
  },

  createDirectory: {
    name: 'createDirectory',
    description: 'Create a new directory (including parent directories if needed). The path MUST be inside the active workspace.',
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the directory to create (must be inside the workspace).' },
      },
      required: ['path'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'createDirectory');
      try {
        await _invoke('run_powershell', { script: 'New-Item -ItemType Directory -Force -Path "' + _psEscape(path) + '" | Out-Null' });
        return { ok: true, path: path };
      } catch (e) {
        return { ok: false, error: 'Failed to create directory: ' + (e.message || e) };
      }
    },
  },

  deleteFile: {
    name: 'deleteFile',
    description: 'Delete a file at the given path. Does NOT delete directories. The path MUST be inside the active workspace.',
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the file to delete (must be inside the workspace).' },
      },
      required: ['path'],
    },
    async execute(args) {
      var path = String(args.path || '').trim();
      if (!path) return { ok: false, error: 'path is required' };
      _assertWorkspace(path, 'deleteFile');
      try {
        await _invoke('run_powershell', { script: 'Remove-Item -Path "' + _psEscape(path) + '" -Force -ErrorAction Stop' });
        return { ok: true, path: path };
      } catch (e) {
        return { ok: false, error: 'Failed to delete file: ' + (e.message || e) };
      }
    },
  },
  generateImage: {
    name: 'generateImage',
    description: 'Generate an image from a detailed text description using the configured AI provider. Returns a data URL of the generated image. Works with Luna and OpenAI providers.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed text description of the image to generate. Be specific about style, content, colors, and composition.' },
        size: { type: 'string', enum: ['256x256', '512x512', '1024x1024'], description: 'Optional: Desired image size. Default is 512x512.' },
      },
      required: ['prompt'],
    },
    async execute(args) {
      var prompt = String(args.prompt || '').trim();
      if (!prompt) return { ok: false, error: 'prompt is required' };
      try {
        var api = window.appAPI || window.electronAPI;
        if (!api?.aiGenerateImage) return { ok: false, error: 'Image generation not available (requires Luna or OpenAI provider)' };
        var result = await api.aiGenerateImage(prompt, { size: args.size || '512x512' });
        if (!result.ok) return { ok: false, error: result.error || 'Image generation failed' };
        return { ok: true, imageUrl: result.imageUrl, revisedPrompt: result.revised_prompt || '', _isImage: true };
      } catch (e) {
        return { ok: false, error: 'Image generation failed: ' + (e.message || e) };
      }
    },
  },

  think: {
    name: 'think',
    description: 'A reasoning tool for planning and reflection. Use this to think through problems, plan multi-step approaches, or evaluate results before taking action. No side effects — your thought is recorded and returned.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        thought: { type: 'string', description: 'Your reasoning, analysis, plan, or reflection.' },
      },
      required: ['thought'],
    },
    async execute(args) {
      var thought = String(args.thought || '').trim();
      if (!thought) return { ok: false, error: 'thought is required' };
      console.log('[Agent:Think]', thought.slice(0, 200) + (thought.length > 200 ? '...' : ''));
      return { ok: true, thought: thought };
    },
  },

  refinePlan: {
    name: 'refinePlan',
    description: 'Rewrite your current approach or strategy. Use when your initial plan is not working after 2-3 attempts, or when you discover new information that changes the approach. The refined plan will guide your subsequent actions.',
    requiresConfirmation: false,
    parameters: {
      type: 'object',
      properties: {
        originalPlan: { type: 'string', description: 'Brief summary of what you were trying to do.' },
        issue: { type: 'string', description: 'What went wrong or what new information you discovered.' },
        revisedPlan: { type: 'string', description: 'Your new approach going forward.' },
      },
      required: ['revisedPlan'],
    },
    async execute(args) {
      var revised = String(args.revisedPlan || '').trim();
      if (!revised) return { ok: false, error: 'revisedPlan is required' };
      console.log('[Agent:RefinePlan]', revised.slice(0, 200) + (revised.length > 200 ? '...' : ''));
      return {
        ok: true,
        refinedPlan: revised,
        originalPlan: args.originalPlan || '',
        issue: args.issue || '',
        _isRefinePlan: true,
      };
    },
  },
};

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

function _invoke(cmd, args) {
  var api = window.appAPI || window.electronAPI;
  if (api && typeof api.tauriInvoke === 'function') return api.tauriInvoke(cmd, args);
  if (window.__TAURI__?.core?.invoke) return window.__TAURI__.core.invoke(cmd, args);
  return Promise.reject(new Error('Tauri invoke not available'));
}

function _psEscape(s) {
  return String(s || '').replace(/"/g, '`"').replace(/\$/g, '`$');
}

function _psOutput(result) {
  if (result && typeof result === 'object' && 'stdout' in result) return result.stdout || '';
  return String(result || '');
}

function _detectCommandEscape(command) {
  var lc = command.toLowerCase().replace(/\s+/g, ' ');

  var BLOCKED_PATTERNS = [
    { pat: /\bformat\s*-?\s*(c|d|e|f):/i, reason: 'Format drive command detected' },
    { pat: /\brm\s+-rf\s+[\/\\]/i, reason: 'Recursive delete from root' },
    { pat: /\bremove-item\b[^;]*-recurse[^;]*[a-z]:\\/i, reason: 'Recursive delete with drive path' },
    { pat: /\b(stop|restart)-(computer|service)\b/i, reason: 'System management command' },
    { pat: /\breg\s+(add|delete|import|export)\b/i, reason: 'Registry modification' },
    { pat: /\bnet\s+(user|localgroup|share)\b/i, reason: 'User/group/share management' },
    { pat: /\b(new|set)-service\b/i, reason: 'Service management' },
    { pat: /\bschtasks\b/i, reason: 'Task scheduler access' },
    { pat: /\b(invoke-webrequest|invoke-restmethod|curl|wget|iwr|irm)\b/i, reason: 'Network request (potential exfiltration)' },
    { pat: /\bstart-process\b[^;]*-verb\s+runas/i, reason: 'Elevation attempt' },
    { pat: /\b(set-executionpolicy|unblock-file)\b/i, reason: 'Execution policy change' },
  ];

  for (var i = 0; i < BLOCKED_PATTERNS.length; i++) {
    if (BLOCKED_PATTERNS[i].pat.test(command)) return BLOCKED_PATTERNS[i].reason;
  }

  if (_workspaceRoot) {
    var driveLetterMatch = command.match(/([a-zA-Z]):\\/g);
    if (driveLetterMatch) {
      var wsNorm = _workspaceRoot;
      for (var j = 0; j < driveLetterMatch.length; j++) {
        var absPath = command.slice(command.indexOf(driveLetterMatch[j]));
        var endIdx = absPath.search(/[\s;"'|>]/);
        if (endIdx > 0) absPath = absPath.slice(0, endIdx);
        absPath = absPath.replace(/"/g, '').replace(/'/g, '');
        if (!_isInsideWorkspace(absPath)) {
          return 'Absolute path "' + absPath + '" is outside the workspace';
        }
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
//  OpenAI function-calling schema builder (Mode A)
// ---------------------------------------------------------------------------

function getOpenAIToolSchemas() {
  var toolNames = Object.keys(TOOLS);
  return toolNames.map(function (name) {
    var t = TOOLS[name];
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    };
  });
}

// ---------------------------------------------------------------------------
//  Prompt-based tool descriptions (Mode B fallback)
// ---------------------------------------------------------------------------

function getPromptToolDescriptions(allowedTools) {
  var toolNames = Object.keys(TOOLS);
  if (allowedTools && allowedTools !== 'all') {
    toolNames = toolNames.filter(function (n) { return allowedTools.indexOf(n) >= 0; });
  }
  var lines = ['You have access to the following tools. To use a tool, output a tool-call block:\n'];
  lines.push('```tool-call');
  lines.push('{"tool": "<tool_name>", "args": {<arguments>}}');
  lines.push('```\n');
  lines.push('You may call multiple tools in sequence. After each tool-call block, wait for the result before continuing.\n');
  lines.push('Available tools:\n');
  for (var i = 0; i < toolNames.length; i++) {
    var t = TOOLS[toolNames[i]];
    var params = Object.keys(t.parameters.properties || {}).map(function (p) {
      var prop = t.parameters.properties[p];
      var req = (t.parameters.required || []).indexOf(p) >= 0 ? ' (required)' : ' (optional)';
      return '    - ' + p + ': ' + prop.description + req;
    }).join('\n');
    lines.push('  ' + t.name + (t.requiresConfirmation ? ' [REQUIRES CONFIRMATION]' : ''));
    lines.push('    ' + t.description);
    if (params) lines.push('    Parameters:\n' + params);
    lines.push('');
  }
  lines.push('For tools marked [REQUIRES CONFIRMATION], the user will be asked to approve before execution.');
  lines.push('After using tools, provide your final answer based on the results.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
//  Parse tool calls from text (Mode B)
// ---------------------------------------------------------------------------

function parseToolCallsFromText(text) {
  var calls = [];
  var regex = /```tool-call\s*\n?([\s\S]*?)(?:```|$)/g;
  var match;
  while ((match = regex.exec(text)) !== null) {
    var raw = match[1].trim();
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.tool) {
        calls.push({ name: parsed.tool, arguments: parsed.args || {} });
      }
    } catch (e) {
      console.warn('[Agent:Tool] Failed to parse tool-call block:', raw, e);
    }
  }
  return calls;
}

// ---------------------------------------------------------------------------
//  Execute a single tool call
// ---------------------------------------------------------------------------

async function executeTool(toolCall, allowedTools) {
  var name = toolCall.name || toolCall.function?.name || '';
  var args = toolCall.arguments || {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch (e) { args = {}; }
  }

  if (allowedTools && allowedTools !== 'all' && allowedTools.indexOf(name) < 0) {
    return { ok: false, error: 'Tool "' + name + '" is not allowed for this agent.', toolName: name };
  }

  var tool = TOOLS[name];
  if (!tool) return { ok: false, error: 'Unknown tool: ' + name, toolName: name };

  var t0 = performance.now();
  console.log('[Agent:Tool] Executing:', name, args);
  try {
    var result = await tool.execute(args);
    var elapsed = Math.round(performance.now() - t0);
    console.log('[Agent:Tool] Result:', name, '(' + elapsed + 'ms)', result.ok ? 'OK' : 'FAIL');
    return Object.assign({ toolName: name, elapsed: elapsed }, result);
  } catch (e) {
    var elapsed2 = Math.round(performance.now() - t0);
    console.error('[Agent:Tool] Error:', name, e);
    return { ok: false, error: String(e.message || e), toolName: name, elapsed: elapsed2 };
  }
}

// ---------------------------------------------------------------------------
//  Exports
// ---------------------------------------------------------------------------

export {
  TOOLS,
  getOpenAIToolSchemas,
  getPromptToolDescriptions,
  parseToolCallsFromText,
  executeTool,
  setWorkspaceRoot,
  getWorkspaceRoot,
  setAgentId,
  getAgentId,
  MAX_FILE_CHARS,
  MAX_DIR_ENTRIES,
  MAX_SEARCH_CHARS,
  MAX_COMMAND_OUTPUT,
};
