/* DJ console for live song requests and the pre-event suggestions list.
 * All authority is enforced server-side (become_dj, dj_*); organizers have DJ powers too.
 * Every user-supplied string is rendered with textContent, never innerHTML. */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
  });
  var PROVIDER_NAMES = { apple: 'Apple Music', spotify: 'Spotify', youtube: 'YouTube', tidal: 'Tidal', soundcloud: 'SoundCloud' };
  var data = null;
  var tab = 'live';
  var busy = false;
  var $ = function (id) { return document.getElementById(id); };

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') el.textContent = v;
      else if (k === 'className') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  function ago(iso) {
    var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(iso).toLocaleString();
  }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function show(v) { ['loading', 'login', 'console'].forEach(function (x) { $('view-' + x).hidden = x !== v; }); }
  function conn(msg) { $('conn').hidden = !msg; $('conn').textContent = msg || ''; }
  function byVotes(a, b) { return (b.votes - a.votes) || (new Date(a.created_at) - new Date(b.created_at)); }

  // ------------------------------------------------------------------ load

  async function load() {
    if (busy) return;
    busy = true;
    try {
      var res = await sb.rpc('dj_state');
      if (res.error) {
        if (/not_dj|not_admitted|JWT|jwt/i.test(res.error.message)) { show('login'); return; }
        conn('Error: ' + res.error.message);
        return;
      }
      conn('');
      data = res.data;
      show('console');
      render();
    } catch (e) {
      conn('No connection: ' + e.message);
    } finally {
      busy = false;
    }
  }

  async function call(fn, args, button) {
    if (button) button.disabled = true;
    var res = await sb.rpc(fn, args);
    if (button) button.disabled = false;
    if (res.error) { alert(res.error.message); return null; }
    await load();
    return res.data;
  }
  function setStatus(id, status, button) { return call('dj_set_status', { p_item: id, p_status: status }, button); }

  // ------------------------------------------------------------------ rendering

  function render() {
    var live = data.live;
    var requested = live.filter(function (i) { return i.status === 'requested'; });
    $('live-n').textContent = requested.length;
    $('sug-n').textContent = data.suggestions.filter(function (i) { return i.status !== 'hidden'; }).length;
    $('counts').textContent = (data.settings.live_open ? 'requests OPEN' : 'requests closed') + ' · '
      + requested.length + ' waiting · ' + live.filter(function (i) { return i.status === 'played'; }).length + ' played';
    if (tab === 'live') renderLive();
    if (tab === 'played') renderPlayed();
    if (tab === 'suggestions') renderSuggestions();
    if (tab === 'settings') renderSettings();
  }

  function art(url) {
    return url ? h('img', { className: 'mu-art', src: url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' })
      : h('span', { className: 'mu-art mu-art-empty', 'aria-hidden': 'true', text: '♪' });
  }

  function links(i) {
    var keys = Object.keys(i.links || {});
    if (!keys.length) return null;
    var box = h('div', { className: 'dj-links' });
    keys.forEach(function (k) {
      box.appendChild(h('a', { href: i.links[k], target: '_blank', rel: 'noopener noreferrer', text: PROVIDER_NAMES[k] || k }));
    });
    return box;
  }

  function card(i, buttons, extraClass) {
    var notes = null;
    if (i.notes && i.notes.length) {
      notes = h('ul', { className: 'mu-notes' });
      i.notes.forEach(function (n) { notes.appendChild(h('li', null, h('b', { text: n.name + ': ' }), n.note)); });
    }
    return h('article', { className: 'rv-item dj-card' + (extraClass ? ' ' + extraClass : '') },
      art(i.art),
      h('div', { className: 'mu-text' },
        h('span', { className: 'mu-title' }, i.title, i.explicit ? h('span', { className: 'mu-e', title: 'Explicit', text: 'E' }) : null),
        h('span', { className: 'mu-artist', text: [i.artist, i.album].filter(Boolean).join(' · ') || (i.kind === 'link' ? 'Link' : '') }),
        h('span', { className: 'rv-meta' }, h('span', { className: 'dj-votes', text: '♥ ' + i.votes }),
          (i.requesters || []).join(', ') + ' · ' + ago(i.created_at)),
        notes, links(i)),
      buttons && buttons.length ? h.apply(null, ['div', { className: 'rv-actions' }].concat(buttons)) : null);
  }

  function btn(text, cls, onclick) { return h('button', { type: 'button', className: 'rv-btn' + (cls ? ' ' + cls : ''), text: text, onclick: onclick }); }

  function renderLive() {
    var p = $('tab-live');
    p.replaceChildren();
    if (!data.settings.live_open) {
      p.appendChild(h('div', { className: 'dj-banner' }, 'Live requests are closed: guests cannot request yet. ',
        btn('Open requests', '', function (e) { call('dj_settings', { p_patch: { live_open: true } }, e.currentTarget); })));
    }
    var live = data.live;
    var now = live.filter(function (i) { return i.status === 'playing'; })[0];
    if (now) {
      p.appendChild(h('p', { className: 'dj-sub', text: 'Now playing' }));
      p.appendChild(card(now, [
        btn('✓ Played', '', function (e) { setStatus(now.id, 'played', e.currentTarget); }),
        btn('Back to queue', 'alt', function (e) { setStatus(now.id, 'requested', e.currentTarget); })
      ], 'dj-now'));
    }
    var queue = live.filter(function (i) { return i.status === 'requested'; }).sort(byVotes);
    p.appendChild(h('p', { className: 'dj-sub', text: 'Requested (' + queue.length + ')' }));
    if (!queue.length) p.appendChild(h('p', { className: 'rv-empty', text: 'No requests waiting.' }));
    queue.forEach(function (i) {
      p.appendChild(card(i, [
        btn('▶ Playing', '', function (e) { setStatus(i.id, 'playing', e.currentTarget); }),
        btn('✓ Played', 'alt', function (e) { setStatus(i.id, 'played', e.currentTarget); }),
        btn('Not tonight', 'alt', function (e) { setStatus(i.id, 'declined', e.currentTarget); }),
        btn('Hide', 'warn', function (e) {
          if (confirm('Hide "' + i.title + '" from everyone?')) setStatus(i.id, 'hidden', e.currentTarget);
        })
      ]));
    });
    var declined = live.filter(function (i) { return i.status === 'declined'; });
    if (declined.length) {
      var d = h('details', null, h('summary', { className: 'dj-sub', text: 'Not tonight (' + declined.length + ')' }));
      declined.forEach(function (i) {
        d.appendChild(card(i, [btn('Back to queue', 'alt', function (e) { setStatus(i.id, 'requested', e.currentTarget); })]));
      });
      p.appendChild(d);
    }
  }

  function renderPlayed() {
    var p = $('tab-played');
    p.replaceChildren();
    var played = data.live.filter(function (i) { return i.status === 'played'; })
      .sort(function (a, b) { return new Date(b.status_at) - new Date(a.status_at); });
    if (!played.length) p.appendChild(h('p', { className: 'rv-empty', text: 'Nothing played yet.' }));
    played.forEach(function (i) {
      p.appendChild(card(i, [btn('Back to queue', 'alt', function (e) { setStatus(i.id, 'requested', e.currentTarget); })]));
    });
    var hidden = data.live.filter(function (i) { return i.status === 'hidden'; });
    if (hidden.length) {
      var d = h('details', null, h('summary', { className: 'dj-sub', text: 'Hidden (' + hidden.length + ')' }));
      hidden.forEach(function (i) {
        d.appendChild(card(i, [btn('Unhide', 'alt', function (e) { setStatus(i.id, 'requested', e.currentTarget); })]));
      });
      p.appendChild(d);
    }
  }

  function renderSuggestions() {
    var p = $('tab-suggestions');
    p.replaceChildren();
    var items = data.suggestions.slice().sort(byVotes);
    var visible = items.filter(function (i) { return i.status !== 'hidden'; });
    var out = h('div');
    p.appendChild(h('div', { className: 'dj-toolbar' },
      btn('Download CSV', '', function () { downloadCsv(visible); }),
      btn('Copy as text', 'alt', function () { copyText(visible, out); })));
    p.appendChild(out);
    p.appendChild(h('p', { className: 'rv-meta', text: plural(visible.length, 'song') + ' suggested before the wedding, most hearts first.' }));
    if (!items.length) p.appendChild(h('p', { className: 'rv-empty', text: 'No suggestions yet.' }));
    items.forEach(function (i) {
      p.appendChild(card(i, [i.status === 'hidden'
        ? btn('Unhide', 'alt', function (e) { setStatus(i.id, 'requested', e.currentTarget); })
        : btn('Hide', 'warn', function (e) { setStatus(i.id, 'hidden', e.currentTarget); })], i.status === 'hidden' ? 'is-declined' : null));
    });
  }

  function csvCell(v) {
    v = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;          // no formulas when opened in a spreadsheet
    return '"' + v.replace(/"/g, '""') + '"';
  }
  function downloadCsv(items) {
    var head = ['votes', 'title', 'artist', 'album', 'explicit', 'suggested_by', 'dedications',
                'apple_music', 'spotify', 'youtube', 'tidal', 'soundcloud', 'first_suggested'];
    var rows = [head.join(',')];
    items.forEach(function (i) {
      var l = i.links || {};
      rows.push([i.votes, i.title, i.artist, i.album, i.explicit ? 'yes' : '', (i.requesters || []).join('; '),
        (i.notes || []).map(function (n) { return n.name + ': ' + n.note; }).join(' | '),
        l.apple, l.spotify, l.youtube, l.tidal, l.soundcloud, i.created_at].map(csvCell).join(','));
    });
    var blob = new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = h('a', { href: URL.createObjectURL(blob), download: 'sarah-sam-song-suggestions.csv' });
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function copyText(items, out) {
    var text = items.map(function (i, n) {
      return (n + 1) + '. ' + i.title + (i.artist ? ' – ' + i.artist : '') + ' (' + plural(i.votes, 'vote') + ')';
    }).join('\n');
    var fallback = function () {
      out.replaceChildren(h('textarea', { className: 'dj-copy', readonly: true, 'aria-label': 'Song list', value: text }));
      out.firstChild.select();
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () {
        out.replaceChildren(h('p', { className: 'rv-meta', text: 'Copied ' + plural(items.length, 'song') + '.' }));
      }, fallback);
    } else {
      fallback();
    }
  }

  function renderSettings() {
    var p = $('tab-settings');
    p.replaceChildren();
    var s = data.settings;
    function toggle(key, label) {
      var input = h('input', { type: 'checkbox', checked: s[key], id: 'set-' + key });
      input.addEventListener('change', function () {
        var patch = {}; patch[key] = input.checked;
        call('dj_settings', { p_patch: patch }, input);
      });
      return h('label', { className: 'rv-toggle', for: 'set-' + key }, h('span', { text: label }), input);
    }
    function number(key, label, min, max) {
      var input = h('input', { type: 'number', min: String(min), max: String(max), value: String(s[key]), id: 'set-' + key, inputmode: 'numeric' });
      var save = btn('Save', 'alt', function (e) {
        var v = parseInt(input.value, 10);
        if (!(v >= min && v <= max)) { alert('Pick a number from ' + min + ' to ' + max + '.'); return; }
        var patch = {}; patch[key] = v;
        call('dj_settings', { p_patch: patch }, e.currentTarget);
      });
      return h('div', { className: 'dj-number' }, h('label', { for: 'set-' + key, text: label }), h('span', null, input, ' ', save));
    }
    p.appendChild(toggle('live_open', 'Guests can request songs now (dinner & dancing)'));
    p.appendChild(toggle('suggestions_open', 'Guests can suggest songs for the playlist'));
    p.appendChild(number('live_per_30min', 'Live requests per phone per 30 min', 1, 100));
    p.appendChild(number('suggestions_per_player', 'Suggestions per guest', 1, 500));
    p.appendChild(h('p', { className: 'dj-sub', text: 'Guest pages' }));
    p.appendChild(h('p', { className: 'rv-meta' },
      h('a', { href: '../songs/', text: 'Playlist suggestions' }), ' · ',
      h('a', { href: './', text: 'Live requests' }), ' · ',
      h('a', { href: './?screen=1', text: 'Big-screen view for a TV' })));
    p.appendChild(h('p', { className: 'rv-meta', text: 'Signed in as ' + (data.role === 'organizer' ? 'an organizer' : 'the DJ') + ' on this device.' }));
  }

  // ------------------------------------------------------------------ wiring

  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (b) {
    b.addEventListener('click', function () {
      tab = b.dataset.tab;
      Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (x) {
        x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      });
      ['live', 'played', 'suggestions', 'settings'].forEach(function (t) { $('tab-' + t).hidden = t !== tab; });
      if (data) render();
    });
  });

  async function signIn(code) {
    var status = $('login-status');
    var button = $('login-form').querySelector('button');
    button.disabled = true;
    status.textContent = 'Checking…';
    try {
      if (!(await sb.auth.getSession()).data.session) {
        var si = await sb.auth.signInAnonymously();
        if (si.error) { status.textContent = si.error.message; return; }
      }
      var res = await sb.rpc('become_dj', { p_code: code });
      if (res.error) { status.textContent = res.error.message; return; }
      if (!res.data.ok) {
        status.textContent = res.data.error === 'bad_code' ? 'Wrong code.'
          : res.data.error === 'too_many_attempts' ? 'Too many tries. Wait 15 minutes.' : res.data.error;
        return;
      }
      $('dj-code').value = '';
      status.textContent = '';
      await load();
    } finally {
      button.disabled = false;
    }
  }

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    signIn($('dj-code').value);
  });

  // Refresh every 8 s unless the DJ is typing or on Settings.
  setInterval(function () {
    var a = document.activeElement;
    if (document.visibilityState !== 'visible' || !data || tab === 'settings') return;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')) return;
    load();
  }, 8000);

  (async function init() {
    var m = location.hash.match(/(?:^#|&)dj=([^&]+)/);
    if (m) {
      history.replaceState(null, '', location.pathname + location.search);
      show('login');
      await signIn(decodeURIComponent(m[1]));
      return;
    }
    if (!(await sb.auth.getSession()).data.session) { show('login'); return; }
    await load();
  })();
})();
