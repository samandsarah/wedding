/* Organizer review for guest photos. Every permission is enforced server-side by the
 * admin_photos* functions (organizer membership); this page only calls them from a phone.
 * Publishing or hiding takes effect for guests on their next refresh: hidden photos can no
 * longer be signed for guests, and the originals in Google Drive are never touched. */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
  });
  var BUCKET = 'guest-photos';
  var $ = function (id) { return document.getElementById(id); };
  var tab = 'pending', data = null, items = [], more = false, busy = false, pages = 1;
  function viewable() { return items.filter(function (p) { return p.thumb; }); }
  var signed = new Map();

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') el.textContent = v;
      else if (k === 'className') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c != null && c !== false) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }
  function show(v) { ['loading', 'login', 'review'].forEach(function (x) { $('view-' + x).hidden = x !== v; }); }
  function ago(iso) {
    var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(iso).toLocaleString();
  }
  var WHEN = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/Puerto_Rico' });
  function when(iso) { try { return WHEN.format(new Date(iso)); } catch (e) { return ''; } }

  async function sign(paths) {
    var now = Date.now();
    var need = Array.from(new Set(paths.filter(function (p) {
      var s = p && signed.get(p);
      return p && (!s || s.exp - now < 5 * 60 * 1000);
    })));
    for (var i = 0; i < need.length; i += 100) {
      var res = await sb.storage.from(BUCKET).createSignedUrls(need.slice(i, i + 100), 3600);
      (res.data || []).forEach(function (r) { if (r.signedUrl) signed.set(r.path, { url: r.signedUrl, exp: now + 3600 * 1000 }); });
    }
  }
  function url(path) { var s = path && signed.get(path); return s ? s.url : null; }

  // ---------------------------------------------------------------- load

  async function load(append) {
    var last = append && items.length ? items[items.length - 1] : null;
    var res = await sb.rpc('admin_photos', {
      p_status: tab, p_before: last ? last.at : null, p_before_id: last ? last.id : null, p_limit: 60
    });
    if (res.error) {
      if (/not_organizer|not_signed_in|JWT/i.test(res.error.message)) { show('login'); return; }
      $('status').textContent = 'Could not load: ' + res.error.message;
      return;
    }
    data = res.data;
    var extra = tab === 'skipped' && !append ? await sb.rpc('admin_photos', { p_status: 'failed', p_limit: 60 }) : null;
    var rows = data.photos.concat(extra && extra.data ? extra.data.photos : []);
    await sign(rows.map(function (p) { return p.thumb; }));
    items = append ? items.concat(rows) : rows;
    pages = append ? pages + 1 : 1;
    more = data.more;
    show('review');
    render();
  }

  function render() {
    var c = data.counts || {};
    document.querySelectorAll('[data-n]').forEach(function (b) {
      var k = b.getAttribute('data-n');
      b.textContent = (c[k] || 0) + (k === 'skipped' ? (c.failed || 0) : 0);
    });
    $('auto').checked = !!(data.settings && data.settings.auto_publish);

    var y = data.sync || {}, sync = $('sync');
    var stale = !y.last_ok_at || (Date.now() - new Date(y.last_ok_at).getTime()) > 10 * 60 * 1000;
    var parts = [];
    if (y.last_ok_at) parts.push('Drive checked ' + ago(y.last_ok_at) + (y.worker ? ' by ' + y.worker : ''));
    else parts.push('The photo worker has not checked Drive yet.');
    if (y.drive_files != null) parts.push(y.drive_files + ' files in the album' + (data.videos ? ' (' + data.videos + (data.videos === 1 ? ' video' : ' videos') + ', kept in Drive only)' : ''));
    if (y.last_error && (!y.last_ok_at || new Date(y.last_error_at) > new Date(y.last_ok_at))) parts.push('Last problem: ' + y.last_error);
    sync.textContent = parts.join(' · ');
    sync.classList.toggle('is-warn', stale || parts.length > 2 && /problem/.test(parts[parts.length - 1]));

    var bulk = $('bulk');
    bulk.textContent = '';
    if (tab === 'pending' && items.length) {
      bulk.appendChild(h('button', { type: 'button', className: 'cb-btn', onclick: publishAll },
        (c.pending || items.length) === 1 ? 'Publish it' : 'Publish all ' + (c.pending || items.length) + ' waiting'));
    }

    var grid = $('grid');
    grid.textContent = '';
    items.forEach(function (p) {
      var thumb = url(p.thumb);
      var pic = thumb
        ? h('button', { type: 'button', className: 'ph-tile', 'aria-label': 'Open photo',
                        onclick: function () { viewer.open(viewable().findIndex(function (x) { return x.id === p.id; })); } },
            h('img', { src: thumb, alt: '', loading: 'lazy' }))
        : h('div', { className: 'ph-noimg' }, p.kind === 'video' ? 'Video (Drive only)' : (p.error || 'No preview'));
      var acts = h('div', { className: 'ph-acts' });
      if (p.status === 'pending' || p.status === 'hidden') acts.appendChild(h('button', { type: 'button', onclick: function (e) { set([p.id], 'published', e.currentTarget); } }, 'Publish'));
      if (p.status === 'pending' || p.status === 'published') acts.appendChild(h('button', { type: 'button', className: 'is-hide', onclick: function (e) { set([p.id], 'hidden', e.currentTarget); } }, 'Hide'));
      grid.appendChild(h('li', null, pic, acts.children.length ? acts : null,
        h('p', { className: 'ph-meta', text: when(p.at) + (p.status === 'failed' ? ' · failed: ' + (p.error || '') : '') })));
    });
    var empty = { pending: 'Nothing waiting. New guest photos show up here first.', published: 'No photos in the gallery yet.',
                  hidden: 'No hidden photos.', skipped: 'Nothing here. Videos and files we cannot show would be listed here.' }[tab];
    $('empty').hidden = items.length > 0;
    $('empty').textContent = empty;
    $('more').hidden = !more;
    viewer.refresh();
  }

  async function set(ids, status, button) {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    try {
      var res = await sb.rpc('admin_photos_set', { p_ids: ids, p_status: status });
      if (res.error) { $('status').textContent = res.error.message; return; }
      $('status').textContent = '';
      var keep = viewer.isOpen() ? viewer.current() : null;
      await load();
      if (keep && !items.some(function (p) { return p.id === keep.id; })) {
        if (items.length) viewer.refresh(); else viewer.close();
      }
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  }

  async function publishAll(e) {
    var n = (data.counts && data.counts.pending) || items.length;
    if (!confirm('Publish all ' + n + ' waiting photos to the guest gallery?')) return;
    e.currentTarget.disabled = true;
    var res = await sb.rpc('admin_photos_publish_pending');
    if (res.error) $('status').textContent = res.error.message;
    await load();
  }

  $('auto').addEventListener('change', async function (e) {
    var on = e.target.checked;
    if (on && !confirm('Publish every new guest photo to the gallery straight away, without review? Photos already waiting stay waiting.')) {
      e.target.checked = false;
      return;
    }
    var res = await sb.rpc('admin_photos_settings', { p_patch: { auto_publish: on } });
    if (res.error) { $('status').textContent = res.error.message; e.target.checked = !on; }
  });

  $('tabs').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-tab]');
    if (!b) return;
    tab = b.getAttribute('data-tab');
    document.querySelectorAll('#tabs button').forEach(function (x) { x.setAttribute('aria-selected', x === b ? 'true' : 'false'); });
    items = [];
    $('grid').textContent = '';
    load();
  });
  $('more').addEventListener('click', function () { load(true); });

  // ---------------------------------------------------------------- viewer with publish / hide

  var viewer = window.WeddingPhotoViewer.create({
    dialog: $('lightbox'), img: $('lb-img'), caption: $('lb-caption'), stage: $('lb-stage'),
    prev: $('lb-prev'), next: $('lb-next'),
    list: viewable,
    url: async function (p, size) { var path = size === 'preview' ? p.preview : p.thumb; await sign([path]); return url(path); },
    label: function (p, i, list) {
      $('lb-pub').hidden = !(p.status === 'pending' || p.status === 'hidden');
      $('lb-hide').hidden = !(p.status === 'pending' || p.status === 'published');
      return when(p.at) + ' · ' + (i + 1) + ' of ' + list.length;
    }
  });
  $('lb-pub').addEventListener('click', function (e) { var p = viewer.current(); if (p) set([p.id], 'published', e.currentTarget); });
  $('lb-hide').addEventListener('click', function (e) { var p = viewer.current(); if (p) set([p.id], 'hidden', e.currentTarget); });

  // ---------------------------------------------------------------- sign in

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

  setInterval(function () {
    if (document.visibilityState === 'visible' && data && !busy && !viewer.isOpen() && pages === 1) load();
  }, 30000);

  (async function init() {
    if (!(await sb.auth.getSession()).data.session) { show('login'); return; }
    await load();
  })();
})();
