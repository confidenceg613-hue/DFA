(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var TOKEN_KEY = 'df_session_token';
  var HEARTBEAT_MS = 15000;

  var state = {
    token: null,
    session: null,
    timer: null,
    busy: false,
  };

  function show(id) {
    ['stepConsent', 'stepFallback', 'stepStatus'].forEach(function (s) {
      $(s).classList.toggle('hidden', s !== id);
    });
  }

  function showPanel(id) {
    $('panel').classList.remove('hidden');
    show(id);
    $('panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function setError(id, message) {
    var node = $(id);
    if (!message) {
      node.classList.add('hidden');
      node.textContent = '';
    } else {
      node.textContent = message;
      node.classList.remove('hidden');
    }
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (err) {
      return '—';
    }
  }

  function renderStatus() {
    var s = state.session;
    if (!s) return;
    var loc = s.location || {};
    $('dSession').textContent = s.id;
    $('dLat').textContent = typeof loc.lat === 'number' ? loc.lat.toFixed(5) : '—';
    $('dLng').textContent = typeof loc.lng === 'number' ? loc.lng.toFixed(5) : '—';
    $('dAcc').textContent = typeof loc.accuracy === 'number' ? '± ' + loc.accuracy + ' m' : '—';
    $('dSeen').textContent = formatTime(s.lastSeenAt);
    $('dSource').textContent = String(s.source || 'gps').toUpperCase();

    var badge = $('statusBadge');
    var text = $('statusText');
    if (s.status !== 'active') {
      badge.className = 'badge ended';
      text.textContent = 'ENDED';
      $('stopBtn').disabled = true;
      $('refreshBtn').disabled = true;
      $('statusNotice').textContent = 'Sharing has stopped. This session is closed and no further locations are collected.';
    } else if (s.scopes && s.scopes.live) {
      badge.className = 'badge live';
      text.textContent = 'LIVE';
    } else {
      badge.className = 'badge active';
      text.textContent = 'ACTIVE';
    }

    if (window.DFMAP && typeof loc.lat === 'number') {
      window.DFMAP.drawMap($('map'), [
        { lat: loc.lat, lng: loc.lng, label: s.label || s.id },
      ]);
    }
  }

  function stopHeartbeat() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    if (!state.session || state.session.status !== 'active' || !state.session.scopes || !state.session.scopes.live) return;
    state.timer = setInterval(function () {
      if (document.hidden) return;
      getPosition(8000).then(function (pos) {
        var c = pos.coords;
        return sendHeartbeat(c.latitude, c.longitude, c.accuracy);
      }).catch(function () { /* skip this cycle */ });
    }, HEARTBEAT_MS);
  }

  function postJson(url, payload) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function sendHeartbeat(lat, lng, accuracy) {
    return postJson('/api/location/heartbeat', {
      token: state.token,
      location: { lat: lat, lng: lng, accuracy: accuracy },
    }).then(function (result) {
      if (result.ok && result.data.session) {
        state.session = result.data.session;
        renderStatus();
      } else if (result.status === 409 || result.status === 404) {
        state.session = null;
        stopHeartbeat();
        localStorage.removeItem(TOKEN_KEY);
        setError('statusError', 'This session is no longer active.');
      } else if (result.status === 429) {
        setError('statusError', 'Too many updates — slowing down briefly.');
      }
      return result;
    });
  }

  function getPosition(timeout) {
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) {
        reject(new Error('unavailable'));
        return;
      }
      navigator.geolocation.getCurrentPosition(function (pos) {
        resolve(pos);
      }, function (err) {
        reject(err);
      }, { enableHighAccuracy: true, timeout: timeout || 12000, maximumAge: 30000 });
    });
  }

  function submitGrant(lat, lng, accuracy, source) {
    if (state.busy) return;
    state.busy = true;
    $('acceptBtn').disabled = true;
    $('manualSubmit').disabled = true;
    setError('consentError', '');
    setError('fallbackError', '');

    var payload = {
      label: $('labelInput').value.trim(),
      scopes: {
        live: $('scopeLive').checked,
        device: $('scopeDevice').checked,
      },
      location: { lat: lat, lng: lng, accuracy: accuracy },
      source: source,
    };

    postJson('/api/grant', payload).then(function (result) {
      state.busy = false;
      $('acceptBtn').disabled = false;
      $('manualSubmit').disabled = false;
      if (!result.ok) {
        setError('consentError', result.data.error || 'Failed to record consent. Please try again.');
        return;
      }
      state.token = result.data.token;
      state.session = result.data.session;
      try { localStorage.setItem(TOKEN_KEY, state.token); } catch (err) { /* ignore */ }
      showPanel('stepStatus');
      renderStatus();
      startHeartbeat();
    }).catch(function () {
      state.busy = false;
      $('acceptBtn').disabled = false;
      $('manualSubmit').disabled = false;
      setError('consentError', 'Network error while recording consent. Please try again.');
    });
  }

  $('grantBtn').addEventListener('click', function () {
    showPanel('stepConsent');
  });

  $('cancelBtn').addEventListener('click', function () {
    $('panel').classList.add('hidden');
  });

  $('fallbackCancel').addEventListener('click', function () {
    $('panel').classList.add('hidden');
  });

  $('acceptBtn').addEventListener('click', function () {
    setError('consentError', '');
    getPosition(12000).then(function (pos) {
      var c = pos.coords;
      submitGrant(c.latitude, c.longitude, c.accuracy, 'gps');
    }).catch(function (err) {
      var msg = 'Your browser denied or could not determine a location.';
      if (err && err.code === 1) msg = 'Location permission was denied. You can enter coordinates manually to continue sharing.';
      else if (err && err.code === 3) msg = 'Location request timed out. You can retry or enter coordinates manually.';
      $('fallbackMsg').textContent = msg;
      show('stepFallback');
      $('fallbackError').classList.add('hidden');
    });
  });

  $('manualSubmit').addEventListener('click', function () {
    var lat = Number($('manualLat').value);
    var lng = Number($('manualLng').value);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      setError('fallbackError', 'Enter a valid latitude (-90 to 90) and longitude (-180 to 180).');
      return;
    }
    submitGrant(lat, lng, 5000, 'manual');
  });

  $('refreshBtn').addEventListener('click', function () {
    setError('statusError', '');
    getPosition(10000).then(function (pos) {
      var c = pos.coords;
      return sendHeartbeat(c.latitude, c.longitude, c.accuracy);
    }).catch(function () {
      setError('statusError', 'Unable to read location. Check browser permissions and try again.');
    });
  });

  $('stopBtn').addEventListener('click', function () {
    if (!state.token) return;
    stopHeartbeat();
    postJson('/api/consents/revoke', { token: state.token }).then(function (result) {
      if (result.ok && result.data.session) {
        state.session = result.data.session;
        renderStatus();
      }
      state.token = null;
      try { localStorage.removeItem(TOKEN_KEY); } catch (err) { /* ignore */ }
    }).catch(function () {
      setError('statusError', 'Network error while stopping the session. Please try again.');
    });
  });

  window.addEventListener('resize', function () {
    if (state.session) renderStatus();
  });

  // Resume an existing session after reload.
  (function init() {
    var token = null;
    try { token = localStorage.getItem(TOKEN_KEY); } catch (err) { /* ignore */ }
    if (!token) return;
    fetch('/api/session?token=' + encodeURIComponent(token)).then(function (res) {
      if (!res.ok) throw new Error('stale');
      return res.json();
    }).then(function (data) {
      if (!data.session) throw new Error('stale');
      state.token = token;
      state.session = data.session;
      showPanel('stepStatus');
      renderStatus();
      startHeartbeat();
    }).catch(function () {
      try { localStorage.removeItem(TOKEN_KEY); } catch (err) { /* ignore */ }
    });
  })();
})();
