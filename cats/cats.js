/* Ocean Park Cat Bingo: guest page.
 * Talks to Supabase only through RPC functions and private Storage (see the cat-bingo repo).
 * Every user-supplied string is rendered with textContent, never innerHTML.
 */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
  });

  var PLAYER_KEY = 'catbingo.player';
  var POLL_MS = 10000;
  var MAX_EDGE = 1600;
  var LOC_KEY = 'catbingo.useLocation';
  var JPEG_QUALITY = 0.82;
  var MAX_BYTES = 10 * 1024 * 1024;
  var MAX_BATCH = 10;
  var CAT_ICON = '../assets/cat.svg';

  var state = null;                 // last get_state() result
  var playerId = storageGet(PLAYER_KEY);
  var tray = [];                    // photos being prepared/uploaded this session
  var signed = new Map();           // "bucket/path" -> { url, exp }
  var pollTimer = null;
  var inFlight = null;
  var again = false;
  var noticeKey = '';
  var boardMode = 'players';        // leaderboard: 'players' or 'cats'
  var galleryToken = 0;
  var expandedRows = new Set();     // leaderboard rows the user opened
  var trayTimer = null;

  // Game feel (decoration only). The card is dealt face down and flips over, ring by ring from
  // the boss, once it scrolls into view. Cats a player found since this device last looked, and
  // newly completed bingo lines, get a celebration once; what was celebrated is kept per player
  // in localStorage, so clearing it only means a second party.
  var FUN = window.CatBingoFun;
  var SEEN_PREFIX = 'catbingo.seen.';
  var BINGO_PREFIX = 'catbingo.bingos.';
  var DEAL_RING_MS = 170;
  var FLIP_MS = 620;
  var deal = { state: 'done', start: 0, doneAt: -1e9, timer: null };   // waiting -> dealing -> done
  var gridSig = '';
  var shownFound = null;

  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- small helpers

  function storageGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function storageSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode */ } }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'text') el.textContent = v;
        else if (k === 'className') el.className = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  }

  function newToken() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }

  function setStatus(el, msg, isError) {
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
  }

  function ago(iso) {
    var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(iso).toLocaleDateString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  }

  var MESSAGES = {
    not_your_player: 'That player belongs to another phone.',
    uploads_closed: 'Uploads are closed. Thanks for playing!',
    upload_missing: 'The upload did not finish. Tap Retry.',
    bad_nickname: 'Nicknames need 1–24 characters (no < > { }).',
    too_many_players: 'That is the most players for one phone.',
    bad_name: 'Cat names need 1–24 characters (no < > { }).',
    already_named: 'Someone already named this cat.',
    not_discoverer: 'Only the first finder can name this cat.',
    no_such_cat: 'That cat is no longer in the catalog.',
    bad_code: 'That code did not work. Check the card and try again.',
    too_many_attempts: 'Too many tries. Please wait 15 minutes.',
    joining_closed: 'The game is closed to new players.',
    network: 'No connection. Tap Retry when you are back online.'
  };
  function friendly(err) {
    var m = (err && (err.message || err.error || err)) || 'Something went wrong';
    m = String(m);
    for (var k in MESSAGES) if (m.indexOf(k) !== -1) return MESSAGES[k];
    if (/row-level security|403|Unauthorized/i.test(m)) return 'Upload limit reached, or uploads are closed.';
    if (/too large|413|exceeded the maximum/i.test(m)) return 'That photo is too large (10 MB max).';
    if (/Failed to fetch|NetworkError|Load failed|network/i.test(m)) return MESSAGES.network;
    return m;
  }
  function isNotAdmitted(err) { return !!err && /not_admitted|not_signed_in|JWT|jwt/.test(String(err.message || err)); }

  // ---------------------------------------------------------------- views

  function show(view) {
    ['loading', 'join', 'player', 'game'].forEach(function (v) { $('view-' + v).hidden = v !== view; });
    $('hero-game').hidden = view !== 'game';
    $('player-chip').hidden = view !== 'game';
    if (view !== 'game') $('howto').open = true;
  }

  function connection(msg) {
    $('conn').hidden = !msg;
    $('conn').textContent = msg || '';
  }

  // ---------------------------------------------------------------- session & state

  async function currentUserId() {
    var res = await sb.auth.getSession();
    return res.data.session ? res.data.session.user.id : null;
  }

  function refresh() {
    if (inFlight) { again = true; return inFlight; }
    inFlight = doRefresh().finally(function () {
      inFlight = null;
      if (again) { again = false; refresh(); }
    });
    return inFlight;
  }

  async function doRefresh() {
    var res;
    try {
      res = await sb.rpc('get_state', { p_player: playerId || null });
    } catch (e) {
      connection('No connection. We will keep trying.');
      return;
    }
    if (res.error) {
      if (isNotAdmitted(res.error)) { stopPolling(); state = null; await showEntry(); return; }
      connection('Could not reach the game (' + friendly(res.error) + '). Retrying…');
      return;
    }
    connection('');
    state = res.data;
    if (!state.player_id) {
      if (state.players.length === 1) { setPlayer(state.players[0].id); return; }
      if (state.players.length === 0) { stopPolling(); show('player'); return; }
      show('game');
      render();
      openPlayerDialog();
      startPolling();
      return;
    }
    show('game');
    render();
    startPolling();
  }

  function setPlayer(id) {
    var changed = id !== playerId;
    playerId = id;
    storageSet(PLAYER_KEY, id);
    noticeKey = '';
    if (changed) redeal();
    refresh();
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () { if (document.visibilityState === 'visible') refresh(); }, POLL_MS);
  }
  function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && pollTimer) refresh();
  });

  // ---------------------------------------------------------------- joining

  function codeFromHash() {
    var m = location.hash.match(/(?:^#|&)join=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  // Sign in (anonymously) if needed and join the event. With the game code switched off in
  // Review -> Settings, any code (even '') is accepted.
  var openJoin = false;
  var SCREEN_MODE = false;
  async function enter(code, status) {
    if (!(await currentUserId())) {
      var signIn = await sb.auth.signInAnonymously();
      if (signIn.error) {
        setStatus(status, /disabled|not enabled/i.test(signIn.error.message) ? 'The game is not open yet.'
          : /rate limit/i.test(signIn.error.message)
            ? 'Lots of people are joining from this Wi-Fi right now. Try again in a few minutes, or switch to mobile data.'
            : 'Could not start: ' + friendly(signIn.error), true);
        return false;
      }
    }
    var res = await sb.rpc('join_event', { p_code: code });
    if (res.error) { setStatus(status, friendly(res.error), true); return false; }
    if (!res.data.ok) { setStatus(status, MESSAGES[res.data.error] || res.data.error, true); return false; }
    return true;
  }
  async function codeOptional() {
    try {
      var r = await sb.rpc('event_info');
      return !!(r.data && r.data.code_required === false && r.data.joining_open);
    } catch (e) { return false; }
  }
  // Not joined yet: show the code form, or (code switched off) go straight to "who's playing?".
  async function showEntry() {
    openJoin = await codeOptional();
    if (openJoin && SCREEN_MODE) { if (await enter('', $('join-status'))) await refresh(); else show('join'); return; }
    show(openJoin ? 'player' : 'join');
  }

  async function join(code) {
    var status = $('join-status');
    var button = $('join-form').querySelector('button');
    show('join');
    button.disabled = true;
    setStatus(status, 'Joining…');
    try {
      if (!(await enter(code, status))) return;
      setStatus(status, '');
      await refresh();
    } catch (e) {
      setStatus(status, friendly(e), true);
    } finally {
      button.disabled = false;
    }
  }

  $('join-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var code = $('join-code').value.trim();
    if (!code) { setStatus($('join-status'), 'Type the game code first.', true); return; }
    join(code);
  });

  // ---------------------------------------------------------------- players

  async function createPlayer(nickname, statusEl, button) {
    nickname = nickname.trim();
    if (!nickname) { setStatus(statusEl, 'Type a nickname first.', true); return false; }
    button.disabled = true;
    setStatus(statusEl, 'Saving…');
    try {
      var res = await sb.rpc('create_player', { p_nickname: nickname });
      if (res.error) { setStatus(statusEl, friendly(res.error), true); return false; }
      setStatus(statusEl, '');
      setPlayer(res.data.id);
      return true;
    } catch (e) {
      setStatus(statusEl, friendly(e), true);
      return false;
    } finally {
      button.disabled = false;
    }
  }

  $('player-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var button = e.target.querySelector('button');
    if (openJoin && !state) {
      if (!$('player-name').value.trim()) { setStatus($('player-status'), 'Type a name first.', true); return; }
      button.disabled = true;
      setStatus($('player-status'), 'Joining…');
      var ok = await enter('', $('player-status'));
      button.disabled = false;
      if (!ok) return;
    }
    createPlayer($('player-name').value, $('player-status'), button);
  });

  $('add-player-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var ok = await createPlayer($('new-player-name').value, $('add-player-status'), e.target.querySelector('button'));
    if (ok) { $('new-player-name').value = ''; $('player-dialog').close(); }
  });

  function openPlayerDialog() {
    var list = $('player-list');
    list.replaceChildren();
    (state ? state.players : []).forEach(function (p) {
      list.appendChild(h('li', null, h('button', {
        type: 'button',
        'aria-pressed': p.id === playerId ? 'true' : 'false',
        text: p.name + (p.scout ? ' (scout)' : ''),
        onclick: function () { $('player-dialog').close(); setPlayer(p.id); }
      })));
    });
    setStatus($('add-player-status'), '');
    if (!$('player-dialog').open) $('player-dialog').showModal();
  }
  $('player-chip').addEventListener('click', openPlayerDialog);

  // ---------------------------------------------------------------- signed image URLs

  async function signPaths(bucket, paths) {
    var now = Date.now();
    var need = paths.filter(function (p) {
      var s = signed.get(bucket + '/' + p);
      return p && (!s || s.exp - now < 5 * 60 * 1000);
    });
    need = Array.from(new Set(need));
    if (!need.length) return;
    try {
      var res = await sb.storage.from(bucket).createSignedUrls(need, 3600);
      (res.data || []).forEach(function (r) {
        if (r.signedUrl && !r.error) signed.set(bucket + '/' + r.path, { url: r.signedUrl, exp: now + 3600 * 1000 });
      });
    } catch (e) { /* images fall back to the cat icon */ }
  }
  function signedUrl(bucket, path) {
    var s = path && signed.get(bucket + '/' + path);
    return s ? s.url : null;
  }
  function catImg(path, alt) {
    var url = signedUrl('cats', path);
    return h('img', { src: url || CAT_ICON, alt: alt || '', loading: 'lazy', className: url ? null : 'is-placeholder' });
  }

  // ---------------------------------------------------------------- rendering

  async function render() {
    var cats = state.cats;
    var paths = cats.map(function (c) { return c.thumb; })
      .concat(state.submissions.map(function (s) { return s.crop; }))
      .filter(Boolean);
    await signPaths('cats', paths);

    var me = state.players.filter(function (p) { return p.id === state.player_id; })[0];
    $('player-chip-name').textContent = me ? me.name + (me.scout ? ' · scout' : '') : '';
    $('scout-note').hidden = !state.scout;
    var found = cats.filter(function (c) { return c.found; }).length;
    countTo($('found-count'), found);
    $('cat-count').textContent = cats.length;
    $('meter-fill').style.width = cats.length ? Math.round(100 * found / cats.length) + '%' : '0';
    $('review-link').hidden = state.role !== 'organizer';

    var closed = !state.uploads_open;
    $('upload-label').classList.toggle('is-disabled', closed);
    $('file-input').disabled = closed;
    $('locopt').hidden = closed;
    $('upload-hint').textContent = closed
      ? 'Uploads are closed. Thanks for playing!'
      : 'Choose photos from your library. Picking several at once is fine.';

    if (map && Date.now() - mapLoadedAt > 60000) refreshMap(false);
    renderNotices();
    renderGrid();
    renderPhotos();
    renderBoard();
  }

  // Bingo card: the smallest k×k square (k >= 3) that fits every cat, the boss in the centre.
  // Odd k: the boss takes the centre cell. Even k has no centre cell, so the boss takes the
  // middle 2×2 block. Other cats fill the remaining cells in order; leftover cells stay empty.
  function cardSize(n, hasBoss) {
    var k = 3;
    while ((hasBoss && k % 2 === 0 ? k * k - 3 : k * k) < n) k++;
    return k;
  }

  function catById(id) {
    return state ? state.cats.filter(function (x) { return x.id === id; })[0] : null;
  }

  function catTile(c) {
    return h('button', {
      type: 'button',
      className: 'cb-cat' + (c.found ? ' is-found' : '') + (c.featured ? ' is-boss' : ''),
      'data-cat': c.id,
      'aria-label': c.name + ', ' + (c.found ? 'found' : 'not found yet') + (c.featured ? ', the boss' : ''),
      onclick: function () {
        if (deal.state === 'waiting') { startDeal(); return; }   // a tap on a face-down card deals
        openCat(catById(c.id) || c);
      }
    },
      catImg(c.thumb, ''),
      c.featured ? h('span', { className: 'cb-boss', text: 'Boss' }) : null,
      c.found ? h('span', { className: 'cb-stamp', 'aria-hidden': 'true', text: '✓' }) : null,
      h('span', { className: 'cb-cat-name', text: c.named ? c.name : 'Mystery #' + c.number }),
      h('span', { className: 'cb-back', 'aria-hidden': 'true' }));
  }

  // Where every cat sits: cells[row][col] is a cat or null. The boss fills the centre (all four
  // cells of the 2×2 block when k is even); the others fill the remaining cells row by row, the
  // same order CSS grid auto-placement uses, so this matches what is on screen.
  function cardLayout(cats) {
    var boss = cats.filter(function (c) { return c.featured; })[0];
    var k = cardSize(cats.length, !!boss);
    var span = k % 2 ? 1 : 2;
    var lo = (k - span) / 2;
    var others = cats.filter(function (c) { return c !== boss; });
    var cells = [], i = 0;
    for (var r = 0; r < k; r++) {
      cells.push([]);
      for (var col = 0; col < k; col++) {
        var centre = boss && r >= lo && r < lo + span && col >= lo && col < lo + span;
        cells[r].push(centre ? boss : others[i++] || null);
      }
    }
    return { k: k, span: span, lo: lo, boss: boss, cells: cells };
  }

  // This player's finished lines: rows, columns and both diagonals where every cell holds a cat
  // they found. Empty cells never count, so a line needs a full set of cats.
  function bingoLines(L) {
    var k = L.k, out = [];
    function check(cells, kind) {
      if (!cells.every(function (c) { return c && c.found; })) return;
      var ids = cells.map(function (c) { return c.id; })
        .filter(function (id, i, all) { return all.indexOf(id) === i; });
      out.push({ kind: kind, ids: ids, key: ids.slice().sort().join(',') });
    }
    for (var i = 0; i < k; i++) {
      check(L.cells[i], 'row');
      check(L.cells.map(function (row) { return row[i]; }), 'column');
    }
    check(L.cells.map(function (row, j) { return row[j]; }), 'diagonal');
    check(L.cells.map(function (row, j) { return row[k - 1 - j]; }), 'diagonal');
    return out;
  }

  function renderGrid() {
    var grid = $('cat-grid');
    var cats = state.cats;
    grid.hidden = !cats.length;
    $('cat-empty').hidden = cats.length > 0;
    if (!cats.length) { grid.replaceChildren(); gridSig = ''; $('bingo-banner').hidden = true; return; }
    var L = cardLayout(cats);
    var lines = bingoLines(L);
    var full = cats.length > 1 && cats.every(function (c) { return c.found; })
      ? 'all:' + cats.map(function (c) { return c.id; }).sort().join(',') : null;

    // Rebuild only when something on the card changed, so the 10-second refresh never cuts an
    // animation short.
    var sig = JSON.stringify([L.k, cats.map(function (c) {
      return [c.id, c.found, c.featured, c.named ? c.name : c.number, signedUrl('cats', c.thumb)];
    })]);
    if (sig !== gridSig) {
      gridSig = sig;
      var onLine = new Set();
      lines.forEach(function (ln) { ln.ids.forEach(function (id) { onLine.add(id); }); });
      var mid = (L.k - 1) / 2, kids = [];
      for (var r = 0; r < L.k; r++) {
        for (var col = 0; col < L.k; col++) {
          var c = L.cells[r][col];
          var ring = Math.floor(Math.max(Math.abs(r - mid), Math.abs(col - mid)));
          var delay = ring * DEAL_RING_MS + ((r * 7 + col * 3) % 4) * 40;
          var li;
          if (c && c === L.boss) {
            if (r !== L.lo || col !== L.lo) continue;   // the rest of the boss's 2×2 block
            li = h('li', { className: 'is-centre' + (L.span === 2 ? ' is-big' : ''), 'data-delay': 0 }, catTile(c));
            li.style.gridRow = (L.lo + 1) + ' / span ' + L.span;
            li.style.gridColumn = (L.lo + 1) + ' / span ' + L.span;
          } else if (c) {
            li = h('li', { 'data-delay': delay }, catTile(c));
          } else {
            li = h('li', { className: 'is-empty', 'aria-hidden': 'true', 'data-delay': delay });
          }
          if (c && onLine.has(c.id)) li.classList.add('is-line');
          kids.push(li);
        }
      }
      grid.style.setProperty('--k', L.k);
      grid.replaceChildren.apply(grid, kids);
      setDealDelays();
      // Re-observe so a card that is already fully on screen (nothing scrolls, so the
      // observer would never fire again) still gets dealt.
      if (deal.state === 'waiting' && dealObserver) { dealObserver.unobserve(grid); dealObserver.observe(grid); }
    }
    grid.classList.toggle('is-facedown', deal.state === 'waiting');
    grid.classList.toggle('is-dealing', deal.state === 'dealing');

    var banner = $('bingo-banner');
    var text = full ? 'Full card! Every cat found 🏆'
      : lines.length === 1 ? 'Bingo! 🎉'
      : lines.length ? 'Bingo × ' + lines.length + '! 🎉' : '';
    if (banner.textContent !== text) banner.textContent = text;
    banner.hidden = !text;
    banner.classList.toggle('is-waiting', deal.state !== 'done');   // keeps its space, unseen
    if (deal.state === 'done') celebrate(lines, full);
  }

  // ---------------------------------------------------------------- game feel (no server calls)

  function setDealDelays() {
    var elapsed = deal.state === 'dealing' ? performance.now() - deal.start : 0;
    Array.prototype.forEach.call($('cat-grid').children, function (li) {
      li.style.setProperty('--d', (Number(li.getAttribute('data-delay')) - elapsed) + 'ms');
    });
  }

  function startDeal() {
    if (deal.state !== 'waiting') return;
    var grid = $('cat-grid');
    deal.state = 'dealing';
    deal.start = performance.now();
    setDealDelays();
    grid.classList.remove('is-facedown');
    grid.classList.add('is-dealing');
    var longest = 0;
    Array.prototype.forEach.call(grid.children, function (li) {
      longest = Math.max(longest, Number(li.getAttribute('data-delay')));
    });
    clearTimeout(deal.timer);
    deal.timer = setTimeout(function () {
      deal.state = 'done';
      deal.doneAt = performance.now();
      grid.classList.remove('is-dealing');
      var banner = $('bingo-banner');
      banner.classList.remove('is-waiting');
      if (banner.textContent) FUN.replay(banner, 'is-new');
      if (state) renderGrid();
    }, longest + FLIP_MS + 80);
  }

  // Deal the card once three quarters of it is on screen (or it fills most of the screen). Without
  // IntersectionObserver, or with reduced motion, the card is simply shown face up.
  var dealObserver = FUN.motion && 'IntersectionObserver' in window
    ? new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        var viewH = e.rootBounds ? e.rootBounds.height : window.innerHeight;
        if (!e.target.children.length) return;   // not built yet: a tiny empty box is always "visible"
        if (e.isIntersecting && (e.intersectionRatio >= 0.75 || e.intersectionRect.height >= 0.6 * viewH)) startDeal();
      });
    }, { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.9, 1] })
    : null;

  function redeal() {
    if (!dealObserver) return;
    var grid = $('cat-grid');
    clearTimeout(deal.timer);
    deal.state = 'waiting';
    gridSig = '';
    grid.classList.remove('is-dealing');
    dealObserver.unobserve(grid);
    dealObserver.observe(grid);
  }
  redeal();

  function readSet(key) {
    try {
      var v = JSON.parse(storageGet(key) || 'null');
      return Array.isArray(v) ? new Set(v) : null;
    } catch (e) { return null; }
  }
  function writeSet(key, set) { storageSet(key, JSON.stringify(Array.from(set))); }

  function tileOf(id) { return $('cat-grid').querySelector('[data-cat="' + id + '"]'); }   // ids are uuids

  // New finds since this device last looked, then new bingo lines: each celebrated once.
  function celebrate(lines, full) {
    if (!state || !state.player_id) return;
    var pid = state.player_id;
    var me = state.players.filter(function (p) { return p.id === pid; })[0];

    var seenKey = SEEN_PREFIX + pid;
    var seen = readSet(seenKey) || new Set();
    var fresh = state.cats.filter(function (c) { return c.found && !seen.has(c.id); });
    // Just after the deal the new finds have only now flipped over: stamp and glow them. A find
    // that arrives while the page is open flips over again, from grey to colour.
    var reflip = performance.now() - deal.doneAt > 1500;
    var stampAt = reflip ? 520 : 0;
    fresh.forEach(function (c, i) {
      seen.add(c.id);
      var btn = tileOf(c.id);
      if (!btn) return;
      var li = btn.parentNode;
      li.style.setProperty('--n', i * 200 + 'ms');
      li.style.setProperty('--n2', i * 200 + stampAt + 'ms');
      li.classList.toggle('is-reflip', reflip);
      FUN.replay(li, 'is-new');
      setTimeout(function () { FUN.from(btn, 30); }, i * 200 + stampAt + 60);
    });
    if (fresh.length) {
      writeSet(seenKey, seen);
      var label = function (c) { return c.named ? c.name : 'a mystery cat'; };
      FUN.toast(fresh.length === 1 ? 'New find: ' + label(fresh[0]) + '! 🐾' : plural(fresh.length, 'new cat') + ' found! 🐾');
      fresh.forEach(function (c) {
        if (me && c.first_finder === me.name) FUN.toast('You were the first to spot ' + label(c) + '! 🌟');
      });
    }

    var doneKey = BINGO_PREFIX + pid;
    var done = readSet(doneKey) || new Set();
    var newLines = lines.filter(function (ln) { return !done.has(ln.key); });
    var newFull = full && !done.has(full);
    if (!newLines.length && !newFull) return;
    newLines.forEach(function (ln) { done.add(ln.key); });
    if (newFull) done.add(full);
    writeSet(doneKey, done);
    setTimeout(function () {
      var wave = 0;
      newLines.forEach(function (ln) {
        ln.ids.forEach(function (id) {
          var btn = tileOf(id);
          if (!btn) return;
          btn.parentNode.style.setProperty('--w', (wave++ * 90) + 'ms');
          FUN.replay(btn.parentNode, 'is-bingo');
        });
      });
      FUN.replay($('bingo-banner'), 'is-new');
      FUN.party(newFull ? 110 : 70);
      if (newFull) FUN.toast('Full card! You found every cat 🏆');
      else FUN.toast(newLines.length === 1 ? 'BINGO! You finished a ' + newLines[0].kind + '! 🎉' : 'BINGO × ' + newLines.length + '! 🎉');
    }, fresh.length ? 900 + fresh.length * 200 : 150);
  }

  // The found counter ticks up (from 0 on arrival), then bumps.
  function countTo(el, to) {
    var from = shownFound == null ? 0 : shownFound;
    shownFound = to;
    if (!FUN.motion || from === to) { el.textContent = to; return; }
    var t0 = performance.now(), dur = Math.min(1200, 300 + 110 * Math.abs(to - from));
    (function step(now) {
      var p = Math.min(1, (now - t0) / dur);
      el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - p, 3)));
      if (p < 1) requestAnimationFrame(step);
      else if (to > from) FUN.replay(el, 'is-bump');
    })(t0);
  }

  document.querySelector('.cb-hero-cat').addEventListener('click', function (e) {
    FUN.replay(e.currentTarget, 'is-wiggle');
  });

  function openCat(c) {
    var img = $('cat-dialog-img');
    img.replaceChildren(catImg(c.thumb, c.name));
    $('cat-dialog-title').textContent = c.name;
    $('cat-dialog-desc').textContent = c.description || (c.featured ? 'The boss of the neighborhood.' : '');
    var facts = $('cat-dialog-facts');
    facts.replaceChildren();
    function fact(k, v) { facts.appendChild(h('dt', { text: k })); facts.appendChild(h('dd', { text: v })); }
    fact('You', c.found ? 'Found ✓' : 'Not yet. Keep an eye out!');
    if (c.first_finder) fact('First spotted by', c.first_finder);
    fact('Found by', plural(c.finders, 'player'));
    fact('Photos', plural(c.photos || 0, 'photo'));
    $('cat-dialog').showModal();
    loadGallery(c);
  }

  // ---------------------------------------------------------------- cat map (Leaflet, loaded on demand)

  var map = null, mapLayer = null, mapLoadedAt = 0;

  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'vendor/leaflet-1.9.4/leaflet.css';
      document.head.appendChild(css);
      var s = document.createElement('script');
      s.src = 'vendor/leaflet-1.9.4/leaflet.js';
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('map library')); };
      document.head.appendChild(s);
    });
  }

  $('map-open').addEventListener('click', async function (e) {
    var button = e.currentTarget;
    button.disabled = true;
    button.textContent = 'Loading the map…';
    try {
      await loadLeaflet();
      $('cat-map').hidden = false;
      button.hidden = true;
      map = window.L.map('cat-map', { scrollWheelZoom: false });
      window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
      }).addTo(map);
      mapLayer = window.L.layerGroup().addTo(map);
      await refreshMap(true);
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Show the cat map';
      $('map-note').hidden = false;
      $('map-note').textContent = 'Could not load the map. Try again in a moment.';
    }
  });

  async function refreshMap(fit) {
    if (!map || !state) return;
    mapLoadedAt = Date.now();
    var res = await sb.rpc('get_map');
    if (res.error || !res.data) return;
    var d = res.data;
    var byId = {};
    state.cats.forEach(function (c) { byId[c.id] = c; });
    await signPaths('cats', d.points.map(function (p) { return p.crop; })
      .concat(state.cats.map(function (c) { return c.thumb; })).filter(Boolean));
    mapLayer.clearLayers();
    window.L.marker(d.center, {
      icon: window.L.divIcon({ className: 'cb-home', html: h('span', { text: 'Número Uno' }), iconSize: null, iconAnchor: [0, 0] }),
      keyboard: false, interactive: false, zIndexOffset: -1000
    }).addTo(mapLayer);
    var seen = {};
    var bounds = [];
    d.points.forEach(function (p) {
      var c = byId[p.cat];
      if (!c) return;
      // photos from the same spot fan out a few metres so every pin stays tappable
      var key = p.lat + ',' + p.lng;
      var n = seen[key] = (seen[key] || 0) + 1;
      var angle = n * 2.4, r = n > 1 ? 0.00006 * Math.sqrt(n) : 0;
      var ll = [p.lat + r * Math.sin(angle), p.lng + r * Math.cos(angle)];
      var icon = window.L.divIcon({
        className: 'cb-pin' + (c.found ? ' is-found' : '') + (c.featured ? ' is-boss' : ''),
        html: h('img', { src: signedUrl('cats', c.thumb) || CAT_ICON, alt: '' }),
        iconSize: [38, 38], iconAnchor: [19, 19], popupAnchor: [0, -18]
      });
      var photo = signedUrl('cats', p.crop);
      var popup = h('div', { className: 'cb-popup' },
        photo ? h('img', { src: photo, alt: c.name }) : null,
        h('strong', { text: c.name }),
        h('small', { text: 'Spotted by ' + p.player + ' · ' + ago(p.at) }),
        h('button', { type: 'button', text: 'See all photos', onclick: function () { map.closePopup(); openCat(c); } }));
      window.L.marker(ll, { icon: icon, title: c.name, alt: c.name }).bindPopup(popup).addTo(mapLayer);
      bounds.push(ll);
    });
    $('map-note').hidden = false;
    $('map-note').textContent = d.points.length
      ? plural(d.points.length, 'pin') + '. Tap one to see the photo.'
      : 'No pins yet. Photos taken with location on will appear here.';
    if (fit) {
      if (bounds.length) map.fitBounds(bounds, { padding: [36, 36], maxZoom: 17 });
      else map.setView(d.center, 15);
    }
  }

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  // Every confirmed photo of the cat (cropped to the cat; organizers can hide any).
  async function loadGallery(c) {
    var box = $('cat-dialog-gallery');
    var token = ++galleryToken;
    box.replaceChildren(h('p', { className: 'cb-small', text: 'Loading photos…' }));
    var res;
    try { res = await sb.rpc('get_cat_photos', { p_cat: c.id }); } catch (e) { res = { error: e }; }
    if (token !== galleryToken) return;
    if (res.error) { box.replaceChildren(h('p', { className: 'cb-small', text: 'Could not load the photos. Try again in a moment.' })); return; }
    var photos = res.data || [];
    await signPaths('cats', photos.map(function (p) { return p.crop; }));
    if (token !== galleryToken) return;
    box.replaceChildren();
    photos.forEach(function (p) {
      var url = signedUrl('cats', p.crop);
      if (!url) return;
      var fig = h('figure', null,
        h('img', { src: url, alt: c.name + ', photo by ' + p.player, loading: 'lazy' }),
        h('figcaption', { text: p.player }));
      fig.addEventListener('click', function () { fig.classList.toggle('is-big'); });
      box.appendChild(fig);
    });
    if (!box.children.length) {
      box.appendChild(h('p', { className: 'cb-small', text: c.found ? 'No photos to show yet.' : 'No photos yet. Will you be the first?' }));
    }
  }

  function renderNotices() {
    var nameable = state.cats.filter(function (c) { return c.can_name; });
    var key = state.player_id + ':' + nameable.map(function (c) { return c.id; }).join(',');
    if (key === noticeKey) return;   // keep any half-typed name intact
    noticeKey = key;
    var box = $('notices');
    box.replaceChildren();
    nameable.forEach(function (c) {
      var input = h('input', { id: 'name-' + c.id, maxlength: '24', autocomplete: 'off', required: true });
      var status = h('p', { className: 'cb-status', role: 'status' });
      var button = h('button', { type: 'submit', className: 'cb-btn cb-btn-pink', text: 'Name this cat' });
      var form = h('form', { className: 'cb-form', novalidate: true },
        h('label', { for: 'name-' + c.id, text: 'Cat name' }), input, button, status);
      form.addEventListener('submit', async function (e) {
        e.preventDefault();
        var name = input.value.trim();
        if (!name) { setStatus(status, 'Type a name first.', true); return; }
        button.disabled = true;
        setStatus(status, 'Saving…');
        var res = await sb.rpc('name_cat', { p_player: state.player_id, p_cat: c.id, p_name: name });
        button.disabled = false;
        if (res.error) { setStatus(status, friendly(res.error), true); return; }
        noticeKey = '';
        refresh();
      });
      box.appendChild(h('article', { className: 'cb-notice' },
        h('div', { className: 'cb-notice-row' },
          h('div', null, (function () { var i = catImg(c.thumb, ''); i.className = 'cb-notice-img'; return i; })()),
          h('div', null,
            h('h3', { text: 'You discovered a new cat!' }),
            h('p', { text: c.name + ' has no name yet. You found it first, so you get to name it.' }),
            form))));
    });
  }

  var STATUS_TEXT = {
    pending: 'In line for the cat scanner',
    processing: 'Scanning…',
    needs_review: 'A human is double-checking',
    rejected: 'No cat found',
    failed: 'Could not read this photo'
  };

  function renderPhotos() {
    var list = $('photo-list');
    list.replaceChildren();
    var subs = state.submissions;
    $('photos-empty').hidden = subs.length > 0;
    var previews = {};
    tray.forEach(function (t) { if (t.preview) previews[t.id] = t.preview; });
    subs.forEach(function (s) {
      var url = signedUrl('cats', s.crop) || previews[s.token];
      var title = s.status === 'confirmed' ? 'It’s ' + (s.cat || 'a cat') + '!' : s.note || STATUS_TEXT[s.status] || s.status;
      var pill = { confirmed: 'Found', pending: 'Waiting', processing: 'Scanning', needs_review: 'Checking', rejected: 'No cat', failed: 'Problem' }[s.status];
      list.appendChild(h('li', null,
        h('span', { className: 'cb-photo-thumb' },
          h('img', { src: url || CAT_ICON, alt: '', loading: 'lazy', className: url ? null : 'is-placeholder' })),
        h('span', { className: 'cb-photo-text' },
          h('strong', { text: title }),
          s.status === 'confirmed' && s.note ? h('span', { className: 'cb-photo-note', text: s.note }) : null,
          h('small', null,
            h('span', { className: 'cb-pill st-' + s.status, text: pill || s.status }),
            ago(s.received_at)))));
    });
  }

  function renderBoard() {
    var cats = boardMode === 'cats';
    $('board-mode-players').setAttribute('aria-pressed', cats ? 'false' : 'true');
    $('board-mode-cats').setAttribute('aria-pressed', cats ? 'true' : 'false');
    $('board-hint').textContent = cats
      ? 'The most-photographed cats. Tap one to see everyone’s photos.'
      : 'One point for each different cat. Tap a player to see their cats.';
    $('board').hidden = cats;
    $('catboard').hidden = !cats;
    if (cats) renderCatBoard(); else renderPlayerBoard();
  }

  function renderCatBoard() {
    var list = $('catboard');
    list.replaceChildren();
    var cats = state.cats.slice().sort(function (a, b) {
      return (b.photos - a.photos) || (b.finders - a.finders) || (a.number - b.number);
    });
    $('board-empty').hidden = cats.length > 0;
    var rank = 0, prev = null;
    cats.forEach(function (c, i) {
      if (c.photos !== prev) { rank = i + 1; prev = c.photos; }
      list.appendChild(h('li', { className: (c.found ? 'is-found' : '') + (rank <= 3 && c.photos > 0 ? ' is-top rank-' + rank : '') }, h('button', {
        type: 'button',
        'aria-label': c.name + ': ' + plural(c.photos, 'photo') + ', found by ' + plural(c.finders, 'player'),
        onclick: function () { openCat(c); }
      },
        h('span', { className: 'cb-rank', text: String(rank) }),
        h('span', { className: 'cb-catboard-img' }, catImg(c.thumb, '')),
        h('span', { className: 'cb-board-name' }, c.name, c.found ? h('small', { text: 'found' }) : null),
        h('span', { className: 'cb-board-count' }, plural(c.photos, 'photo'), h('small', { text: plural(c.finders, 'player') })))));
    });
  }
  $('board-mode-players').addEventListener('click', function () { boardMode = 'players'; if (state) renderBoard(); });
  $('board-mode-cats').addEventListener('click', function () { boardMode = 'cats'; if (state) renderBoard(); });

  function renderPlayerBoard() {
    var board = $('board');
    board.replaceChildren();
    var mine = {};
    state.players.forEach(function (p) { mine[p.id] = true; });
    var names = {};
    state.cats.forEach(function (c) { names[c.id] = c.name; });
    var rows = state.leaderboard.filter(function (r) { return r.count > 0 || r.id === state.player_id; });
    $('board-empty').hidden = rows.some(function (r) { return r.count > 0; });
    rows.forEach(function (r) {
      var expanded = expandedRows.has(r.id);
      var catsList = h('ul', { className: 'cb-board-cats', hidden: !expanded || !r.cats.length });
      r.cats.forEach(function (id) { if (names[id]) catsList.appendChild(h('li', { text: names[id] })); });
      var button = h('button', {
        type: 'button',
        'aria-expanded': expanded ? 'true' : 'false',
        onclick: function () {
          expanded = !expanded;
          if (expanded) expandedRows.add(r.id); else expandedRows.delete(r.id);
          button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          catsList.hidden = !expanded || !r.cats.length;
        }
      },
        h('span', { className: 'cb-rank', text: String(r.rank) }),
        h('span', { className: 'cb-board-name' }, r.name, mine[r.id] ? h('small', { text: r.id === state.player_id ? 'you' : 'this phone' }) : null),
        h('span', { className: 'cb-board-count', text: r.count === 1 ? '1 cat' : r.count + ' cats' }));
      board.appendChild(h('li', { className: (r.id === state.player_id ? 'is-me' : '') + (r.rank <= 3 && r.count > 0 ? ' is-top rank-' + r.rank : '') }, button, catsList));
    });
  }

  // ---------------------------------------------------------------- uploads

  $('file-input').addEventListener('change', function (e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    e.target.value = '';
    if (!files.length || !state || !state.player_id) return;
    FUN.replay(document.querySelector('.cb-hero'), 'is-flash');   // camera-shutter flash
    if (files.length > MAX_BATCH) {
      connection('You picked ' + files.length + ' photos; we are sending the first ' + MAX_BATCH + '. Send the rest next.');
      files = files.slice(0, MAX_BATCH);
    }
    // The phone's position is asked for once per batch, only if the guest ticked the box,
    // and only used for photos that carry no location of their own.
    var here = $('use-location').checked ? deviceLocation() : null;
    files.forEach(function (file) {
      tray.push({ id: newToken(), file: file, player: state.player_id, status: 'queued', progress: 0, here: here });
    });
    renderTray();
    pump();
  });

  var active = 0;
  function pump() {
    while (active < 2) {
      var next = tray.filter(function (t) { return t.status === 'queued'; })[0];
      if (!next) break;
      active++;
      processItem(next).finally(function () { active--; pump(); });
    }
  }

  async function photoLocation(file) {
    try {
      if (!window.exifr) return null;
      var g = await window.exifr.gps(file);
      if (g && isFinite(g.latitude) && isFinite(g.longitude) && (g.latitude || g.longitude)) {
        return { lat: g.latitude, lng: g.longitude, source: 'photo' };
      }
    } catch (e) { /* no readable location */ }
    return null;
  }

  function deviceLocation() {
    return new Promise(function (resolve) {
      if (!navigator.geolocation) { resolve(null); return; }
      navigator.geolocation.getCurrentPosition(function (p) {
        resolve(p.coords.accuracy <= 150 ? { lat: p.coords.latitude, lng: p.coords.longitude, source: 'device' } : null);
      }, function () { resolve(null); }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
    });
  }

  $('use-location').checked = storageGet(LOC_KEY) === '1';
  $('use-location').addEventListener('change', function (e) { storageSet(LOC_KEY, e.target.checked ? '1' : null); });

  async function processItem(item) {
    try {
      if (!item.blob) {
        item.status = 'preparing'; renderTray();
        item.loc = (await photoLocation(item.file)) || (item.here ? await item.here : null);
        Object.assign(item, await prepare(item.file));   // re-encoding drops all photo metadata
      }
      var uid = await currentUserId();
      if (!uid) throw new Error('not_signed_in');
      item.path = uid + '/' + item.id + '.' + item.ext;
      item.status = 'uploading'; item.progress = 0; renderTray();
      await upload(item, function (p) { item.progress = p; renderTray(); });
      item.status = 'submitting'; renderTray();
      var res = await sb.rpc('submit_photo', {
        p_player: item.player, p_token: item.id, p_path: item.path,
        p_lat: item.loc ? item.loc.lat : null, p_lng: item.loc ? item.loc.lng : null,
        p_loc_source: item.loc ? item.loc.source : null
      });
      if (res.error) throw res.error;
      item.status = 'done'; item.error = null; renderTray();
      refresh();
    } catch (e) {
      item.status = 'failed';
      item.error = friendly(e);
      renderTray();
    }
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('decode')); };
      img.src = URL.createObjectURL(file);
    });
  }

  // Resize to <= 1600 px JPEG in the browser (also strips location metadata). If the browser
  // cannot decode the file (e.g. HEIC on some Android phones), send the original and let the
  // worker convert it.
  async function prepare(file) {
    try {
      var img = await loadImage(file);
      var w = img.naturalWidth, hgt = img.naturalHeight;
      var scale = Math.min(1, MAX_EDGE / Math.max(w, hgt));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(hgt * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(img.src);
      var blob = await new Promise(function (r) { canvas.toBlob(r, 'image/jpeg', JPEG_QUALITY); });
      if (!blob || blob.size < 1000) throw new Error('encode');
      return { blob: blob, ext: 'jpg', type: 'image/jpeg', preview: URL.createObjectURL(blob) };
    } catch (e) {
      var m = (file.name || '').toLowerCase().match(/\.(heic|heif|jpe?g|png|webp)$/);
      var byType = { 'image/heic': 'heic', 'image/heif': 'heif', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.type];
      var ext = m ? m[1].replace('jpeg', 'jpg') : byType;
      if (!ext) throw new Error('This file is not a photo we can read. Try a JPEG or a screenshot of it.');
      if (file.size > MAX_BYTES) throw new Error('That photo is too large (10 MB max).');
      var type = { heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext];
      return { blob: file, ext: ext, type: type, preview: null };
    }
  }

  // XHR (not fetch) so we can show upload progress on slow connections.
  async function upload(item, onProgress) {
    var session = (await sb.auth.getSession()).data.session;
    if (!session) throw new Error('not_signed_in');
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', CFG.url + '/storage/v1/object/uploads/' + item.path);
      xhr.setRequestHeader('Authorization', 'Bearer ' + session.access_token);
      xhr.setRequestHeader('apikey', CFG.key);
      xhr.setRequestHeader('Content-Type', item.type);
      xhr.setRequestHeader('x-upsert', 'false');
      xhr.setRequestHeader('cache-control', 'max-age=3600');
      xhr.timeout = 180000;
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = function () {
        var body = xhr.responseText || '';
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        // A retry of an upload that already landed: fine, submit_photo is idempotent.
        if (xhr.status === 409 || /Duplicate|already exists/i.test(body)) return resolve();
        var msg = body;
        try { var j = JSON.parse(body); msg = j.message || j.error || body; } catch (e) { /* not JSON */ }
        reject(new Error(xhr.status + ' ' + msg));
      };
      xhr.onerror = function () { reject(new Error('network')); };
      xhr.ontimeout = function () { reject(new Error('network')); };
      xhr.send(item.blob);
    });
  }

  var TRAY_TEXT = {
    queued: 'Waiting…',
    preparing: 'Preparing…',
    uploading: 'Sending…',
    submitting: 'Almost there…',
    done: 'Sent! In line for the cat scanner',
    failed: 'Not sent'
  };

  function renderTray() {
    var list = $('tray-list');
    var visible = tray.filter(function (t) { return t.status !== 'done' || Date.now() - (t.doneAt || (t.doneAt = Date.now())) < 8000; });
    $('tray').hidden = visible.length === 0;
    list.replaceChildren();
    visible.forEach(function (t) {
      var text = h('span', { className: 'cb-tray-text' },
        h('strong', { text: TRAY_TEXT[t.status] }),
        t.error ? h('small', { text: t.error }) : null,
        t.status === 'uploading'
          ? h('span', { className: 'cb-tray-bar' }, (function () { var s = h('span'); s.style.width = Math.round(100 * t.progress) + '%'; return s; })())
          : null);
      var action = t.status === 'failed'
        ? h('button', { type: 'button', className: 'cb-mini-btn', text: 'Retry', onclick: function () { t.status = 'queued'; t.error = null; renderTray(); pump(); } })
        : t.status === 'done' ? h('span', { 'aria-hidden': 'true', text: '✓' }) : null;
      list.appendChild(h('li', { className: t.status === 'failed' ? 'is-failed' : t.status === 'done' ? 'is-done' : null },
        h('img', { className: 'cb-tray-thumb', src: t.preview || CAT_ICON, alt: '' }), text, action));
    });
    if (!trayTimer && visible.some(function (t) { return t.status === 'done'; })) {
      trayTimer = setTimeout(function () { trayTimer = null; renderTray(); }, 8500);
    }
  }

  window.addEventListener('beforeunload', function (e) {
    if (tray.some(function (t) { return ['queued', 'preparing', 'uploading', 'submitting'].indexOf(t.status) !== -1; })) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // ---------------------------------------------------------------- start

  (async function init() {
    var code = codeFromHash();
    if (code) {
      history.replaceState(null, '', location.pathname + location.search);
      $('join-code').value = code;
      await join(code);
      return;
    }
    if (!(await currentUserId())) { await showEntry(); return; }
    await refresh();
  })();
})();
