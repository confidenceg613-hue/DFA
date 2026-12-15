(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var state = { authed: false, sessions: [], timer: null, mapTimer: null };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatWhen(ts) {
    if (!ts) return '—';
    var date = new Date(ts);
    var diff = Math.round((Date.now() - ts) / 1000);
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.round(diff / 60) + 'm ago';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function showGate() {
    state.authed = false;
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (state.mapTimer) { clearInterval(state.mapTimer); state.mapTimer = null; }
    $('dash').classList.add('hidden');
    $('gate').classList.remove('hidden');
    $('codeInput').focus();
  }

  function showDash() {
    state.authed = true;
    $('gate').classList.add('hidden');
    $('dash').classList.remove('hidden');
    loadOverview();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(loadOverview, 5000);
  }

  function statusInfo(s) {
    if (s.status === 'revoked') return { cls: 'revoked', text: 'Revoked' };
    if (s.status === 'ended') return { cls: 'ended', text: 'Ended' };
    if (s.live) return { cls: 'live', text: 'Live' };
    if (s.stale) return { cls: 'stale', text: 'Stale' };
    return { cls: 'active', text: 'Active' };
  }

  function renderSessions() {
    var rows = $('sessionRows');
    var sessions = state.sessions || [];
    $('sessionCount').textContent = sessions.length + (sessions.length === 1 ? ' session' : ' sessions');

    if (!sessions.length) {
      rows.innerHTML = '<tr><td colspan="8" class="empty">No sessions yet. Share the main link to receive a consent grant.</td></tr>';
      return;
    }

    rows.innerHTML = sessions.map(function (s) {
      var info = statusInfo(s);
      var loc = s.location || {};
      var scopes = [];
      scopes.push('precise');
      if (s.scopes && s.scopes.live) scopes.push('live');
      if (s.scopes && s.scopes.device) scopes.push('device');
      var locText = typeof loc.lat === 'number'
        ? loc.lat.toFixed(4) + ', ' + loc.lng.toFixed(4)
        : '—';
      var action = s.status === 'active'
        ? '<button class="btn btn-danger" type="button" data-revoke="' + esc(s.id) + '">Revoke</button>'
        : '<span class="muted">—</span>';
      return '<tr>' +
        '<td class="mono">' + esc(s.id) + '</td>' +
        '<td>' + esc(s.label) + '</td>' +
        '<td class="muted">' + esc(scopes.join(' · ')) + '</td>' +
        '<td class="mono">' + esc(locText) + '</td>' +
        '<td class="muted">' + (typeof loc.accuracy === 'number' ? '± ' + loc.accuracy + ' m' : '—') + '</td>' +
        '<td><span class="badge ' + info.cls + '"><span class="pip"></span>' + info.text + '</span></td>' +
        '<td class="muted">' + esc(formatWhen(s.lastSeenAt)) + '</td>' +
        '<td>' + action + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderFeed(events) {
    var feed = $('feed');
    if (!events || !events.length) {
      feed.innerHTML = '<li class="empty">No activity recorded yet.</li>';
      return;
    }
    feed.innerHTML = events.map(function (e) {
      var time = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return '<li>' +
        '<span class="when">' + esc(time) + '</span>' +
        '<span class="tag">' + esc(e.type) + '</span>' +
        '<span>' + esc(e.text) + '</span>' +
      '</li>';
    }).join('');
  }

  function renderMap() {
    var markers = [];
    (state.sessions || []).forEach(function (s, i) {
      if (s.status !== 'active') return;
      if (!s.location) return;
      if (typeof s.location.lat !== 'number') return;
      var info = statusInfo(s);
      markers.push({
        lat: s.location.lat,
        lng: s.location.lng,
        label: (s.label || s.id) + (info.cls === 'live' ? ' · LIVE' : ''),
        color: info.cls === 'live' ? '#63D38F' : '#E0A83E',
        phase: i * 240,
      });
    });
    if (window.DFMAP) window.DFMAP.drawMap($('adminMap'), markers, { animated: true });
  }

  function loadOverview() {
    return fetch('/api/admin/overview', { credentials: 'same-origin' }).then(function (res) {
      if (res.status === 401) {
        showGate();
        return null;
      }
      if (!res.ok) throw new Error('overview failed');
      return res.json();
    }).then(function (data) {
      if (!data) return;
      state.sessions = data.sessions || [];
      var stats = data.stats || {};
      $('stTotal').textContent = stats.total || 0;
      $('stActive').textContent = stats.active || 0;
      $('stLive').textContent = stats.live || 0;
      $('stEnded').textContent = stats.ended || 0;
      $('stRevoked').textContent = stats.revoked || 0;
      renderSessions();
      renderFeed(data.events);
      renderMap();
    }).catch(function () {
      /* transient network error; next poll retries */
    });
  }

  function revokeSession(id) {
    fetch('/api/admin/sessions/' + encodeURIComponent(id) + '/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then(function (res) {
      if (res.status === 401) {
        showGate();
        return;
      }
      return loadOverview();
    }).catch(function () { /* ignore */ });
  }

  $('gateForm').addEventListener('submit', function (evt) {
    evt.preventDefault();
    var code = $('codeInput').value.trim();
    if (!code) return;
    $('gateError').classList.add('hidden');
    $('gateSubmit').disabled = true;
    fetch('/api/admin/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code }),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    }).then(function (result) {
      $('gateSubmit').disabled = false;
      if (!result.ok) {
        $('gateError').textContent = result.data.error || 'Access Code Invalid';
        $('gateError').classList.remove('hidden');
        $('codeInput').value = '';
        $('codeInput').focus();
        return;
      }
      $('codeInput').value = '';
      showDash();
    }).catch(function () {
      $('gateSubmit').disabled = false;
      $('gateError').textContent = 'Network error. Please try again.';
      $('gateError').classList.remove('hidden');
    });
  });

  $('signOutBtn').addEventListener('click', function () {
    fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' })
      .catch(function () { /* ignore */ })
      .then(showGate);
  });

  $('refreshBtn').addEventListener('click', function () {
    loadOverview();
  });

  $('exportBtn').addEventListener('click', function () {
    window.location.href = '/api/admin/export.csv';
  });

  $('sessionRows').addEventListener('click', function (evt) {
    var btn = evt.target.closest('[data-revoke]');
    if (!btn) return;
    revokeSession(btn.getAttribute('data-revoke'));
  });

  window.addEventListener('resize', function () {
    if (state.authed) renderMap();
  });

  // Restore session if cookie is still valid.
  fetch('/api/admin/me', { credentials: 'same-origin' })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (data.authenticated) showDash();
      else showGate();
    })
    .catch(showGate);
})();
