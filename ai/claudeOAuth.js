/* =========================================================================
 *  Claude OAuth (PKCE) — Sign-in with Claude.ai (Pro/Max)
 *
 *  Flow:
 *    1. startOAuthFlow() — generate PKCE verifier+challenge, build authorize URL,
 *       open it in the system browser, and stash {verifier, state} in localStorage
 *       under PENDING_KEY so completeOAuthFlow can find them.
 *    2. User logs in on claude.ai. Claude redirects to
 *       https://console.anthropic.com/oauth/code/callback?code=<code>&state=<state>
 *       (or shows a screen with the code as `code#state`). User copies and pastes.
 *    3. completeOAuthFlow(rawCode) — splits "code#state", validates state against
 *       the pending entry, and POSTs to the token endpoint via Tauri http_request.
 *       On success, stores {access_token, refresh_token, expires_at} under TOKEN_KEY.
 *    4. getValidAccessToken() — returns a non-expired token, auto-refreshing if
 *       within REFRESH_THRESHOLD_MS of expiry.
 *
 *  IMPORTANT: The CLIENT_ID below is Claude Code's first-party OAuth client.
 *  Anthropic does not publish a public OAuth API for third-party apps. Using
 *  this client from outside Claude Code is a gray area — works today, may be
 *  revoked without notice. The UI surfaces this disclaimer to the user.
 *
 *  All steps emit tagged logs with prefix `[ClaudeOAuth:*]` for debugging.
 * ========================================================================= */

var CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
var AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
var TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
var REDIRECT_URI = 'https://console.anthropic.com/oauth/code/callback';
var SCOPES = 'org:create_api_key user:profile user:inference';

var PENDING_KEY = 'claudeOAuthPending';
var TOKEN_KEY = 'claudeOAuthTokens';

var REFRESH_THRESHOLD_MS = 5 * 60 * 1000; // refresh if <5min until expiry

// === DEBUG LOGGING =============================================================

function log() {
  try {
    var args = ['[ClaudeOAuth]'];
    for (var i = 0; i < arguments.length; i++) args.push(arguments[i]);
    console.log.apply(console, args);
  } catch (e) {}
}
function warn() {
  try {
    var args = ['[ClaudeOAuth]'];
    for (var i = 0; i < arguments.length; i++) args.push(arguments[i]);
    console.warn.apply(console, args);
  } catch (e) {}
}

// === PKCE HELPERS ==============================================================

