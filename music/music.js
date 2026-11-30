/* Song suggestions (/songs, data-list="suggestions") and live requests (/requests,
 * data-list="live") for Sarah & Sam's wedding.
 *
 * Same Supabase session and players as Cat Bingo (storage key 'catbingo-auth', player key
 * 'catbingo.player'), so guests who joined the cat game are already in. Talks to Supabase only
 * through the music_* RPC functions; song search uses Apple's public iTunes Search API straight
 * from the browser. Every user-supplied string is rendered with textContent, never innerHTML.
 */
(function () {
  'use strict';

  var CFG = window.CAT_BINGO_CONFIG;
  var sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
  });

  var LIST = document.body.getAttribute('data-list') === 'live' ? 'live' : 'suggestions';
  var SCREEN = LIST === 'live' && /[?&]screen=1\b/.test(location.search);
  var PLAYER_KEY = 'catbingo.player';
  var POLL_MS = SCREEN ? 5000 : LIST === 'live' ? 8000 : 20000;

  var state = null;
  var playerId = storageGet(PLAYER_KEY);
  var pollTimer = null;
  var inFlight = null;
  var again = false;
  var searchTimer = null;
  var searchSeq = 0;
  var pendingLink = null;     // { provider, url } pasted link to attach to the chosen song
  var chosen = null;          // song picked from the results, waiting for "Add"
  var audio = null;           // the one preview playing, if any
  var audioBtn = null;

  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- helpers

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

  function setStatus(el, msg, isError) {
    el.textContent = msg || '';
    el.classList.toggle('is-error', !!isError);
  }

  function ago(iso) {
    var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  var MESSAGES = {
    list_closed: LIST === 'live' ? 'Requests are closed right now.' : 'Suggestions are closed. See you on the dance floor!',
    slow_down: 'Easy there! You can request more songs in a little while.',
    too_many_suggestions: 'That is a lot of great songs! You have reached the limit.',
    dj_passed: 'The DJ passed on that one tonight.',
    not_available: 'That song is not available on the list.',
    bad_title: 'That song title has characters we cannot use.',
    bad_note: 'Dedications need up to 140 characters (no < > { }).',
    bad_url: 'We cannot use that link.',
    not_your_player: 'That player belongs to another phone.',
    bad_nickname: 'Names need 1–24 characters (no < > { }).',
    too_many_players: 'That is the most players for one phone.',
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

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  var PROVIDER_NAMES = { apple: 'Apple Music', spotify: 'Spotify', youtube: 'YouTube', tidal: 'Tidal', soundcloud: 'SoundCloud' };
  function providerOf(url) {
    var m = /^https:\/\/([a-z0-9.-]+)(?:[\/?#]|$)/i.exec(url || '');
    if (!m) return null;
    var host = m[1].toLowerCase();
    if (host === 'music.apple.com' || host === 'itunes.apple.com') return 'apple';
    if (host === 'open.spotify.com') return 'spotify';
    if (/^(www\.|m\.|music\.)?youtube\.com$/.test(host) || host === 'youtu.be') return 'youtube';
    if (/^(www\.|listen\.)?tidal\.com$/.test(host)) return 'tidal';
    if (/^(www\.|m\.|on\.)?soundcloud\.com$/.test(host)) return 'soundcloud';
    return null;
  }

  // ---------------------------------------------------------------- views

  function show(view) {
    ['loading', 'join', 'player', 'app'].forEach(function (v) { $('view-' + v).hidden = v !== view; });
    $('player-chip').hidden = view !== 'app' || SCREEN;
  }
  function connection(msg) { $('conn').hidden = !msg; $('conn').textContent = msg || ''; }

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
      res = await sb.rpc('music_state', { p_player: playerId || null, p_list: LIST });
    } catch (e) {
      connection('No connection. We will keep trying.');
      return;
    }
    if (res.error) {
      if (isNotAdmitted(res.error)) { stopPolling(); state = null; await showEntry(); return; }
      connection('Could not reach the playlist (' + friendly(res.error) + '). Retrying…');
      return;
    }
    connection('');
    state = res.data;
    if (!SCREEN && !state.player_id) {
      if (state.players.length === 1 && playerId !== state.players[0].id) { setPlayer(state.players[0].id); return; }
      if (state.players.length === 0) { stopPolling(); show('player'); return; }
      show('app');
      render();
      openPlayerDialog();
      startPolling();
      return;
    }
    show('app');
    render();
    startPolling();
  }

  function setPlayer(id) {
    playerId = id;
    storageSet(PLAYER_KEY, id);
    refresh();
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      var a = document.activeElement;
      if (!SCREEN && a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && chosen) return;
      refresh();
    }, POLL_MS);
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
  var SCREEN_MODE = SCREEN;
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
    if (!code) { setStatus($('join-status'), 'Type the code first.', true); return; }
    join(code);
  });

  // ---------------------------------------------------------------- players

  async function createPlayer(name, statusEl, button) {
    name = name.trim();
    if (!name) { setStatus(statusEl, 'Type a name first.', true); return false; }
    button.disabled = true;
    setStatus(statusEl, 'Saving…');
    try {
      var res = await sb.rpc('create_player', { p_nickname: name });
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
        text: p.name,
        onclick: function () { $('player-dialog').close(); setPlayer(p.id); }
      })));
    });
    setStatus($('add-player-status'), '');
    if (!$('player-dialog').open) $('player-dialog').showModal();
  }
  $('player-chip').addEventListener('click', openPlayerDialog);

  // ---------------------------------------------------------------- rendering

  function art(url, cls) {
    return url
      ? h('img', { className: 'mu-art' + (cls ? ' ' + cls : ''), src: url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' })
      : h('span', { className: 'mu-art mu-art-empty' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', text: '♪' });
  }

  function byline(i, verb) {
    var names = i.requesters || [];
    if (!names.length) return null;
    var rest = i.votes - 1;
    return verb + ' by ' + names[0] + (rest > 0 ? ' + ' + rest + (rest === 1 ? ' other' : ' others') : '');
  }

  function notesList(i) {
    if (!i.notes || !i.notes.length) return null;
    var ul = h('ul', { className: 'mu-notes' });
    i.notes.slice(0, 4).forEach(function (n) { ul.appendChild(h('li', null, h('b', { text: n.name + ': ' }), n.note)); });
    return ul;
  }

  function textBlock(i, verb) {
    return h('div', { className: 'mu-text' },
      h('span', { className: 'mu-title' }, i.title, i.explicit ? h('span', { className: 'mu-e', title: 'Explicit', 'aria-label': 'explicit', text: 'E' }) : null),
      h('span', { className: 'mu-artist', text: i.artist || (i.kind === 'link' ? 'Link' : '') }),
      h('span', { className: 'mu-by', text: byline(i, verb) }),
      notesList(i),
      i.status === 'declined' ? h('span', { className: 'mu-pill', text: 'DJ passed tonight' }) : null);
  }

  function likeButton(i, open) {
    return h('button', {
      type: 'button',
      className: 'mu-like',
      'aria-pressed': i.mine ? 'true' : 'false',
      'aria-label': (i.mine ? 'Take back your vote for ' : 'Vote for ') + i.title + ', ' + plural(i.votes, 'vote'),
      disabled: !open || !state.player_id,
      onclick: function (e) { toggleVote(i, e.currentTarget); }
    }, '♥', h('span', { text: String(i.votes) }));
  }

  function previewButton(i) {
    if (!i.preview) return null;
    var b = h('button', { type: 'button', className: 'mu-play', 'aria-pressed': 'false', 'aria-label': 'Play a preview of ' + i.title, text: '▶' });
    b.addEventListener('click', function () { togglePreview(i.preview, b); });
    return b;
  }

  function togglePreview(url, btn) {
    if (audio && audioBtn === btn) { stopPreview(); return; }
    stopPreview();
    audio = new Audio(url);
    audioBtn = btn;
    btn.setAttribute('aria-pressed', 'true');
    btn.textContent = '❚❚';
    audio.addEventListener('ended', stopPreview);
    audio.play().catch(stopPreview);
  }
  function stopPreview() {
    if (audio) { audio.pause(); audio = null; }
    if (audioBtn) { audioBtn.setAttribute('aria-pressed', 'false'); audioBtn.textContent = '▶'; audioBtn = null; }
  }

  function byVotes(a, b) { return (b.votes - a.votes) || (new Date(a.created_at) - new Date(b.created_at)); }

  function render() {
    var me = state.players.filter(function (p) { return p.id === state.player_id; })[0];
    $('player-chip-name').textContent = me ? me.name : '';
    var open = LIST === 'live' ? state.live_open : state.suggestions_open;
    $('add-card').hidden = !open || SCREEN;
    $('closed-note').hidden = open || SCREEN;
    $('dj-link').hidden = !(state.role === 'dj' || state.role === 'organizer');
    if (LIST === 'live') renderLive(open); else renderSuggestions(open);
  }

  function renderSuggestions(open) {
    var list = $('song-list');
    if (audio) return;   // keep the list (and the preview that is playing) steady
    list.replaceChildren();
    var items = state.items.slice().sort(byVotes);
    $('song-count').textContent = items.length ? plural(items.length, 'song') + ' so far.' : '';
    $('songs-empty').hidden = items.length > 0;
    items.forEach(function (i) {
      list.appendChild(h('li', { className: 'mu-item' + (i.mine ? ' is-mine' : '') },
        art(i.art), textBlock(i, 'Suggested'),
        h('div', { className: 'mu-actions' }, likeButton(i, open), previewButton(i))));
    });
  }

  function renderLive(open) {
    var items = state.items;
    var now = items.filter(function (i) { return i.status === 'playing'; })[0];
    var queue = items.filter(function (i) { return i.status === 'requested'; }).sort(byVotes);
    var passed = items.filter(function (i) { return i.status === 'declined'; });
    var played = items.filter(function (i) { return i.status === 'played'; })
      .sort(function (a, b) { return new Date(b.status_at) - new Date(a.status_at); });

    var nowBox = $('now-playing');
    nowBox.replaceChildren();
    $('now-section').hidden = !now;
    if (now) {
      nowBox.appendChild(h('div', { className: 'mu-now' }, art(now.art),
        h('div', { className: 'mu-text' },
          h('span', { className: 'mu-kicker', text: 'Now playing' }),
          h('span', { className: 'mu-title' }, now.title, now.explicit ? h('span', { className: 'mu-e', text: 'E' }) : null),
          h('span', { className: 'mu-artist', text: now.artist || '' }),
          h('span', { className: 'mu-by', text: byline(now, 'Requested') }),
          notesList(now))));
    }

    var q = $('queue');
    q.replaceChildren();
    $('queue-empty').hidden = queue.length + passed.length > 0;
    queue.slice(0, SCREEN ? 8 : 100).forEach(function (i) {
      q.appendChild(h('li', { className: 'mu-item' + (i.mine ? ' is-mine' : '') },
        art(i.art), textBlock(i, 'Requested'),
        h('div', { className: 'mu-actions' }, likeButton(i, open),
          h('span', { className: 'mu-votes-screen', text: '♥ ' + i.votes }))));
    });
    passed.forEach(function (i) {
      q.appendChild(h('li', { className: 'mu-item is-declined mu-hide-screen' }, art(i.art), textBlock(i, 'Requested'), h('span')));
    });

    var p = $('played');
    p.replaceChildren();
    $('played-section').hidden = played.length === 0 || SCREEN;
    played.slice(0, 15).forEach(function (i) {
      p.appendChild(h('li', { className: 'mu-item' }, art(i.art),
        h('div', { className: 'mu-text' },
          h('span', { className: 'mu-title', text: i.title }),
          h('span', { className: 'mu-artist', text: (i.artist ? i.artist + ' · ' : '') + ago(i.status_at || i.created_at) }))));
    });
  }

  async function toggleVote(i, button) {
    if (!state.player_id) { openPlayerDialog(); return; }
    button.disabled = true;
    var res = i.mine
      ? await sb.rpc('music_unvote', { p_player: state.player_id, p_item: i.id })
      : await sb.rpc('music_vote', { p_player: state.player_id, p_item: i.id });
    button.disabled = false;
    if (res.error) { flash(friendly(res.error), true); return; }
    stopPreview();
    await refresh();
  }

  function flash(msg, isError) {
    var el = $('list-status');
    setStatus(el, msg, isError);
    clearTimeout(flash.t);
    flash.t = setTimeout(function () { setStatus(el, ''); }, 6000);
  }

  // ---------------------------------------------------------------- search & add

  async function itunesSearch(term) {
    var url = 'https://itunes.apple.com/search?' + new URLSearchParams({ term: term, entity: 'song', limit: '8', country: 'US' });
    var r = await fetch(url);
    if (!r.ok) throw new Error('search ' + r.status);
    var j = await r.json();
    return (j.results || []).filter(function (x) { return x.trackId && x.trackName; }).map(fromItunes);
  }
  async function itunesLookup(id) {
    var r = await fetch('https://itunes.apple.com/lookup?' + new URLSearchParams({ id: id, entity: 'song', country: 'US' }));
    if (!r.ok) throw new Error('lookup ' + r.status);
    var j = await r.json();
    return (j.results || []).filter(function (x) { return x.wrapperType === 'track' && x.trackId; }).map(fromItunes);
  }
  function fromItunes(x) {
    return {
      title: x.trackName,
      artist: x.artistName || null,
      album: x.collectionName || null,
      art_url: x.artworkUrl100 ? x.artworkUrl100.replace(/\/\d+x\d+bb\./, '/300x300bb.') : null,
      preview_url: x.previewUrl || null,
      explicit: x.trackExplicitness === 'explicit',
      itunes_id: x.trackId,
      kind: 'track',
      links: x.trackViewUrl ? { apple: x.trackViewUrl } : {}
    };
  }
  function appleTrackId(url) {
    var m = /[?&]i=(\d{3,15})/.exec(url) || /\/song\/[^\/?#]+\/(\d{3,15})/.exec(url);
    return m ? m[1] : null;
  }

  function searchStatus(msg, isError) { setStatus($('search-status'), msg, isError); }

  $('song-query').addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 400);
  });
  $('search-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearTimeout(searchTimer);
    runSearch();
  });

  async function runSearch() {
    var q = $('song-query').value.trim();
    var seq = ++searchSeq;
    hideChosen();
    if (!q) { showResults([], null); searchStatus(''); setPendingLink(null); return; }
    var link = /https?:\/\/\S+/i.exec(q);
    if (link) { await linkSearch(link[0], seq); return; }
    if (q.length < 2) { showResults([], null); searchStatus(''); return; }
    searchStatus('Searching…');
    try {
      var found = await itunesSearch(q);
      if (seq !== searchSeq) return;
      showResults(found, null);
      searchStatus(found.length ? 'Tap your song.' : 'No songs found. Try other words, or paste a link.');
    } catch (e) {
      if (seq !== searchSeq) return;
      searchStatus('Search is not answering right now. Try again in a moment.', true);
    }
  }

  async function linkSearch(url, seq) {
    var provider = providerOf(url);
    if (!provider) {
      setPendingLink(null);
      showResults([], null);
      searchStatus('We can read links from Spotify, Apple Music, YouTube, Tidal and SoundCloud. Or just type the song name.', true);
      return;
    }
    setPendingLink({ provider: provider, url: url });
    searchStatus('Reading your link…');
    try {
      if (provider === 'apple') {
        var id = appleTrackId(url);
        var hit = id ? await itunesLookup(id) : [];
        if (seq !== searchSeq) return;
        if (hit.length) { showResults(hit, null); searchStatus('Is this it? Tap to add it.'); return; }
        searchStatus('That looks like an album or playlist. Type the song name and we will attach your link.', true);
        showResults([], null);
        return;
      }
      if ((provider === 'youtube' && /[?&]list=/.test(url) && !/[?&]v=/.test(url)) ||
          (provider === 'soundcloud' && /\/sets\//.test(url))) {
        setPendingLink(null);
        showResults([], null);
        searchStatus('We can open Spotify playlists and albums. For ' + PROVIDER_NAMES[provider]
          + ', paste one song at a time or type its name.', true);
        return;
      }
      var res = await sb.rpc('music_link_info', { p_url: url });
      if (seq !== searchSeq) return;
      var info = (res && res.data) || {};
      if (provider === 'tidal' || (info.ok && !info.title)) {
        showResults([], null);
        searchStatus('We cannot read ' + PROVIDER_NAMES[provider] + ' links. Type the song name and we will attach your link.');
        return;
      }
      if (!info.ok) {
        showResults([], null);
        searchStatus(info.error === 'slow_down' ? MESSAGES.slow_down : 'We could not read that link. Try typing the song name.', true);
        return;
      }
      if (info.tracks && info.tracks.length) {
        setPendingLink(null);
        showResults([], null);
        searchStatus('');
        showPicker(info);
        return;
      }
      var asIs = { title: info.title, artist: info.artist || null, art_url: info.thumbnail || null,
                   kind: info.kind || 'link', links: {} };
      asIs.links[provider] = url;
      var found = [];
      if (info.hint && (info.kind === 'track' || info.kind === 'video')) {
        try { found = (await itunesSearch(info.hint)).slice(0, 4); } catch (e) { found = []; }
      }
      if (seq !== searchSeq) return;
      showResults(found, asIs);
      searchStatus(found.length ? 'Is it one of these? Tap to add it.' : 'Tap to add it.');
    } catch (e) {
      if (seq !== searchSeq) return;
      searchStatus('We could not read that link. Try typing the song name.', true);
    }
  }

  function setPendingLink(link) {
    pendingLink = link;
    var box = $('pending-link');
    box.replaceChildren();
    box.hidden = !link || /https?:\/\//i.test($('song-query').value);
    if (!link) return;
    box.appendChild(h('span', { className: 'mu-linkchip' },
      'Your ' + PROVIDER_NAMES[link.provider] + ' link will be attached',
      h('button', { type: 'button', 'aria-label': 'Do not attach the link', text: '×', onclick: function () { setPendingLink(null); } })));
  }

  function showResults(found, asIs) {
    var ul = $('results');
    ul.replaceChildren();
    if (pendingLink && !/https?:\/\//i.test($('song-query').value)) setPendingLink(pendingLink);
    found.forEach(function (c) { ul.appendChild(resultRow(c, null)); });
    if (asIs) ul.appendChild(resultRow(asIs, 'Add my ' + PROVIDER_NAMES[Object.keys(asIs.links)[0]] + ' link as is'));
  }

  function resultRow(c, label) {
    return h('li', null, h('button', {
      type: 'button',
      className: label ? 'mu-asis' : null,
      onclick: function () { choose(c); }
    },
      art(c.art_url),
      h('span', { className: 'mu-text' },
        h('span', { className: 'mu-title' }, c.title, c.explicit ? h('span', { className: 'mu-e', text: 'E' }) : null),
        h('span', { className: 'mu-artist', text: [c.artist, label].filter(Boolean).join(' · ') }))));
  }

  function choose(c) {
    chosen = JSON.parse(JSON.stringify(c));
    if (pendingLink && !chosen.links[pendingLink.provider]) chosen.links[pendingLink.provider] = pendingLink.url;
    var note = h('input', { id: 'song-note', maxlength: '140', autocomplete: 'off',
                            placeholder: LIST === 'live' ? 'For the newlyweds!' : 'Our song from college!' });
    var status = h('p', { className: 'cb-status', role: 'status' });
    var add = h('button', { type: 'submit', className: 'cb-btn', text: LIST === 'live' ? 'Request it' : 'Add to the playlist' });
    var cancel = h('button', { type: 'button', className: 'cb-btn cb-btn-light', text: 'Cancel', onclick: hideChosen });
    var form = h('form', { className: 'cb-form', novalidate: true },
      h('label', { for: 'song-note', text: 'Dedication (optional)' }), note,
      h('div', { className: 'mu-chosen-actions' }, add, cancel), status);
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (!state || !state.player_id) { openPlayerDialog(); return; }
      add.disabled = true;
      setStatus(status, 'Sending…');
      var res;
      try {
        res = await sb.rpc('music_add', { p_player: state.player_id, p_list: LIST, p_item: chosen, p_note: note.value.trim() || null });
      } catch (err) {
        res = { error: err };
      }
      add.disabled = false;
      if (res.error) { setStatus(status, friendly(res.error), true); return; }
      var d = res.data || {};
      hideChosen();
      $('song-query').value = '';
      showResults([], null);
      setPendingLink(null);
      searchStatus(d.new ? (LIST === 'live' ? 'Requested! Watch for it in the queue.' : 'Added! Thank you.')
        : d.already_voted ? 'You already asked for that one.' : 'Already on the list, so we added your vote!');
      await refresh();
    });
    var box = $('chosen');
    box.replaceChildren(
      h('div', { className: 'mu-chosen-head' }, art(chosen.art_url),
        h('div', { className: 'mu-text' },
          h('span', { className: 'mu-title' }, chosen.title, chosen.explicit ? h('span', { className: 'mu-e', text: 'E' }) : null),
          h('span', { className: 'mu-artist', text: chosen.artist || '' }),
          h('span', { className: 'mu-by', text: Object.keys(chosen.links).map(function (k) { return PROVIDER_NAMES[k]; }).join(' · ') }))),
      form);
    box.hidden = false;
    $('results').hidden = true;
    note.focus();
  }

  // A pasted Spotify playlist or album: tick songs; each one is added as its own song (with its
  // Spotify link and preview clip). state.can_add caps the ticks; music_add enforces the limits.
  function spotifyTrackId(url) { var m = /\/track\/([A-Za-z0-9]+)/.exec(url || ''); return m ? m[1] : null; }

  function showPicker(info) {
    var tracks = info.tracks;
    var onList = {};
    (state ? state.items : []).forEach(function (i) {
      var id = i.links && spotifyTrackId(i.links.spotify);
      if (id) onList[id] = i;
    });
    var limit = state && typeof state.can_add === 'number' ? state.can_add : tracks.length;
    var rows = [];
    var hint = h('p', { className: 'mu-pl-hint' });
    var all = h('button', { type: 'button', className: 'mu-pl-all' });
    var ul = h('ul', { className: 'mu-pl-list' });
    var add = h('button', { type: 'submit', className: 'cb-btn' });
    var cancel = h('button', { type: 'button', className: 'cb-btn cb-btn-light', text: 'Cancel', onclick: hideChosen });
    var status = h('p', { className: 'cb-status', role: 'status' });
    var form = h('form', { className: 'cb-form mu-pl-form', novalidate: true },
      h('div', { className: 'mu-chosen-actions' }, add, cancel), status);

    tracks.forEach(function (t) {
      var have = onList[spotifyTrackId(t.url)];
      var done = !!(have && have.mine);
      var box = h('input', { type: 'checkbox' });
      box.addEventListener('change', update);
      rows.push({ box: box, track: t, done: done });
      ul.appendChild(h('li', null, h('label', { className: done ? 'is-done' : null }, box,
        h('span', { className: 'mu-text' },
          h('span', { className: 'mu-title' }, t.title, t.explicit ? h('span', { className: 'mu-e', text: 'E' }) : null),
          h('span', { className: 'mu-artist', text: [t.artist, done ? 'already yours' : have ? 'on the list: adds your vote' : null]
            .filter(Boolean).join(' · ') })))));
    });
    var open = rows.filter(function (r) { return !r.done; });

    function picked() { return rows.filter(function (r) { return r.box.checked; }); }
    function update() {
      var n = picked().length;
      var full = n >= limit;
      rows.forEach(function (r) { if (!r.box.checked) r.box.disabled = r.done || full; });
      add.textContent = n ? (LIST === 'live' ? 'Request ' : 'Add ') + plural(n, 'song') : 'Tick some songs';
      add.disabled = !n;
      all.hidden = limit <= 0 || !open.length;
      all.textContent = n ? 'Clear' : limit >= open.length ? 'Tick all' : 'Tick the first ' + limit;
      hint.textContent = limit <= 0 ? (LIST === 'live' ? MESSAGES.slow_down : MESSAGES.too_many_suggestions)
        : !open.length ? 'You already have every song on this list.'
        : limit < open.length ? (n ? n + ' of ' + limit + ' ticked.' : 'You can add ' + plural(limit, 'more song') + '. Tick your favourites.')
        : 'Tick the songs you want on the playlist.';
    }
    all.addEventListener('click', function () {
      if (picked().length) rows.forEach(function (r) { r.box.checked = false; });
      else open.slice(0, Math.max(0, limit)).forEach(function (r) { r.box.checked = true; });
      update();
    });

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (!state || !state.player_id) { openPlayerDialog(); return; }
      var list = picked().map(function (r) { return r.track; });
      if (!list.length) return;
      add.disabled = all.disabled = cancel.disabled = true;
      rows.forEach(function (r) { r.box.disabled = true; });
      var added = 0, votes = 0, failed = 0, stop = null;
      for (var k = 0; k < list.length; k++) {
        setStatus(status, 'Adding ' + (k + 1) + ' of ' + list.length + '…');
        var t = list[k];
        var item = { title: t.title, artist: t.artist || null, explicit: !!t.explicit, kind: 'track', links: { spotify: t.url } };
        if (t.preview) item.preview_url = t.preview;
        var res;
        try {
          res = await sb.rpc('music_add', { p_player: state.player_id, p_list: LIST, p_item: item, p_note: null });
        } catch (err) {
          res = { error: err };
        }
        if (res.error) {
          var m = String(res.error.message || res.error);
          if (/too_many_suggestions|slow_down|list_closed|not_admitted|not_your_player|fetch|network|Load failed/i.test(m)) {
            stop = friendly(res.error);
            break;
          }
          failed++;
          continue;
        }
        var d = res.data || {};
        if (d.new) added++;
        else if (!d.already_voted) votes++;
      }
      var parts = [];
      if (added) parts.push((LIST === 'live' ? 'Requested ' : 'Added ') + plural(added, 'song') + '!');
      if (votes) parts.push(votes === 1 ? '1 was already on the list, so we added your vote.'
        : votes + ' were already on the list, so we added your votes.');
      if (failed) parts.push(plural(failed, 'song') + ' could not be added.');
      if (stop) parts.push(stop);
      hideChosen();
      $('song-query').value = '';
      showResults([], null);
      setPendingLink(null);
      searchStatus(parts.join(' ') || 'Nothing new to add.', !!stop && !added && !votes);
      await refresh();
    });

    var box = $('chosen');
    box.replaceChildren(
      h('div', { className: 'mu-chosen-head' }, art(info.thumbnail),
        h('div', { className: 'mu-text' },
          h('span', { className: 'mu-title', text: info.title }),
          h('span', { className: 'mu-artist', text: [info.artist, (tracks.length >= 100 ? 'First 100 songs' : plural(tracks.length, 'song'))]
            .filter(Boolean).join(' · ') }),
          h('span', { className: 'mu-by', text: 'Spotify ' + (info.kind === 'album' ? 'album' : 'playlist') }))),
      h('div', { className: 'mu-pl-tools' }, hint, all), ul, form);
    box.hidden = false;
    $('results').hidden = true;
    update();
  }

  function hideChosen() {
    chosen = null;
    $('chosen').hidden = true;
    $('chosen').replaceChildren();
    $('results').hidden = false;
  }

  // ---------------------------------------------------------------- start

  if (SCREEN) document.body.classList.add('is-screen');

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
