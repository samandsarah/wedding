/* Guest photo page (/photos) for Sarah & Sam's wedding.
 *
 * Uploading is the site's own (upload.js): joined guests send shrunken photos to a private
 * bucket, and a worker at home collects them and makes the gallery copies. The gallery below shows
 * those small, sanitized copies. Both are for joined guests only (same Supabase session as Cat
 * Bingo and the playlist): the photos_feed RPC checks membership, and images come from a private
 * bucket through signed URLs that expire after an hour. config.js can switch uploading off and
 * can add a Google Drive link for videos and originals.
 */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var PH = window.WEDDING_PHOTOS || {};
  var BUCKET = 'guest-photos';
  var PAGE = 30;
  var POLL_MS = 90000;
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- upload card

  var uploadsOn = PH.uploads !== false;
  var driveUrl = String(PH.driveUrl || '').trim();
  var driveOk = /^https:\/\/drive\.google\.com\/drive\/(u\/\d\/)?folders\/[A-Za-z0-9_\-]+(\?[A-Za-z0-9=&_\-]*)?$/.test(driveUrl);
  var joined = null;            // null until the gallery has answered
  var uploadInView = true;
  if (driveOk) { $('drive-link').href = driveUrl; $('drive-note').hidden = false; }

  // What the upload card shows: the button for joined guests, a pointer to the guest code for
  // everyone else, or "open soon" while uploading is switched off in config.js.
  function showUpload() {
    $('upload-soon').hidden = uploadsOn;
    $('upload-live').hidden = !(uploadsOn && joined === true);
    $('upload-locked').hidden = !(uploadsOn && joined === false);
    $('fab').hidden = !(uploadsOn && joined === true) || uploadInView;
  }
  function setJoined(v) { joined = v; showUpload(); }
  showUpload();
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      uploadInView = entries[0].isIntersecting;
      showUpload();
    }, { rootMargin: '0px 0px -40% 0px' }).observe($('upload'));
  }
  // With the guest code switched off (Review -> Settings) one tap opens the album; otherwise the
  // button leads to the code field in the gallery section.
  var codeFree = false;
  $('unlock-btn').addEventListener('click', function (e) {
    if (codeFree) { join('', $('unlock-status'), e.currentTarget); return; }
    $('gallery').scrollIntoView({ behavior: 'smooth', block: 'start' });
    var field = $('join-code');
    setTimeout(function () { try { field.focus({ preventScroll: true }); } catch (e2) { field.focus(); } }, 450);
  });

  // ---------------------------------------------------------------- helpers

  var sb = null;
  try {
    sb = window.supabase.createClient(CFG.url, CFG.key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
    });
  } catch (e) { /* gallery shows its error state; uploads still work */ }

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
  function setStatus(el, msg, isError) { el.textContent = msg || ''; el.classList.toggle('is-error', !!isError); }

  var MESSAGES = {
    bad_code: 'That code did not work. Check the card and try again.',
    too_many_attempts: 'Too many tries. Please wait 15 minutes.',
    joining_closed: 'The guest list is closed.',
    network: 'No connection. Try again when you are back online.'
  };
  function friendly(err) {
    var m = String((err && (err.message || err.error || err)) || 'Something went wrong');
    for (var k in MESSAGES) if (m.indexOf(k) !== -1) return MESSAGES[k];
    if (/Failed to fetch|NetworkError|Load failed|network/i.test(m)) return MESSAGES.network;
    return m;
  }
  function isNotAdmitted(err) { return !!err && /not_admitted|not_signed_in|JWT|jwt/.test(String(err.message || err)); }

  var WHEN = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Puerto_Rico' });
  function when(iso) { try { return WHEN.format(new Date(iso)); } catch (e) { return ''; } }
  function t(p) { return Date.parse(p.at); }
  function newerFirst(a, b) { return t(b) - t(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0); }

  // ---------------------------------------------------------------- signed URLs (private bucket)

  var signed = new Map();
  async function sign(paths) {
    var now = Date.now();
    var need = Array.from(new Set(paths.filter(function (p) {
      var s = p && signed.get(p);
      return p && (!s || s.exp - now < 5 * 60 * 1000);
    })));
    for (var i = 0; i < need.length; i += 100) {
      var res = await sb.storage.from(BUCKET).createSignedUrls(need.slice(i, i + 100), 3600);
      (res.data || []).forEach(function (r) {
        if (r.signedUrl) signed.set(r.path, { url: r.signedUrl, exp: now + 3600 * 1000 });
      });
    }
  }
  async function urlFor(path) {
    if (!path) return null;
    await sign([path]);
    var s = signed.get(path);
    return s ? s.url : null;
  }

  // ---------------------------------------------------------------- gallery state

  var items = [];             // loaded photos, newest first
  var tiles = new Map();      // id -> <li>
  var more = false, total = 0, loadingMore = false, waiting = [];
  var pollTimer = null;

  function view(which) {
    ['loading', 'locked', 'error', 'empty'].forEach(function (v) { $('gallery-' + v).hidden = v !== which; });
    var showing = which === 'grid' || which === 'empty';
    $('grid').hidden = which !== 'grid';
    $('refresh').hidden = !showing;
    if (!showing) { $('more').hidden = true; $('new-pill').hidden = true; }
  }

  function countText() {
    $('photo-count').textContent = total ? total + (total === 1 ? ' photo.' : ' photos.') : '';
  }

  function tile(p) {
    var li = tiles.get(p.id);
    if (li) return li;
    var im = h('img', { alt: '', loading: 'lazy', decoding: 'async', width: 320, height: 320 });
    var s = signed.get(p.thumb);
    if (s) im.src = s.url;
    im.addEventListener('error', function retry() {       // signed URL expired while the page sat open
      im.removeEventListener('error', retry);
      signed.delete(p.thumb);
      urlFor(p.thumb).then(function (u) { if (u) im.src = u; });
    });
    var btn = h('button', { type: 'button', className: 'ph-tile', 'aria-label': 'Photo shared ' + when(p.at),
                            onclick: function () { viewer.open(items.findIndex(function (x) { return x.id === p.id; })); } }, im);
    li = h('li', null, btn);
    tiles.set(p.id, li);
    return li;
  }

  function render() {
    var grid = $('grid');
    items.sort(newerFirst);
    items.forEach(function (p, i) {
      var li = tile(p);
      if (grid.children[i] !== li) grid.insertBefore(li, grid.children[i] || null);
    });
    while (grid.children.length > items.length) grid.removeChild(grid.lastChild);
    countText();
    $('more').hidden = !more;
    $('videos-note').hidden = !items.length || !driveOk;
    view(items.length ? 'grid' : 'empty');
    viewer.refresh();
  }

  async function feed(before) {
    return sb.rpc('photos_feed', {
      p_before: before ? before.at : null, p_before_id: before ? before.id : null, p_limit: PAGE
    });
  }

  async function loadFirst() {
    if (!sb) { showError('The gallery could not start on this browser.'); return; }
    view('loading');
    var sess = await sb.auth.getSession();
    if (!sess.data.session) { await showLocked(); return; }
    var res;
    try { res = await feed(null); } catch (e) { showError(friendly(e)); return; }
    if (res.error) {
      if (isNotAdmitted(res.error)) { await showLocked(); return; }
      showError(friendly(res.error));
      return;
    }
    setJoined(true);
    await sign(res.data.photos.map(function (p) { return p.thumb; }));
    items = res.data.photos.slice();
    more = res.data.more;
    total = res.data.total;
    render();
    startPolling();
  }

  async function loadMore() {
    if (!more || loadingMore || !items.length) return false;
    loadingMore = true;
    $('more').disabled = true;
    try {
      var res = await feed(items[items.length - 1]);
      if (res.error) throw res.error;
      await sign(res.data.photos.map(function (p) { return p.thumb; }));
      var have = new Set(items.map(function (p) { return p.id; }));
      res.data.photos.forEach(function (p) { if (!have.has(p.id)) items.push(p); });
      more = res.data.more;
      total = res.data.total;
      render();
      return true;
    } catch (e) {
      $('more').textContent = 'Could not load more. Tap to try again.';
      return false;
    } finally {
      loadingMore = false;
      $('more').disabled = false;
    }
  }

  // New photos: prepend straight away if the gallery is not scrolled into, otherwise wait behind
  // a "new photos" button so the page never jumps under someone's thumb. Photos that were hidden
  // since the last check drop out.
  async function checkNew() {
    if (!items.length && $('grid').hidden && $('gallery-empty').hidden) return;
    var res;
    try { res = await feed(null); } catch (e) { return; }
    if (res.error || !res.data) return;
    var page = res.data.photos;
    var inPage = new Set(page.map(function (p) { return p.id; }));
    var oldest = page.length ? t(page[page.length - 1]) : Infinity;
    var before = items.length;
    items = items.filter(function (p) { return inPage.has(p.id) || (res.data.more && t(p) < oldest); });
    var removed = before - items.length;
    var have = new Set(items.map(function (p) { return p.id; }).concat(waiting.map(function (p) { return p.id; })));
    var fresh = page.filter(function (p) { return !have.has(p.id); });
    total = res.data.total;
    if (fresh.length) {
      await sign(fresh.map(function (p) { return p.thumb; }));
      var gridTop = $('grid').getBoundingClientRect().top;
      if (gridTop > 80 || !items.length) items = items.concat(fresh);
      else waiting = waiting.concat(fresh);
    }
    if (!items.length && !waiting.length && page.length) { items = page; more = res.data.more; }
    if (fresh.length || removed) render(); else countText();
    var pill = $('new-pill');
    pill.hidden = !waiting.length;
    pill.textContent = waiting.length === 1 ? '↑ 1 new photo' : '↑ ' + waiting.length + ' new photos';
  }

  $('new-pill').addEventListener('click', function () {
    items = items.concat(waiting);
    waiting = [];
    $('new-pill').hidden = true;
    render();
    $('gallery').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () { if (document.visibilityState === 'visible') checkNew(); }, POLL_MS);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && pollTimer) checkNew();
  });

  $('refresh').addEventListener('click', function () {
    var b = $('refresh');
    b.disabled = true;
    checkNew().finally(function () {
      if (waiting.length) $('new-pill').click();
      b.disabled = false;
    });
  });
  $('more').addEventListener('click', function () {
    $('more').textContent = 'Show more photos';
    loadMore();
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      if (entries[0].isIntersecting) loadMore();
    }, { rootMargin: '600px 0px' }).observe($('more'));
  }

  function showError(msg) {
    setStatus($('gallery-error-text'), 'We could not load the photos (' + msg + ').', true);
    view('error');
  }
  $('retry').addEventListener('click', loadFirst);

  // ---------------------------------------------------------------- joining (guests only)

  async function codeOptional() {
    try {
      var r = await sb.rpc('event_info');
      return !!(r.data && r.data.code_required === false && r.data.joining_open);
    } catch (e) { return false; }
  }

  async function showLocked() {
    var open = await codeOptional();
    codeFree = open;
    $('join-form').hidden = open;
    $('open-join').hidden = !open;
    if (open) {
      $('upload-locked-text').textContent = 'Photo sharing is for our wedding guests. Open the album first, then add your photos here.';
      $('unlock-btn').textContent = 'Open the album';
      $('gallery-locked-text').textContent = 'The gallery is for our wedding guests. Tap below to see what everyone has shared.';
    }
    setJoined(false);
    view('locked');
  }

  async function enter(code, status) {
    var s = await sb.auth.getSession();
    if (!s.data.session) {
      var signIn = await sb.auth.signInAnonymously();
      if (signIn.error) {
        setStatus(status, /rate limit/i.test(signIn.error.message)
          ? 'Lots of people are joining from this Wi-Fi right now. Try again in a few minutes, or switch to mobile data.'
          : 'Could not start: ' + friendly(signIn.error), true);
        return false;
      }
    }
    var res = await sb.rpc('join_event', { p_code: code });
    if (res.error) { setStatus(status, friendly(res.error), true); return false; }
    if (!res.data.ok) { setStatus(status, MESSAGES[res.data.error] || res.data.error, true); return false; }
    setStatus(status, '');
    return true;
  }

  async function join(code, status, button) {
    if (button) button.disabled = true;
    setStatus(status, 'Opening the gallery…');
    try {
      if (await enter(code, status)) await loadFirst();
    } catch (e) {
      setStatus(status, friendly(e), true);
    } finally {
      if (button) button.disabled = false;
    }
  }

  $('join-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var code = $('join-code').value.trim();
    if (!code) { setStatus($('join-status'), 'Type the code first.', true); return; }
    join(code, $('join-status'), e.target.querySelector('button'));
  });
  $('open-join-btn').addEventListener('click', function (e) {
    join('', $('open-join-status'), e.currentTarget);
  });

  // ---------------------------------------------------------------- viewer

  var viewer = window.WeddingPhotoViewer.create({
    dialog: $('lightbox'), img: $('lb-img'), caption: $('lb-caption'), stage: $('lb-stage'),
    prev: $('lb-prev'), next: $('lb-next'),
    list: function () { return items; },
    hasMore: function () { return more; },
    more: loadMore,
    url: function (p, size) { return urlFor(size === 'preview' ? p.preview : p.thumb); },
    label: function (p, i) { return 'Shared ' + when(p.at) + ' · ' + (i + 1) + ' of ' + Math.max(total, items.length); }
  });

  // ---------------------------------------------------------------- uploading

  // After a batch is sent the worker needs a little while to collect it; look for the new photos
  // a few times instead of making the guest refresh.
  var afterTimers = [];
  if (sb && uploadsOn) {
    window.WeddingPhotoUpload.create({
      sb: sb, cfg: CFG, h: h,
      elements: { input: $('file-input'), label: $('upload-label'), tray: $('tray'), list: $('tray-list'),
                  status: $('upload-status'), notes: $('upload-notes') },
      onSent: function () {
        afterTimers.forEach(clearTimeout);
        afterTimers = [20000, 45000, 90000, 180000].map(function (ms) {
          return setTimeout(function () { checkNew().then(function () { if (waiting.length && !items.length) $('new-pill').click(); }); }, ms);
        });
      },
      onLocked: function () { showLocked(); }
    });
  }

  // ---------------------------------------------------------------- start

  (async function init() {
    var m = location.hash.match(/(?:^#|&)join=([^&]+)/);
    if (m && sb) {
      history.replaceState(null, '', location.pathname + location.search + '#gallery');
      view('loading');
      var ok = false;
      try { ok = await enter(decodeURIComponent(m[1]), $('join-status')); } catch (e) { /* falls through */ }
      if (!ok) { await showLocked(); return; }
    }
    try { await loadFirst(); } catch (e) { showError(friendly(e)); }
  })();
})();