function base64UrlEncode(bytes) {
  var binary = '';
  for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  var b64 = (typeof btoa === 'function') ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(len) {
  var bytes = new Uint8Array(len);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (var i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

async function sha256(text) {
  if (typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
    var enc = new TextEncoder().encode(text);
    var hash = await crypto.subtle.digest('SHA-256', enc);
    return new Uint8Array(hash);
  }
  throw new Error('SubtleCrypto not available — required for PKCE challenge');
}

async function generatePkceChallenge() {
  var verifier = base64UrlEncode(randomBytes(32));
  var hash = await sha256(verifier);
  var challenge = base64UrlEncode(hash);
  log('PKCE generated. verifier_len=' + verifier.length + ' challenge_len=' + challenge.length);
  return { verifier: verifier, challenge: challenge };
}

// === STORAGE ===================================================================

function readPending() {
  try {
    var raw = localStorage.getItem(PENDING_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function writePending(obj) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(obj)); } catch (e) {}
}
function clearPending() {
  try { localStorage.removeItem(PENDING_KEY); } catch (e) {}
}

function readTokens() {
  try {
    var raw = localStorage.getItem(TOKEN_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function writeTokens(tokens) {
  try { localStorage.setItem(TOKEN_KEY, JSON.stringify(tokens)); } catch (e) {}
}
function clearTokens() {
  try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
}

// === HTTP BRIDGE ===============================================================

function callTauri(cmd, args) {
  if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    return window.__TAURI__.core.invoke(cmd, args || {});
  }
  if (window.__TAURI__ && window.__TAURI__.invoke) {
    return window.__TAURI__.invoke(cmd, args || {});
  }
  return null;
}

function tauriHttp(url, method, headers, body) {
  var p = callTauri('http_request', { url: url, method: method, headers: headers, body: body });
  if (!p) return Promise.reject(new Error('Tauri http_request not available — Claude OAuth requires the Tauri build'));
  return p.then(function (res) {
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.body || '' };
  });
}

// === OAUTH FLOW ================================================================

async function startOAuthFlow() {
  log('Starting OAuth flow...');
  var pkce = await generatePkceChallenge();
  var state = base64UrlEncode(randomBytes(16));

  writePending({
    verifier: pkce.verifier,
    state: state,
    startedAt: Date.now(),
  });

  var url = AUTHORIZE_URL +
    '?client_id=' + encodeURIComponent(CLIENT_ID) +
    '&response_type=code' +
    '&redirect_uri=' + encodeURIComponent(REDIRECT_URI) +
    '&scope=' + encodeURIComponent(SCOPES) +
    '&code_challenge=' + encodeURIComponent(pkce.challenge) +
    '&code_challenge_method=S256' +
    '&state=' + encodeURIComponent(state);

  log('Authorize URL built (state=' + state.slice(0, 8) + '...). Opening browser...');

  var opened = false;
  try {
    var openRes = callTauri('open_external_url', { url: url });
    if (openRes && openRes.then) {
      await openRes;
      opened = true;
    }
  } catch (e) {
    warn('open_external_url failed:', e);
  }

  if (!opened) {
    try { window.open(url, '_blank'); opened = true; } catch (e) {}
  }

  return {
    ok: true,
    url: url,
    opened: opened,
    instructions: 'Sign in to claude.ai in the browser. After login, copy the FULL code from the URL bar (looks like "abc#xyz") and paste it back here.',
  };
}

async function completeOAuthFlow(rawCode) {
  log('Completing OAuth flow with code length=' + (rawCode || '').length);
  var pending = readPending();
  if (!pending || !pending.verifier) {
    return { ok: false, error: 'No pending sign-in. Click "Sign in with Claude" first.' };
  }

  var trimmed = String(rawCode || '').trim();
  if (!trimmed) return { ok: false, error: 'Code is empty.' };

  // Format: "code#state" — Claude shows this on the callback page.
  var code = trimmed;
  var receivedState = null;
  var hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    code = trimmed.slice(0, hashIdx);
    receivedState = trimmed.slice(hashIdx + 1);
  }

  // Some users may paste the full callback URL — extract just the code parameter.
  if (code.indexOf('?') >= 0 || code.indexOf('http') === 0) {
    try {
      var u = new URL(code.indexOf('http') === 0 ? code : 'https://x.example' + code);
      var qsCode = u.searchParams.get('code');
      var qsState = u.searchParams.get('state');
      if (qsCode) code = qsCode;
      if (qsState && !receivedState) receivedState = qsState;
    } catch (e) {}
  }

  if (receivedState && pending.state && receivedState !== pending.state) {
    warn('State mismatch! expected=' + pending.state.slice(0, 8) + '... got=' + receivedState.slice(0, 8) + '...');
    return { ok: false, error: 'State mismatch — possible CSRF. Start sign-in again.' };
  }

  log('Exchanging code for token...');
  var body = JSON.stringify({
    grant_type: 'authorization_code',
    code: code,
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
    code_verifier: pending.verifier,
    state: pending.state,
  });

  var headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };

  try {
    var res = await tauriHttp(TOKEN_URL, 'POST', headers, body);
    log('Token endpoint responded status=' + res.status);
    if (!res.ok) {
      var preview = (res.body || '').slice(0, 400);
      warn('Token exchange failed:', preview);
      return { ok: false, error: 'Token exchange failed (' + res.status + '): ' + preview };
    }
    var data = JSON.parse(res.body);
    if (!data.access_token) {
      return { ok: false, error: 'Token response missing access_token: ' + (res.body || '').slice(0, 200) };
    }
    var tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      token_type: data.token_type || 'Bearer',
      scope: data.scope || SCOPES,
      expires_at: Date.now() + ((data.expires_in || 3600) * 1000),
      issued_at: Date.now(),
    };
    writeTokens(tokens);
    clearPending();
    log('Token stored. Expires in ' + Math.round((tokens.expires_at - Date.now()) / 1000) + 's.');
    return { ok: true, expiresAt: tokens.expires_at, scope: tokens.scope };
  } catch (e) {
    warn('Token exchange threw:', e);
    return { ok: false, error: 'Token exchange error: ' + (e.message || e) };
  }
}

async function refreshAccessToken() {
  var tokens = readTokens();
  if (!tokens || !tokens.refresh_token) {
    return { ok: false, error: 'No refresh token stored.' };
  }
  log('Refreshing access token...');
  var body = JSON.stringify({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: CLIENT_ID,
  });
  var headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  try {
    var res = await tauriHttp(TOKEN_URL, 'POST', headers, body);
    if (!res.ok) {
      var preview = (res.body || '').slice(0, 400);
      warn('Refresh failed:', res.status, preview);
      return { ok: false, error: 'Refresh failed (' + res.status + '): ' + preview };
    }
    var data = JSON.parse(res.body);
    if (!data.access_token) return { ok: false, error: 'Refresh response missing access_token' };
    var fresh = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || tokens.refresh_token,
      token_type: data.token_type || 'Bearer',
      scope: data.scope || tokens.scope,
      expires_at: Date.now() + ((data.expires_in || 3600) * 1000),
      issued_at: Date.now(),
    };
    writeTokens(fresh);
    log('Token refreshed. New expiry in ' + Math.round((fresh.expires_at - Date.now()) / 1000) + 's.');
    return { ok: true, expiresAt: fresh.expires_at };
  } catch (e) {
    warn('Refresh threw:', e);
    return { ok: false, error: 'Refresh error: ' + (e.message || e) };
  }
}

