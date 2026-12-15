/* ==========================================================================
   Muddakir — Automatic Cloud Sync (Supabase)
   --------------------------------------------------------------------------
   Single user, any device. The cloud database is the source of truth:
   - every change is pushed automatically (no buttons)
   - other open devices receive it instantly (realtime) and re-draw
   - a fallback poll + refresh on tab focus covers flaky mobile connections
   Setup: see supabase-setup.sql and cloud-config.js
   ========================================================================== */

const CLOUD_ROW_ID = 'primary';
const CLOUD_TABLE = 'mudakkir_sync';
const POLL_MS = 10000;

let _cloudReady = false;      // true once the first cloud <-> local reconcile finished
let _cloudStatus = 'off';     // 'off' | 'connecting' | 'synced' | 'saving' | 'offline'
let _pushTimer = null;
let _pushInFlight = false;
let _pushAgain = false;
let _pendingRemote = null;
let _rtClient = null;

function _cfg() {
  const c = window.MUDAKKIR_CLOUD || {};
  const url = (c.url || '').replace(/\/+$/, '');
  return url && c.anonKey ? { url, key: c.anonKey } : null;
}

function getCloudStatus() { return _cloudStatus; }

function _setStatus(s) {
  _cloudStatus = s;
  const el = document.getElementById('cloud-sync-status');
  if (el) el.textContent = _statusLabel();
}

function _statusLabel() {
  return {
    off: '⚪ Cloud sync not configured',
    connecting: '🟡 Connecting…',
    synced: '🟢 Synced — changes appear on all your devices automatically',
    saving: '🟡 Saving…',
    offline: '🔴 Offline — will sync automatically when back online'
  }[_cloudStatus];
}

async function _rest(method, query, body, keepalive) {
  const cfg = _cfg();
  if (!cfg) throw new Error('not configured');
  const headers = {
    apikey: cfg.key,
    Authorization: 'Bearer ' + cfg.key,
    'Content-Type': 'application/json'
  };
  if (method === 'POST') headers.Prefer = 'resolution=merge-duplicates,return=minimal';
  const res = await fetch(`${cfg.url}/rest/v1/${CLOUD_TABLE}${query}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    keepalive: !!keepalive,
    cache: 'no-store'
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return method === 'GET' ? res.json() : null;
}

async function _fetchCloudState() {
  const rows = await _rest('GET', `?id=eq.${CLOUD_ROW_ID}&select=data`);
  return rows && rows[0] && rows[0].data && rows[0].data.version ? rows[0].data : null;
}

async function _writeCloudState(state, keepalive) {
  await _rest('POST', '?on_conflict=id', {
    id: CLOUD_ROW_ID,
    data: state,
    updated_at: new Date().toISOString()
  }, keepalive);
}

/** Called by StateManager.save(): schedules an automatic upload. */
function pushToCloud(state) {
  if (!_cfg() || !_cloudReady) return; // never push before the first reconcile (protects cloud data)
  clearTimeout(_pushTimer);
  _setStatus('saving');
  _pushTimer = setTimeout(_flushPush, 500);
}

async function _flushPush(keepalive) {
  if (_pushInFlight) { _pushAgain = true; return; }
  _pushInFlight = true;
  try {
    await _writeCloudState(db.getState(), keepalive);
    _setStatus('synced');
  } catch (e) {
    _setStatus('offline');
    clearTimeout(_pushTimer);
    _pushTimer = setTimeout(_flushPush, 5000); // retry automatically
  } finally {
    _pushInFlight = false;
    if (_pushAgain) { _pushAgain = false; _flushPush(); }
  }
}

function _revOf(s) { return (s && s._rev) || 0; }

function _uiBusy() {
  return !!document.querySelector('.modal-overlay:not(.hidden)');
}

/** Apply newer cloud data to this device and redraw. */
function _applyRemote(state) {
  if (_revOf(state) <= _revOf(db.getState())) return;
  if (_uiBusy()) { _pendingRemote = state; return; } // don't yank a form from under you
  _pendingRemote = null;
  db.applyRemote(state);
  if (typeof window.__rerender === 'function') window.__rerender();
  if (typeof updateStreaksDisplay === 'function') updateStreaksDisplay();
}

async function _pullAndReconcile() {
  const cloud = await _fetchCloudState();
  const local = db.getState();
  if (!cloud) {
    // Nothing in the cloud yet: upload this device's data (unless it's just an untouched fresh start)
    if (!db.isPristine) await _writeCloudState(local);
  } else if (_revOf(cloud) > _revOf(local)) {
    _applyRemote(cloud);
  } else if (_revOf(local) > _revOf(cloud)) {
    await _writeCloudState(local);
  }
  _setStatus('synced');
}

async function _safeReconcile() {
  if (!_cfg()) return;
  try {
    await _pullAndReconcile();
    _cloudReady = true;
  } catch (e) {
    _setStatus('offline');
  }
}

function startCloudSync() {
  if (!_cfg()) { _setStatus('off'); return; }
  _setStatus('connecting');

  _safeReconcile();

  // Instant updates from your other devices
  try {
    if (window.supabase && window.supabase.createClient) {
      const cfg = _cfg();
      _rtClient = window.supabase.createClient(cfg.url, cfg.key);
      _rtClient
        .channel('mudakkir_sync_live')
        .on('postgres_changes', { event: '*', schema: 'public', table: CLOUD_TABLE }, (payload) => {
          const s = payload && payload.new && payload.new.data;
          if (s && s.version) _applyRemote(s);
        })
        .subscribe();
    }
  } catch (e) { /* polling below still keeps things in sync */ }

  // Safety net: poll + refresh when you come back to the tab/app
  setInterval(() => {
    if (document.visibilityState === 'visible') _safeReconcile();
    if (_pendingRemote && !_uiBusy()) _applyRemote(_pendingRemote);
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') _safeReconcile();
    else if (_cloudReady && _pushTimer) { clearTimeout(_pushTimer); _flushPush(true); } // flush on leave
  });
  window.addEventListener('focus', _safeReconcile);
  window.addEventListener('online', _safeReconcile);
  window.addEventListener('pagehide', () => {
    if (_cloudReady && _pushTimer) { clearTimeout(_pushTimer); _flushPush(true); }
  });
}
