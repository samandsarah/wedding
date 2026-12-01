/* Tap-to-enlarge photo viewer shared by the guest gallery and the organizer review page.
 * Shows the grid thumbnail at once, then swaps in the larger preview. Arrow keys, the on-screen
 * buttons and a sideways swipe move between photos; Escape or × closes. */
(function () {
  'use strict';

  function create(opts) {
    // opts: dialog, img, caption, prev, next, stage,
    //       list() -> current photos, url(photo, 'thumb'|'preview') -> Promise<url|null>,
    //       label(photo, index, list) -> caption text, more() -> Promise<boolean> (load the next page)
    var d = opts.dialog, img = opts.img;
    var index = 0, seq = 0;

    async function showAt(i) {
      var list = opts.list();
      if (!list.length) { close(); return; }
      if (i >= list.length && opts.more && await opts.more()) list = opts.list();
      index = Math.max(0, Math.min(i, list.length - 1));
      var p = list[index], mine = ++seq;
      opts.caption.textContent = opts.label(p, index, list);
      opts.prev.disabled = index === 0;
      opts.next.disabled = index === list.length - 1 && !(opts.hasMore && opts.hasMore());
      img.alt = opts.label(p, index, list);
      var thumb = await opts.url(p, 'thumb');
      if (mine !== seq) return;
      if (thumb) img.src = thumb;
      var big = await opts.url(p, 'preview');
      if (mine !== seq || !big) return;
      var pre = new Image();
      pre.onload = function () { if (mine === seq) img.src = big; };
      pre.src = big;
    }

    function open(i) {
      if (!d.open) { if (d.showModal) d.showModal(); else d.setAttribute('open', ''); }
      showAt(i);
    }
    function close() { if (d.open) d.close(); }
    function current() { return opts.list()[index]; }

    opts.prev.addEventListener('click', function () { showAt(index - 1); });
    opts.next.addEventListener('click', function () { showAt(index + 1); });
    d.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); showAt(index - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); showAt(index + 1); }
    });
    d.addEventListener('close', function () { seq++; img.removeAttribute('src'); });
    // Tap the dark area around the photo to close.
    var swiped = false;
    d.addEventListener('click', function (e) {
      if (swiped) { swiped = false; return; }
      if (e.target === d || e.target === opts.stage) close();
    });

    var x0 = null, y0 = null;
    opts.stage.addEventListener('pointerdown', function (e) { x0 = e.clientX; y0 = e.clientY; });
    opts.stage.addEventListener('pointerup', function (e) {
      if (x0 == null) return;
      var dx = e.clientX - x0, dy = e.clientY - y0;
      x0 = null;
      swiped = Math.abs(dx) > 10 || Math.abs(dy) > 10;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) showAt(index + (dx < 0 ? 1 : -1));
      if (swiped) setTimeout(function () { swiped = false; }, 400);
    });
    opts.stage.addEventListener('pointercancel', function () { x0 = null; });

    return { open: open, close: close, current: current, refresh: function () { if (d.open) showAt(index); },
             isOpen: function () { return d.open; } };
  }

  window.WeddingPhotoViewer = { create: create };
})();
