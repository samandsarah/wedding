/* Homepage strip of the newest guest photos. Only for phones that have already joined (Cat
 * Bingo, the playlist or the photo gallery): everyone else just sees the "Share your photos"
 * buttons, and nothing extra is downloaded. Loads lazily when the section comes near the screen,
 * fetches at most 8 small thumbnails once, and never auto-scrolls. */
(function () {
  'use strict';

  var strip = document.getElementById('photo-strip');
  if (!strip) return;
  var joined = false;
  try { joined = !!localStorage.getItem('catbingo-auth'); } catch (e) { /* storage blocked */ }
  if (!joined) return;

  var N = 8;

  function script(src) {
    return new Promise(function (ok, fail) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = ok;
      s.onerror = fail;
      document.head.appendChild(s);
    });
  }

  async function show() {
    if (!window.supabase) await script('cats/vendor/supabase-js-2.119.0.js');
    if (!window.CAT_BINGO_CONFIG) await script('cats/config.js');
    var CFG = window.CAT_BINGO_CONFIG;
    var sb = window.supabase.createClient(CFG.url, CFG.key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'catbingo-auth' }
    });
    var res = await sb.rpc('photos_feed', { p_limit: N });
    if (res.error || !res.data || !res.data.photos.length) return;
    var photos = res.data.photos;
    var signed = await sb.storage.from('guest-photos').createSignedUrls(photos.map(function (p) { return p.thumb; }), 3600);
    var urls = {};
    (signed.data || []).forEach(function (r) { if (r.signedUrl) urls[r.path] = r.signedUrl; });
    var ul = strip.querySelector('ul');
    photos.forEach(function (p) {
      if (!urls[p.thumb]) return;
      var a = document.createElement('a');
      a.href = 'photos/#gallery';
      a.setAttribute('aria-label', 'Guest photo, open the gallery');
      var img = document.createElement('img');
      img.src = urls[p.thumb];
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      a.appendChild(img);
      var li = document.createElement('li');
      li.appendChild(a);
      ul.appendChild(li);
    });
    strip.hidden = !ul.children.length;
  }

  function go() { show().catch(function () { /* the buttons still work */ }); }

  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      if (!entries[0].isIntersecting) return;
      io.disconnect();
      go();
    }, { rootMargin: '600px 0px' });
    io.observe(strip.parentNode);
  } else {
    go();
  }
})();
