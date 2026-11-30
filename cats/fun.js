/* Ocean Park Cat Bingo: confetti and toasts.
 * Decoration only: nothing here talks to the server. Confetti is skipped when the phone asks
 * for reduced motion; toasts still show, without the slide.
 */
(function () {
  'use strict';

  var motion = !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  var COLORS = ['#d9a19b', '#bc776f', '#d0a053', '#e9c46a', '#64a26f', '#347b70', '#f0e3c9'];

  // ------------------------------------------------------------ confetti (one canvas, made on demand)

  var canvas = null, ctx = null, bits = [], raf = 0, last = 0;

  function ensureCanvas() {
    if (canvas) return;
    canvas = document.createElement('canvas');
    canvas.className = 'cb-confetti';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);
    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
  }

  function resize() {
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // n pieces from (x, y) in viewport pixels, fired around `angle` (radians, -PI/2 = straight up).
  function burst(x, y, n, opts) {
    if (!motion) return;
    opts = opts || {};
    ensureCanvas();
    var angle = opts.angle == null ? -Math.PI / 2 : opts.angle;
    var spread = opts.spread || 2.4;
    var speed = opts.speed || 9;
    for (var i = 0; i < n; i++) {
      var a = angle + (Math.random() - 0.5) * spread;
      var v = speed * (0.45 + Math.random() * 0.75);
      bits.push({
        x: x, y: y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        rot: Math.random() * 6.28, vrot: (Math.random() - 0.5) * 0.3,
        w: 5 + Math.random() * 6, h: 3 + Math.random() * 4,
        color: COLORS[i % COLORS.length], paw: Math.random() < 0.1,
        age: 0, life: 75 + Math.random() * 55
      });
    }
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
  }

  function tick(now) {
    var dt = Math.min(3, (now - last) / 16.7);   // same speed on 60 Hz and 120 Hz screens
    last = now;
    var W = window.innerWidth, H = window.innerHeight;
    ctx.clearRect(0, 0, W, H);
    bits = bits.filter(function (b) { return b.age < b.life && b.y < H + 40; });
    bits.forEach(function (b) {
      b.age += dt;
      b.vy += 0.24 * dt;
      b.vx *= Math.pow(0.985, dt);
      b.vy *= Math.pow(0.985, dt);
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.rot += b.vrot * dt;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, (b.life - b.age) / 25));
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rot);
      if (b.paw) {   // a little paw print, drawn (emoji colours differ by phone)
        ctx.fillStyle = b.color === '#f0e3c9' ? '#bc776f' : b.color;
        ctx.beginPath();
        ctx.ellipse(0, 2.2, 4.4, 3.6, 0, 0, 6.29);
        [[-4.6, -2.6], [-1.7, -5.4], [1.7, -5.4], [4.6, -2.6]].forEach(function (p) {
          ctx.moveTo(p[0] + 1.8, p[1]);
          ctx.arc(p[0], p[1], 1.8, 0, 6.29);
        });
        ctx.fill();
      } else {
        ctx.fillStyle = b.color;
        ctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h * Math.abs(Math.cos(b.age / 5 + b.rot)));   // flutter
      }
      ctx.restore();
    });
    if (bits.length) raf = requestAnimationFrame(tick);
    else { raf = 0; ctx.clearRect(0, 0, W, H); }
  }

  // A burst from the middle of an element, or from the bottom of the screen when the element
  // is scrolled out of sight (the toast is down there).
  function from(el, n) {
    var r = el.getBoundingClientRect();
    var onScreen = r.bottom > 0 && r.top < window.innerHeight;
    if (onScreen) burst(r.left + r.width / 2, r.top + r.height / 2, n || 28);
    else burst(window.innerWidth / 2, window.innerHeight - 50, n || 28, { speed: 12 });
  }

  // Two confetti cannons from the bottom corners.
  function party(n) {
    var W = window.innerWidth, H = window.innerHeight;
    n = n || 70;
    burst(0, H, n, { angle: -Math.PI / 3, spread: 0.9, speed: 19 });
    burst(W, H, n, { angle: -2 * Math.PI / 3, spread: 0.9, speed: 19 });
  }

  // ------------------------------------------------------------ toasts (one at a time, queued)

  var toastEl = document.createElement('div');
  toastEl.className = 'cb-toast';
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  document.body.appendChild(toastEl);
  var queue = [], showing = false;

  function toast(msg) {
    queue.push(msg);
    if (!showing) next();
  }

  function next() {
    if (!queue.length) { showing = false; return; }
    showing = true;
    toastEl.textContent = queue.shift();
    toastEl.classList.add('is-on');
    setTimeout(function () {
      toastEl.classList.remove('is-on');
      setTimeout(next, 350);
    }, 2900);
  }

  // Restart a CSS animation by toggling its class.
  function replay(el, cls) {
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
  }

  window.CatBingoFun = { motion: motion, burst: burst, from: from, party: party, toast: toast, replay: replay };
})();