async function getValidAccessToken() {
  var tokens = readTokens();
  if (!tokens || !tokens.access_token) return { ok: false, error: 'Not signed in. Open AI Settings → Claude → Sign in.' };

  var msUntilExpiry = (tokens.expires_at || 0) - Date.now();
  if (msUntilExpiry > REFRESH_THRESHOLD_MS) {
    return { ok: true, accessToken: tokens.access_token, expiresAt: tokens.expires_at };
  }

  log('Token expiring soon (' + Math.round(msUntilExpiry / 1000) + 's). Refreshing.');
  var refreshed = await refreshAccessToken();
  if (!refreshed.ok) return refreshed;
  var fresh = readTokens();
  return { ok: true, accessToken: fresh.access_token, expiresAt: fresh.expires_at };
}

function getStatus() {
  var tokens = readTokens();
  if (!tokens || !tokens.access_token) return { signedIn: false };
  var msUntil = (tokens.expires_at || 0) - Date.now();
  return {
    signedIn: true,
    expiresAt: tokens.expires_at,
    issuedAt: tokens.issued_at,
    expiresInSec: Math.round(msUntil / 1000),
    scope: tokens.scope || '',
    hasRefreshToken: !!tokens.refresh_token,
  };
}

function signOut() {
  log('Signing out — clearing stored tokens.');
  clearTokens();
  clearPending();
  return { ok: true };
}

module.exports = {
  startOAuthFlow: startOAuthFlow,
  completeOAuthFlow: completeOAuthFlow,
  refreshAccessToken: refreshAccessToken,
  getValidAccessToken: getValidAccessToken,
  getStatus: getStatus,
  signOut: signOut,
  CLIENT_ID: CLIENT_ID,
  AUTHORIZE_URL: AUTHORIZE_URL,
  TOKEN_URL: TOKEN_URL,
  REDIRECT_URI: REDIRECT_URI,
};
