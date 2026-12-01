/* The site's own photo uploader for /photos.
 *
 * Each photo is shrunk in the browser (which also drops location and camera metadata), then sent
 * to the private "uploads" bucket as <user id>/gal-<token>.jpg. That is the same bucket and
 * storage rule as Cat Bingo photos (joined guests only, images only, 10 MB, per-guest and event
 * caps); the gal- prefix marks a gallery photo. A worker at home takes each file out of the bucket
 * within seconds, keeps it, and makes the gallery copies, so nothing piles up in the bucket.
 *
 * One photo at a time: shrinking is memory-hungry on older phones, and a slow connection does
 * better with one upload than with several fighting each other.
 */
(function () {
  'use strict';

  var MAX_EDGE = 2400, QUALITY = 0.82;            // about 0.5-1.2 MB for a phone photo
  var BIG = 1.6 * 1024 * 1024;                    // larger than this after shrinking: shrink harder
  var SMALL_EDGE = 2048, SMALL_QUALITY = 0.76;
  var MAX_ORIGINAL = 10 * 1024 * 1024;            // sent as-is only when the browser cannot decode it
  var MAX_BATCH = 40;
  var SENT_KEY = 'wedding-photos-sent';
  var EXT = { 'image/heic': 'heic', 'image/heif': 'heif', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  var TYPE = { heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  var TEXT = { queued: 'Waiting…', preparing: 'Getting ready…', uploading: 'Sending…', waiting: 'Waiting for a free spot…', done: 'Sent', failed: 'Not sent' };

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function token() {
    var id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : 'xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
      });
    return 'gal-' + id;
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(img.src); reject(new Error('decode')); };
      img.src = URL.createObjectURL(file);
    });
  }
  function draw(img, edge) {
    var w = img.naturalWidth, hgt = img.naturalHeight;
    var scale = Math.min(1, edge / Math.max(w, hgt));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(hgt * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }
  function toBlob(canvas, quality) {
    return new Promise(function (r) { canvas.toBlob(r, 'image/jpeg', quality); });
  }
  function free(canvas) { canvas.width = canvas.height = 0; }

  // Shrink to a JPEG. If the browser cannot decode the file (HEIC on some Android phones), send
  // the original and let the worker convert it.
  async function prepare(file) {
    var img;
    try {
      img = await loadImage(file);
      var canvas = draw(img, MAX_EDGE);
      var blob = await toBlob(canvas, QUALITY);
      if (blob && blob.size > BIG) {
        free(canvas);
        canvas = draw(img, SMALL_EDGE);
        blob = await toBlob(canvas, SMALL_QUALITY);
      }
      var small = draw(img, 160);
      var preview = small.toDataURL('image/jpeg', 0.6);
      free(small); free(canvas);
      if (!blob || blob.size < 1000) throw new Error('encode');
      return { blob: blob, ext: 'jpg', type: 'image/jpeg', preview: preview };
    } catch (e) {
      var m = (file.name || '').toLowerCase().match(/\.(heic|heif|jpe?g|png|webp)$/);
      var ext = m ? m[1].replace('jpeg', 'jpg') : EXT[file.type];
      if (!ext) throw new Error('This file is not a photo we can read. Try a screenshot of it.');
      if (file.size > MAX_ORIGINAL) throw new Error('This photo is too large to send from this phone (10 MB max).');
      return { blob: file, ext: ext, type: TYPE[ext], preview: null };
    } finally {
      if (img) URL.revokeObjectURL(img.src);
    }
  }

  function create(o) {
    var sb = o.sb, cfg = o.cfg, bucket = o.bucket || 'uploads';
    var el = o.elements;                      // input, label, tray, list, status
    var h = o.h;
    var items = [], running = false, sentNow = 0, timer = null, lock = null;

    var sent = {};
    try { (JSON.parse(localStorage.getItem(SENT_KEY)) || []).forEach(function (k) { sent[k] = 1; }); } catch (e) { /* private mode */ }
    function remember(key) {
      sent[key] = 1;
      try { localStorage.setItem(SENT_KEY, JSON.stringify(Object.keys(sent).slice(-600))); } catch (e) { /* fine */ }
    }
    function say(msg, isError) { el.status.textContent = msg || ''; el.status.classList.toggle('is-error', !!isError); }
    function active() { return items.filter(function (t) { return t.status !== 'done' && t.status !== 'failed'; }); }

    function render() {
      var now = Date.now();
      var shown = items.filter(function (t) { return t.status !== 'done' || now - t.doneAt < 6000; });
      var queued = shown.filter(function (t) { return t.status === 'queued'; });
      var rows = shown.filter(function (t) { return t.status !== 'queued'; }).concat(queued.slice(0, 2));
      el.tray.hidden = rows.length === 0;
      el.list.replaceChildren();
      rows.forEach(function (t) {
        var bar = null;
        if (t.status === 'uploading') {
          var fill = h('span');
          fill.style.width = Math.round(100 * t.progress) + '%';
          bar = h('span', { className: 'cb-tray-bar' }, fill);
        }
        var text = h('span', { className: 'cb-tray-text' },
          h('strong', { text: TEXT[t.status] }), t.error ? h('small', { text: t.error }) : null, bar);
        var action = t.status === 'failed'
          ? h('button', { type: 'button', className: 'cb-mini-btn', text: 'Retry',
                          onclick: function () { t.status = 'queued'; t.error = null; t.tries = 0; render(); pump(); } })
          : t.status === 'done' ? h('span', { className: 'ph-tray-ok', 'aria-hidden': 'true', text: '✓' }) : null;
        var thumb = t.preview ? h('img', { className: 'cb-tray-thumb', src: t.preview, alt: '' })
          : h('span', { className: 'cb-tray-thumb ph-tray-blank', 'aria-hidden': 'true' });
        el.list.appendChild(h('li', { className: t.status === 'failed' ? 'is-failed' : t.status === 'done' ? 'is-done' : null }, thumb, text, action));
      });
      if (queued.length > 2) {
        el.list.appendChild(h('li', { className: 'ph-tray-more', text: 'and ' + (queued.length - 2) + ' more waiting' }));
      }
      if (!timer && shown.some(function (t) { return t.status === 'done'; })) {
        timer = setTimeout(function () { timer = null; render(); }, 6500);
      }
    }

    function progressText() {
      var failed = items.filter(function (t) { return t.status === 'failed'; }).length;
      var left = active().length;
      if (left) return say('Sending ' + (sentNow + 1) + ' of ' + (sentNow + left) + '… keep this page open.');
      if (failed) return say(sentNow + ' sent, ' + failed + ' not sent. Tap Retry next to ' + (failed === 1 ? 'it.' : 'each one.'), true);
      if (sentNow) say((sentNow === 1 ? 'Your photo is in!' : 'All ' + sentNow + ' photos are in!') + ' Thank you. They will show up in the gallery below in about a minute.');
    }

    // XHR (not fetch) so slow connections get a progress bar.
    function send(item, accessToken, uid) {
      return new Promise(function (resolve, reject) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', cfg.url + '/storage/v1/object/' + bucket + '/' + uid + '/' + item.id + '.' + item.ext);
        xhr.setRequestHeader('Authorization', 'Bearer ' + accessToken);
        xhr.setRequestHeader('apikey', cfg.key);
        xhr.setRequestHeader('Content-Type', item.type);
        xhr.setRequestHeader('x-upsert', 'false');
        xhr.timeout = 180000;
        xhr.upload.onprogress = function (e) { if (e.lengthComputable) { item.progress = e.loaded / e.total; render(); } };
        xhr.onload = function () {
          var body = xhr.responseText || '';
          if (xhr.status >= 200 && xhr.status < 300) return resolve();
          if (xhr.status === 409 || /Duplicate|already exists/i.test(body)) return resolve();   // a retry that had landed
          var msg = body;
          try { var j = JSON.parse(body); msg = j.message || j.error || body; } catch (e) { /* not JSON */ }
          var err = new Error(xhr.status + ' ' + msg);
          err.status = xhr.status;
          err.policy = /row-level security|new row violates|Unauthorized/i.test(msg) || xhr.status === 403;
          err.auth = xhr.status === 401 || /jwt|token is expired/i.test(msg);
          err.tooBig = xhr.status === 413 || /maximum allowed size|too large/i.test(msg);
          reject(err);
        };
        xhr.onerror = function () { reject(new Error('network')); };
        xhr.ontimeout = function () { reject(new Error('network')); };
        xhr.send(item.blob);
      });
    }

    // Why the storage rule said no: not a guest on this phone, uploads switched off, or too many
    // photos waiting to be collected (that clears by itself within seconds).
    async function refusal() {
      try {
        var r = await sb.rpc('get_state');
        if (r.error) return /not_admitted|not_signed_in|JWT|jwt/.test(String(r.error.message)) ? 'locked' : 'busy';
        if (r.data && r.data.uploads_open === false) return 'closed';
      } catch (e) { /* treat as busy */ }
      return 'busy';
    }

    async function one(item) {
      item.status = 'preparing'; render(); progressText();
      if (!item.blob) {
        var p = await prepare(item.file);
        item.blob = p.blob; item.ext = p.ext; item.type = p.type; item.preview = p.preview;
      }
      for (;;) {
        var session = (await sb.auth.getSession()).data.session;
        if (!session) { var e0 = new Error('locked'); e0.locked = true; throw e0; }
        item.status = 'uploading'; item.progress = 0; render();
        try {
          await send(item, session.access_token, session.user.id);
          return;
        } catch (e) {
          item.tries = (item.tries || 0) + 1;
          if (e.tooBig) throw new Error('This photo is too large to send.');
          if (e.auth && item.tries <= 2) { try { await sb.auth.refreshSession(); } catch (x) { /* next try reports it */ } continue; }
          if (e.policy) {
            var why = await refusal();
            if (why === 'locked') { var e1 = new Error('locked'); e1.locked = true; throw e1; }
            if (why === 'closed') throw new Error('Photo uploads are closed right now.');
            if (item.tries <= 6) { item.status = 'waiting'; render(); await wait(7000); continue; }
            throw new Error('The album is busy. Tap Retry in a minute.');
          }
          if (/network/.test(e.message) && item.tries <= 3) { item.status = 'waiting'; render(); await wait(2500 * item.tries); continue; }
          throw new Error(/network/.test(e.message) ? 'No connection. Tap Retry when you are back online.' : 'Could not send (' + e.message.slice(0, 60) + ').');
        }
      }
    }

    async function pump() {
      if (running) return;
      running = true;
      try { if (navigator.wakeLock && !lock) lock = await navigator.wakeLock.request('screen'); } catch (e) { lock = null; }
      var lockedOut = false;
      for (;;) {
        var item = items.filter(function (t) { return t.status === 'queued'; })[0];
        if (!item) break;
        try {
          await one(item);
          item.status = 'done'; item.doneAt = Date.now(); item.error = null;
          item.blob = null; item.file = null;            // let the phone reclaim the memory
          sentNow++;
          remember(item.key);
        } catch (e) {
          item.status = 'failed';
          item.error = e.locked ? 'This phone is not on the guest list yet.' : String(e.message || e);
          if (e.locked) { lockedOut = true; items.forEach(function (t) { if (t.status === 'queued') { t.status = 'failed'; t.error = item.error; } }); }
        }
        render(); progressText();
      }
      running = false;
      if (lock) { try { lock.release(); } catch (e) { /* gone already */ } lock = null; }
      render(); progressText();
      if (lockedOut && o.onLocked) o.onLocked();
      if (sentNow && o.onSent) o.onSent(sentNow);
    }

    function add(fileList) {
      var files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      var photos = files.filter(function (f) { return /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name || ''); });
      var notes = [];
      if (photos.length < files.length) {
        var n = files.length - photos.length;
        notes.push(n === 1 ? 'One file is not a photo and was left out (videos cannot be added here).' : n + ' files are not photos and were left out (videos cannot be added here).');
      }
      var fresh = photos.filter(function (f) { return !sent[[f.name, f.size, f.lastModified].join('|')]; });
      if (fresh.length < photos.length) {
        var d = photos.length - fresh.length;
        notes.push(d === 1 ? 'One photo was already sent from this phone, so it was skipped.' : d + ' photos were already sent from this phone, so they were skipped.');
      }
      var room = MAX_BATCH - active().length;
      if (fresh.length > room) {
        notes.push('That is a lot of photos! Sending the first ' + Math.max(0, room) + ' now; add the rest when these are done.');
        fresh = fresh.slice(0, Math.max(0, room));
      }
      if (!running) { sentNow = 0; items = items.filter(function (t) { return t.status === 'failed'; }); }
      fresh.forEach(function (f) {
        items.push({ id: token(), key: [f.name, f.size, f.lastModified].join('|'), file: f, status: 'queued', progress: 0, tries: 0 });
      });
      render();
      if (fresh.length) { progressText(); pump(); }
      if (notes.length) el.notes.textContent = notes.join(' ');
      else el.notes.textContent = '';
    }

    el.input.addEventListener('change', function (e) {
      var files = e.target.files;
      add(files);
      e.target.value = '';                               // the same photos can be picked again later
    });
    window.addEventListener('beforeunload', function (e) {
      if (active().length) { e.preventDefault(); e.returnValue = ''; }
    });

    return {
      busy: function () { return active().length > 0; },
      setEnabled: function (on) { el.input.disabled = !on; el.label.classList.toggle('is-disabled', !on); }
    };
  }

  window.WeddingPhotoUpload = { create: create };
})();
