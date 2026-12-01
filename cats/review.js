/* Cat Bingo organizer review. All authority is enforced server-side by the admin_* functions;
 * this page is only a convenient way to call them from a phone. */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
  });
  var CAT_ICON = '../assets/cat.svg';
  var data = null;
  var tab = 'queue';
  var signed = new Map();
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
  function show(v) { ['loading', 'login', 'review'].forEach(function (x) { $('view-' + x).hidden = x !== v; }); }
  function conn(msg) { $('conn').hidden = !msg; $('conn').textContent = msg || ''; }

  async function sign(bucket, paths) {
    var now = Date.now();
    var need = Array.from(new Set(paths.filter(function (p) {
      var s = p && signed.get(bucket + '/' + p);
      return p && (!s || s.exp - now < 5 * 60 * 1000);
    })));
    for (var i = 0; i < need.length; i += 100) {
      var res = await sb.storage.from(bucket).createSignedUrls(need.slice(i, i + 100), 3600);
      (res.data || []).forEach(function (r) {
        if (r.signedUrl) signed.set(bucket + '/' + r.path, { url: r.signedUrl, exp: now + 3600 * 1000 });
      });
    }
  }
  function url(bucket, path) { var s = path && signed.get(bucket + '/' + path); return s ? s.url : null; }
  function img(bucket, path, alt) {
    var u = url(bucket, path);
    return h('img', { src: u || CAT_ICON, alt: alt || '', loading: 'lazy', className: u ? null : 'is-placeholder' });
  }

  // ------------------------------------------------------------------ load

  async function load() {
    if (busy) return;
    busy = true;
    try {
      var res = await sb.rpc('admin_queue');
      if (res.error) {
        if (/not_organizer|not_admitted|JWT/i.test(res.error.message)) { show('login'); return; }
        conn('Error: ' + res.error.message);
        return;
      }
      conn('');
      data = res.data;
      var subs = data.review.concat(data.recent);
      await sign('uploads', subs.map(function (s) { return s.path; }));
      await sign('cats', subs.map(function (s) { return s.crop; })
        .concat(data.cats.map(function (c) { return c.thumb; }))
        .concat([].concat.apply([], data.cats.map(function (c) { return c.refs; }))));
      show('review');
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

  // ------------------------------------------------------------------ rendering

  function render() {
    var c = data.counts || {};
    $('queue-n').textContent = data.review.length;
    $('counts').textContent = (c.pending || 0) + ' waiting · ' + (c.processing || 0) + ' scanning · '
      + (c.confirmed || 0) + ' found · ' + data.players + ' players';
    if (tab === 'queue') renderQueue();
    if (tab === 'recent') renderRecent();
    if (tab === 'cats') renderCats();
    if (tab === 'players') renderPlayers();
    if (tab === 'settings') renderSettings();
  }

  function aiLine(s) {
    var a = s.ai;
    if (!a) return null;
    var cand = data.cats.filter(function (c) { return c.id === s.candidate; })[0];
    var verdict = a.verdict === 'match' ? 'thinks it is ' + (cand ? cand.name : a.cat_label || '?')
      : a.verdict === 'new' ? 'thinks this is a NEW cat'
      : a.verdict === 'no_cat' ? 'found no cat'
      : 'is unsure';
    var byNum = {};
    data.cats.forEach(function (c) { byNum[c.number] = c.name; });
    function named(t) { return (t || '').replace(/\bC(\d+)\b/g, function (m, n) { return byNum[n] || m; }); }
    return h('p', { className: 'rv-ai' },
      h('b', { text: 'Scanner ' + verdict }),
      a.confidence ? ' (' + a.confidence + ' confidence)' : '',
      a.cat_count > 1 ? ' · ' + a.cat_count + ' cats in photo' : '',
      a.reasoning ? h('br') : null, named(a.reasoning),
      a.features ? h('br') : null, a.features ? 'Features: ' + a.features : '');
  }

  function itemCard(s, compact) {
    var photos = h('div', { className: 'rv-photos' + (s.crop ? ' has-crop' : '') },
      img('uploads', s.path, 'Guest photo'), s.crop ? img('cats', s.crop, 'Crop') : null);
    var current = s.cats && s.cats[0];
    var currentName = current && ((data.cats.filter(function (c) { return c.id === current; })[0] || {}).name || 'a merged cat');
    var statusText = s.status === 'confirmed' && current ? 'confirmed as ' + currentName
      : s.status === 'needs_review' && current ? 'needs review · counted as ' + currentName + ' until you decide'
      : s.status.replace('_', ' ');
    var meta = h('p', { className: 'rv-meta' },
      h('strong', { text: s.player || '?' }), s.scout ? h('span', { className: 'rv-scout', text: 'scout' }) : null,
      ' · ' + ago(s.received_at) + ' · ' + statusText
      + (s.attempts > 1 ? ' · attempt ' + s.attempts : '') + (s.gallery_hidden ? ' · hidden from gallery' : ''),
      s.lat == null && s.loc_source ? ' · 📍 ' + (s.loc_source === 'device' ? 'phone' : 'photo')
        + ' location outside the map area (not kept)' : null,
      s.lat != null ? h('a', {
        href: 'https://www.openstreetmap.org/?mlat=' + s.lat + '&mlon=' + s.lng + '#map=18/' + s.lat + '/' + s.lng,
        target: '_blank', rel: 'noopener',
        text: ' · 📍 ' + (s.loc_source === 'device' ? 'phone location' : 'photo location')
      }) : null);

    var actions = actionsFor(s, current);
    var gallery = s.status === 'confirmed' && s.crop ? h('button', {
      type: 'button', className: 'rv-btn alt',
      text: s.gallery_hidden ? 'Show in cat gallery' : 'Hide from cat gallery',
      onclick: function (e) { call('admin_set_gallery', { p_submission: s.id, p_hidden: !s.gallery_hidden }, e.currentTarget); }
    }) : null;
    if (!compact) return h('article', { className: 'rv-item' }, photos, meta, aiLine(s), actions);
    var fix = h('button', { type: 'button', className: 'rv-btn alt', text: 'Change…' });
    actions.hidden = true;
    fix.addEventListener('click', function () { actions.hidden = !actions.hidden; });
    return h('article', { className: 'rv-item rv-compact' }, photos, meta, aiLine(s),
      h('div', { className: 'rv-actions' }, fix, gallery), actions);
  }

  function actionsFor(s, current) {
    var note = h('input', { placeholder: 'Note to guest (optional)', maxlength: '120' });
    function noteVal() { return note.value.trim() || null; }
    var grid = h('div', { className: 'rv-cats' });
    data.cats.forEach(function (c) {
      grid.appendChild(h('button', {
        type: 'button',
        className: 'rv-cat' + (c.id === s.candidate ? ' is-candidate' : '') + (c.id === current ? ' is-current' : ''),
        onclick: function (e) { call('admin_resolve', { p_submission: s.id, p_action: 'match', p_cat: c.id, p_note: noteVal() }, e.currentTarget); }
      }, img('cats', c.thumb, ''), c.name));
    });
    var name = h('input', { placeholder: 'Name (optional: leave blank so the finder names it)', maxlength: '24' });
    return h('div', null,
      h('div', { className: 'rv-actions' }, note),
      h('p', { className: 'rv-label', text: data.cats.length ? 'It is…' : 'No cats yet' }),
      grid,
      h('p', { className: 'rv-label', text: 'Or' }),
      h('div', { className: 'rv-actions' }, name,
        h('button', { type: 'button', className: 'rv-btn', text: 'New cat',
          onclick: function (e) {
            if (!confirm('Create a new cat from this photo?')) return;
            call('admin_resolve', { p_submission: s.id, p_action: 'new', p_name: name.value || null, p_note: noteVal() }, e.currentTarget);
          } })),
      h('div', { className: 'rv-actions' },
        h('button', { type: 'button', className: 'rv-btn warn', text: 'No cat / unusable',
          onclick: function (e) { call('admin_resolve', { p_submission: s.id, p_action: 'reject', p_note: noteVal() }, e.currentTarget); } }),
        h('button', { type: 'button', className: 'rv-btn alt', text: 'Re-scan',
          onclick: function (e) { call('admin_resolve', { p_submission: s.id, p_action: 'retry' }, e.currentTarget); } })));
  }

  function renderQueue() {
    var p = $('tab-queue');
    p.replaceChildren();
    if (!data.review.length) { p.appendChild(h('p', { className: 'rv-empty', text: 'Nothing to review. 🎉' })); return; }
    data.review.forEach(function (s) { p.appendChild(itemCard(s, false)); });
  }

  function renderRecent() {
    var p = $('tab-recent');
    p.replaceChildren();
    if (!data.recent.length) { p.appendChild(h('p', { className: 'rv-empty', text: 'No photos yet.' })); return; }
    data.recent.forEach(function (s) { p.appendChild(itemCard(s, true)); });
  }

  function renderCats() {
    var p = $('tab-cats');
    p.replaceChildren();
    if (!data.cats.length) { p.appendChild(h('p', { className: 'rv-empty', text: 'No cats yet. Create them from the review queue.' })); return; }
    data.cats.forEach(function (c) {
      var name = h('input', { value: c.raw_name || '', placeholder: c.name, maxlength: '24' });
      var desc = h('textarea', { maxlength: '300', placeholder: 'Distinguishing features' });
      desc.value = c.description || '';
      var featured = h('input', { type: 'checkbox', checked: c.featured, id: 'feat-' + c.id });
      var seeded = h('input', { type: 'checkbox', checked: c.seeded, id: 'seed-' + c.id });
      var thumb = c.thumb;
      var refs = h('div', { className: 'rv-refs' });
      c.refs.forEach(function (r) {
        var b = h('button', { type: 'button', 'aria-pressed': r === thumb ? 'true' : 'false', title: 'Use as picture' }, img('cats', r, ''));
        b.addEventListener('click', function () {
          thumb = r;
          Array.prototype.forEach.call(refs.children, function (x) { x.setAttribute('aria-pressed', 'false'); });
          b.setAttribute('aria-pressed', 'true');
        });
        refs.appendChild(b);
      });
      var mergeSel = h('select', null, h('option', { value: '', text: 'Merge into…' }));
      data.cats.forEach(function (o) { if (o.id !== c.id) mergeSel.appendChild(h('option', { value: o.id, text: o.name })); });

      var form = h('form', { className: 'cb-form', novalidate: true },
        h('strong', { text: c.name + ' · ' + c.sightings + ' sightings' }),
        name, desc,
        c.refs.length ? h('span', { className: 'rv-label', text: 'Picture (tap one)' }) : null,
        c.refs.length ? refs : null,
        h('div', { className: 'rv-row' },
          h('label', { for: 'feat-' + c.id }, featured, ' Featured (the boss)'),
          h('label', { for: 'seed-' + c.id }, seeded, ' Known before game (no naming)')),
        h('div', { className: 'rv-row' },
          h('button', { type: 'submit', className: 'rv-btn', text: 'Save' }),
          mergeSel,
          h('button', { type: 'button', className: 'rv-btn alt', text: 'Merge',
            onclick: function (e) {
              if (!mergeSel.value) return;
              var into = data.cats.filter(function (o) { return o.id === mergeSel.value; })[0];
              if (!confirm('Merge ' + c.name + ' into ' + into.name + '? Their sightings combine.')) return;
              call('admin_merge', { p_from: c.id, p_into: mergeSel.value }, e.currentTarget);
            } }),
          h('button', { type: 'button', className: 'rv-btn warn', text: 'Retire',
            onclick: function (e) {
              if (!confirm('Hide ' + c.name + ' from the game? Its sightings stop counting.')) return;
              call('admin_update_cat', { p_cat: c.id, p_patch: { status: 'retired' } }, e.currentTarget);
            } })));
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var patch = { name: name.value, description: desc.value, featured: featured.checked, seeded: seeded.checked };
        if (thumb && thumb !== c.thumb) patch.thumb = thumb;
        call('admin_update_cat', { p_cat: c.id, p_patch: patch }, form.querySelector('button[type=submit]'));
      });
      p.appendChild(h('article', { className: 'rv-catrow' }, img('cats', c.thumb, ''), form));
    });
  }

  function renderPlayers() {
    var p = $('tab-players');
    p.replaceChildren();
    p.appendChild(h('p', { className: 'rv-meta', text: 'A scout photographs cats for the collection without playing: '
      + 'no leaderboard row, no first-find credit or naming, and every scout photo waits in To review, '
      + 'where confirming it also makes it a reference picture for the scanner.' }));
    p.appendChild(h('p', { className: 'rv-meta', text: 'Same person twice (two phones, or localhost and the live site)? '
      + 'Merge the extra player into the one on the phone they will keep using. Phone codes show which players share a phone.' }));
    var list = data.player_list || [];
    if (!list.length) { p.appendChild(h('p', { className: 'rv-empty', text: 'No players yet.' })); return; }
    list.forEach(function (pl) {
      var id = 'scout-' + pl.id;
      var scout = h('input', { type: 'checkbox', checked: pl.scout, id: id });
      scout.addEventListener('change', function () {
        call('admin_update_player', { p_player: pl.id, p_patch: { scout: scout.checked } }, scout);
      });
      var name = h('input', { value: pl.nickname, maxlength: '24', 'aria-label': 'Nickname for ' + pl.name });
      var form = h('form', { className: 'rv-actions', novalidate: true }, name,
        h('button', { type: 'submit', className: 'rv-btn alt', text: 'Rename' }));
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (name.value.trim() === pl.nickname) return;
        call('admin_update_player', { p_player: pl.id, p_patch: { nickname: name.value } }, form.querySelector('button'));
      });
      p.appendChild(h('article', { className: 'rv-item' },
        h('p', { className: 'rv-meta' }, h('strong', { text: pl.name }),
          pl.scout ? h('span', { className: 'rv-scout', text: 'scout' }) : null,
          ' · ' + pl.cats + (pl.cats === 1 ? ' cat' : ' cats') + ' · ' + pl.photos + (pl.photos === 1 ? ' photo' : ' photos')
          + ' · phone ' + pl.device + (pl.organizer_phone ? ' (organizer)' : '') + ' · active ' + ago(pl.last_at)),
        h('label', { className: 'rv-toggle', for: id }, h('span', { text: 'Scout (does not score)' }), scout),
        form, playerAdmin(pl, list)));
    });
  }

  function playerAdmin(pl, list) {
    var into = h('select', { 'aria-label': 'Merge ' + pl.name + ' into' }, h('option', { value: '', text: 'Merge into…' }));
    list.forEach(function (o) {
      if (o.id !== pl.id) into.appendChild(h('option', { value: o.id, text: o.name + ' (phone ' + o.device + ')' }));
    });
    return h('div', { className: 'rv-row' }, into,
      h('button', { type: 'button', className: 'rv-btn alt', text: 'Merge',
        onclick: function (e) {
          var t = list.filter(function (o) { return o.id === into.value; })[0];
          if (!t) return;
          if (!confirm('Merge ' + pl.name + ' into ' + t.name + '? Their photos and cats move to ' + t.name
            + ' (phone ' + t.device + ') and ' + pl.name + ' disappears from phone ' + pl.device + '.')) return;
          call('admin_merge_player', { p_from: pl.id, p_into: t.id }, e.currentTarget);
        } }),
      h('button', { type: 'button', className: 'rv-btn warn', text: 'Delete',
        onclick: function (e) {
          if (!confirm('Delete ' + pl.name + '? Their ' + pl.photos + ' photo(s) and ' + pl.cats
            + ' cat(s) stop counting. This cannot be undone.')) return;
          call('admin_delete_player', { p_player: pl.id }, e.currentTarget);
        } }));
  }

  function renderSettings() {
    var p = $('tab-settings');
    p.replaceChildren();
    var s = data.settings;
    function toggle(key, label) {
      var input = h('input', { type: 'checkbox', checked: s[key], id: 'set-' + key });
      input.addEventListener('change', function () {
        var patch = {}; patch[key] = input.checked;
        call('admin_settings', { p_patch: patch }, input);
      });
      return h('label', { className: 'rv-toggle', for: 'set-' + key }, h('span', { text: label }), input);
    }
    p.appendChild(toggle('joining_open', 'New guests can join'));
    p.appendChild(toggle('code_required', 'Guests need the game code to join (off: just a name)'));
    p.appendChild(toggle('uploads_open', 'Guests can upload photos'));
    p.appendChild(h('p', { className: 'rv-meta', text: 'Limits: ' + s.user_upload_cap + ' photos per phone, '
      + s.event_upload_cap + ' for the event, ' + s.max_players_per_device + ' players per phone.' }));
    var counts = data.counts || {};
    p.appendChild(h('p', { className: 'rv-meta', text: 'Photos by status: ' + JSON.stringify(counts) }));
  }

  // ------------------------------------------------------------------ wiring

  Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (b) {
    b.addEventListener('click', function () {
      tab = b.dataset.tab;
      Array.prototype.forEach.call(document.querySelectorAll('[data-tab]'), function (x) {
        x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      });
      ['queue', 'recent', 'cats', 'players', 'settings'].forEach(function (t) { $('tab-' + t).hidden = t !== tab; });
      if (data) render();
    });
  });

  $('login-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var status = $('login-status');
    var button = e.target.querySelector('button');
    button.disabled = true;
    status.textContent = 'Checking…';
    try {
      if (!(await sb.auth.getSession()).data.session) {
        var si = await sb.auth.signInAnonymously();
        if (si.error) { status.textContent = si.error.message; return; }
      }
      var res = await sb.rpc('become_organizer', { p_code: $('org-code').value });
      if (res.error) { status.textContent = res.error.message; return; }
      if (!res.data.ok) { status.textContent = res.data.error === 'bad_code' ? 'Wrong code.' : res.data.error; return; }
      $('org-code').value = '';
      status.textContent = '';
      await load();
    } finally {
      button.disabled = false;
    }
  });

  // Refresh every 20 s unless the organizer is typing.
  setInterval(function () {
    var a = document.activeElement;
    if (document.visibilityState !== 'visible' || !data) return;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT')) return;
    if (tab === 'cats') return;
    load();
  }, 20000);

  (async function init() {
    if (!(await sb.auth.getSession()).data.session) { show('login'); return; }
    await load();
  })();
})();
