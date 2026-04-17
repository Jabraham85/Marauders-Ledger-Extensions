/* =========================================================================
 *  Custom Agents — CRUD for user-defined agent definitions.
 *  Stored in localStorage['ledger_custom_agents'] as a JSON array.
 * ========================================================================= */

var STORAGE_KEY = 'ledger_custom_agents';

var AGENT_ICON_OPTIONS = [
  { id: 'robot', label: 'Robot', emoji: '\u{1F916}' },
  { id: 'shield', label: 'Shield', emoji: '\u{1F6E1}' },
  { id: 'hammer', label: 'Hammer', emoji: '\u{1F528}' },
  { id: 'magnify', label: 'Search', emoji: '\u{1F50D}' },
  { id: 'pencil', label: 'Writer', emoji: '\u{270F}' },
  { id: 'lightning', label: 'Fast', emoji: '\u{26A1}' },
  { id: 'brain', label: 'Brain', emoji: '\u{1F9E0}' },
  { id: 'star', label: 'Star', emoji: '\u{2B50}' },
  { id: 'fire', label: 'Fire', emoji: '\u{1F525}' },
  { id: 'gear', label: 'Gear', emoji: '\u{2699}' },
  { id: 'book', label: 'Book', emoji: '\u{1F4D6}' },
  { id: 'bug', label: 'Bug', emoji: '\u{1F41B}' },
  { id: 'palette', label: 'Art', emoji: '\u{1F3A8}' },
  { id: 'test', label: 'Test', emoji: '\u{1F9EA}' },
  { id: 'lock', label: 'Security', emoji: '\u{1F512}' },
];

function iconEmoji(iconId) {
  var found = AGENT_ICON_OPTIONS.find(function (o) { return o.id === iconId; });
  return found ? found.emoji : '\u{1F916}';
}

function loadCustomAgents() {
  try {
    var raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn('[CustomAgents] Failed to load:', e);
    return [];
  }
}

function saveCustomAgents(list) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list || []));
  } catch (e) {
    console.warn('[CustomAgents] Failed to save:', e);
  }
}

function generateId(name) {
  return (name || 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) + '-' + Date.now().toString(36);
}

function createAgent(agent) {
  var list = loadCustomAgents();
  var entry = {
    id: generateId(agent.name),
    name: String(agent.name || 'Unnamed Agent').trim(),
    icon: agent.icon || 'robot',
    systemPrompt: String(agent.systemPrompt || '').trim(),
    allowedTools: agent.allowedTools || 'all',
    rules: String(agent.rules || '').trim(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  list.push(entry);
  saveCustomAgents(list);
  return entry;
}

function updateAgent(id, changes) {
  var list = loadCustomAgents();
  var idx = list.findIndex(function (a) { return a.id === id; });
  if (idx < 0) return null;
  list[idx] = Object.assign({}, list[idx], changes, { updatedAt: Date.now() });
  saveCustomAgents(list);
  return list[idx];
}

function deleteAgent(id) {
  var list = loadCustomAgents();
  var filtered = list.filter(function (a) { return a.id !== id; });
  saveCustomAgents(filtered);
  return filtered;
}

export {
  AGENT_ICON_OPTIONS,
  iconEmoji,
  loadCustomAgents,
  saveCustomAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  STORAGE_KEY,
};
