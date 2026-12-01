/* Explore the neighborhood (/recommendations): a map with category pins and the matching list.
 *
 * All content comes from places.json (see README.md there). Entries that are disabled or fail
 * validation are skipped (with a console warning), never guessed. Every string is rendered with
 * textContent, and links are built here from checked coordinates or https:// websites only.
 * The list works on its own: if the map library or the map tiles fail, nothing is lost.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var PR_BOUNDS = { latMin: 17.8, latMax: 18.6, lngMin: -67.4, lngMax: -65.1 };   // Puerto Rico + Vieques/Culebra
  var SVG = {
    food: '<path d="M7 2h1.5v6h1V2H11v6h1V2h1.5v7a2.5 2.5 0 0 1-2 2.45V22h-2V11.45A2.5 2.5 0 0 1 7 9z"/><path d="M19 2v20h-2v-7h-2.5V7c0-3 1.8-5 4.5-5z"/>',
    coffee: '<path d="M3 8h13v5a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5zM16 9.5h1.3a2.7 2.7 0 0 1 0 5.4H16v-2h1.3a.7.7 0 0 0 0-1.4H16zM3 20h14v2H3zM7 2c1 1.2 1 2.3 0 3.5M10.5 2c1 1.2 1 2.3 0 3.5" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>',
    shopping: '<path d="M5 8h14l-1 14H6zM9 8V6.5a3 3 0 0 1 6 0V8h-1.8V6.5a1.2 1.2 0 0 0-2.4 0V8z"/>',
    essentials: '<path d="M9.5 3h5v6.5H21v5h-6.5V21h-5v-6.5H3v-5h6.5z"/>',
    activities: '<circle cx="12" cy="8" r="4"/><path d="M2 16c2 0 2-1.6 4-1.6s2 1.6 4 1.6 2-1.6 4-1.6 2 1.6 4 1.6 2-1.6 4-1.6v2.6c-2 0-2 1.6-4 1.6s-2-1.6-4-1.6-2 1.6-4 1.6-2-1.6-4-1.6-2 1.6-4 1.6z"/>',
    landmark: '<path d="M12 21s-8.5-5.3-8.5-11.3A4.7 4.7 0 0 1 12 6.8a4.7 4.7 0 0 1 8.5 2.9C20.5 15.7 12 21 12 21z"/>'
  };

  var data = null, region = null, cat = 'all', selected = null;
  var map = null, layer = null, markers = {}, tileErrors = 0;

  // ---------------------------------------------------------------- helpers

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
  function icon(kind, color, size) {
    var span = document.createElement('span');
    span.className = 'rc-ico';
    span.style.background = color;
    span.setAttribute('aria-hidden', 'true');
    // Static markup from SVG above (ours, not data).
    span.innerHTML = '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="#fff">' + (SVG[kind] || SVG.landmark) + '</svg>';
    return span;
  }
  function str(v, max) { return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null; }

  // ---------------------------------------------------------------- data

  function validate(raw) {
    var regions = (raw.regions || []).filter(function (r) { return str(r.id, 40) && str(r.label, 40); });
    var cats = (raw.categories || []).filter(function (c) { return str(c.id, 40) && str(c.label, 40) && /^#[0-9a-f]{6}$/i.test(c.color || ''); });
    var regionIds = {}, catIds = {}, seen = {};
    regions.forEach(function (r) { regionIds[r.id] = r; });
    cats.forEach(function (c) { catIds[c.id] = c; });
    var places = [];
    (raw.places || []).forEach(function (p, i) {
      var why = null;
      if (p.enabled !== true) return;                                   // drafts stay in the file
      if (!str(p.id, 60) || !/^[a-z0-9-]+$/.test(p.id)) why = 'id';
      else if (seen[p.id]) why = 'duplicate id';
      else if (!regionIds[p.region]) why = 'region';
      else if (!catIds[p.category]) why = 'category';
      else if (!str(p.name, 80)) why = 'name';
      else if (!str(p.description, 400)) why = 'description';
      else if (typeof p.lat !== 'number' || typeof p.lng !== 'number' || p.lat < PR_BOUNDS.latMin || p.lat > PR_BOUNDS.latMax ||
               p.lng < PR_BOUNDS.lngMin || p.lng > PR_BOUNDS.lngMax) why = 'coordinates';
      else if (p.website != null && !/^https:\/\/[^\s"<>]+$/.test(p.website)) why = 'website';
      if (why) { console.warn('places.json: skipping entry ' + i + ' (' + (p.id || '?') + '): bad ' + why); return; }
      seen[p.id] = true;
      places.push(p);
    });
    places.sort(function (a, b) {
      return (b.category === 'landmark') - (a.category === 'landmark') || (a.sortOrder || 999) - (b.sortOrder || 999) || a.name.localeCompare(b.name);
    });
    return { regions: regions, categories: catIds, catList: cats, places: places };
  }

  function catOf(p) { return data.categories[p.category]; }
  function regionPlaces() { return data.places.filter(function (p) { return p.region === region.id; }); }
  function listed() {
    return regionPlaces().filter(function (p) { return cat === 'all' ? true : p.category === cat; });
  }
  function onMap() {   // wedding landmarks stay on the map whatever the filter
    return regionPlaces().filter(function (p) { return cat === 'all' || p.category === cat || p.category === 'landmark'; });
  }

  function googleUrl(p) {
    var q = p.mapsQuery || (p.address ? p.name + ', ' + p.address : p.lat + ',' + p.lng);
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q);
  }
  function appleUrl(p) {
    return 'https://maps.apple.com/?ll=' + p.lat + ',' + p.lng + '&q=' + encodeURIComponent(p.name);
  }
  function links(p) {
    return h('p', { className: 'rc-links' },
      h('a', { href: googleUrl(p), target: '_blank', rel: 'noopener' }, 'Google Maps ', h('span', { 'aria-hidden': 'true', text: '↗' })),
      h('a', { href: appleUrl(p), target: '_blank', rel: 'noopener' }, 'Apple Maps ', h('span', { 'aria-hidden': 'true', text: '↗' })),
      p.website ? h('a', { href: p.website, target: '_blank', rel: 'noopener' }, 'Website ', h('span', { 'aria-hidden': 'true', text: '↗' })) : null);
  }

  // ---------------------------------------------------------------- controls

  function renderRegions() {
    var box = $('regions');
    box.textContent = '';
    data.regions.forEach(function (r, i) {
      box.appendChild(h('button', {
        type: 'button', role: 'tab', id: 'tab-' + r.id, 'aria-selected': r === region ? 'true' : 'false',
        'aria-controls': 'places-list', tabindex: r === region ? '0' : '-1',
        onclick: function () { setRegion(r, true); },
        onkeydown: function (e) {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          var n = data.regions[(i + (e.key === 'ArrowRight' ? 1 : -1) + data.regions.length) % data.regions.length];
          setRegion(n, true);
          $('tab-' + n.id).focus();
        }
      }, r.label));
    });
    $('region-intro').textContent = region.intro || '';
  }

  function renderChips() {
    var present = {};
    regionPlaces().forEach(function (p) { present[p.category] = true; });
    var box = $('chips');
    box.textContent = '';
    var chips = [{ id: 'all', label: 'All' }].concat(data.catList.filter(function (c) { return c.id !== 'landmark' && present[c.id]; }));
    chips.forEach(function (c) {
      var b = h('button', { type: 'button', 'aria-pressed': c.id === cat ? 'true' : 'false', onclick: function () { setCat(c.id); } },
        c.id === 'all' ? null : icon(c.id, c.color, 14), c.label);
      box.appendChild(b);
    });
  }

  function renderList() {
    var ol = $('places-list');
    ol.textContent = '';
    var rows = listed();
    rows.forEach(function (p) {
      var c = catOf(p);
      var li = h('li', { className: 'rc-item' + (p.category === 'landmark' ? ' is-landmark' : '') + (selected === p.id ? ' is-selected' : ''), id: 'place-' + p.id },
        h('div', { className: 'rc-item-head' },
          icon(p.category, c.color, 18),
          h('div', null,
            h('h3', { text: p.name }),
            h('p', { className: 'rc-cat' }, c.label, p.favorite ? h('span', { className: 'rc-fav', text: '★ Our favorite' }) : null))),
        h('p', { className: 'rc-desc', text: p.description }),
        p.address ? h('p', { className: 'rc-addr', text: p.address }) : null,
        h('div', { className: 'rc-actions' },
          map ? h('button', { type: 'button', className: 'rc-show', onclick: function () { focusPlace(p, true); } }, 'Show on map') : null,
          links(p)));
      ol.appendChild(li);
    });
    var empty = $('list-empty');
    empty.hidden = rows.length > 0;
    empty.textContent = 'Nothing in this category here yet. Try “All”.';
  }

  function setRegion(r, user) {
    if (r === region && !user) return;
    region = r;
    cat = 'all';                                 // a new tab never opens on an empty filter
    selected = null;
    if (user) { try { history.replaceState(null, '', '#' + r.id); } catch (e) { /* file:// */ } }
    renderRegions();
    renderChips();
    renderList();
    drawMap(true);
  }
  function setCat(id) {
    cat = id;
    selected = null;
    renderChips();
    renderList();
    drawMap(true);
  }

  // ---------------------------------------------------------------- map

  function initMap() {
    if (!window.L) { mapFailed('The map could not load. Everything is in the list below, with directions links.'); return; }
    var touch = window.L.Browser.mobile || window.matchMedia('(pointer: coarse)').matches;
    map = window.L.map('map', {
      scrollWheelZoom: false,          // the page scrolls; zoom with the buttons or a pinch
      dragging: !touch,                // one finger scrolls the page; two fingers move the map
      touchZoom: true,
      tap: false,
      zoomSnap: 0.5
    });
    window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).on('tileerror', function () {
      if (++tileErrors === 4) $('map-note').textContent = 'Map tiles are not loading right now. The list below has everything, with directions links.';
    }).addTo(map);
    layer = window.L.layerGroup().addTo(map);
    var Recenter = window.L.Control.extend({
      options: { position: 'topright' },
      onAdd: function () {
        var b = h('button', { type: 'button', className: 'rc-recenter', title: 'Show all pins', 'aria-label': 'Show all pins on the map' }, '⤢');
        window.L.DomEvent.disableClickPropagation(b);
        b.addEventListener('click', function () { map.closePopup(); fit(); });
        return b;
      }
    });
    new Recenter().addTo(map);
    $('map-note').textContent = touch ? 'Tap a pin for details. Use two fingers to move or zoom the map.' : 'Click a pin for details.';
  }

  function mapFailed(msg) {
    map = null;
    $('map').hidden = true;
    $('map-note').textContent = msg;
  }

  function pinIcon(p) {
    var c = catOf(p), big = p.category === 'landmark';
    var el = h('span', { className: 'rc-pin' + (big ? ' is-landmark' : '') + (p.favorite ? ' is-fav' : '') }, icon(p.category, c.color, big ? 20 : 16));
    return window.L.divIcon({ className: 'rc-pin-wrap', html: el, iconSize: big ? [40, 40] : [32, 32],
                              iconAnchor: big ? [20, 20] : [16, 16], popupAnchor: [0, big ? -18 : -14] });
  }

  function popup(p) {
    var c = catOf(p);
    return h('div', { className: 'rc-popup' },
      h('strong', { text: p.name }),
      h('small', null, c.label, p.favorite ? ' · ★ Our favorite' : ''),
      h('p', { text: p.description }),
      links(p));
  }

  function fit() {
    var pts = onMap().map(function (p) { return [p.lat, p.lng]; });
    if (!pts.length) return;
    if (pts.length === 1) map.setView(pts[0], 16, { animate: !REDUCED });
    else map.fitBounds(pts, { padding: [34, 34], maxZoom: 17, animate: !REDUCED });
  }

  function drawMap(refit) {
    if (!map) return;
    layer.clearLayers();
    markers = {};
    onMap().forEach(function (p) {
      var m = window.L.marker([p.lat, p.lng], {
        icon: pinIcon(p), title: p.name, alt: p.name + ', ' + catOf(p).label, keyboard: true,
        zIndexOffset: p.category === 'landmark' ? 500 : 0, riseOnHover: true
      }).bindPopup(popup(p), { maxWidth: 260, autoPanPadding: [20, 20] });
      m.on('click', function () { select(p.id); });
      m.on('popupclose', function () { if (selected === p.id) select(null); });
      m.addTo(layer);
      markers[p.id] = m;
    });
    if (refit) { map.invalidateSize(); fit(); }
  }

  function select(id) {
    selected = id;
    document.querySelectorAll('.rc-item.is-selected').forEach(function (el) { el.classList.remove('is-selected'); });
    var row = id && $('place-' + id);
    if (row) row.classList.add('is-selected');
  }

  // From the list: highlight, centre the pin, open its popup, and bring the map on screen
  // without yanking the page if it is already visible.
  function focusPlace(p) {
    if (!map || !markers[p.id]) return;
    select(p.id);
    var r = $('map').getBoundingClientRect();
    var visible = r.top >= 0 && r.bottom <= window.innerHeight;
    if (!visible) $('map').scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'center' });
    map.setView([p.lat, p.lng], Math.max(map.getZoom(), 16), { animate: !REDUCED });
    markers[p.id].openPopup();
  }

  // ---------------------------------------------------------------- start

  function start(raw) {
    data = validate(raw);
    if (!data.regions.length || !data.places.length) {
      $('list-status').textContent = 'Our list is coming soon.';
      mapFailed('');
      return;
    }
    var fromHash = location.hash.slice(1);
    region = data.regions.filter(function (r) { return r.id === fromHash; })[0] ||
             data.regions.filter(function (r) { return r.default; })[0] || data.regions[0];
    try { initMap(); } catch (e) { mapFailed('The map could not load. Everything is in the list below, with directions links.'); }
    renderRegions();
    renderChips();
    renderList();
    drawMap(true);
  }

  fetch('places.json', { cache: 'no-cache' })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(start)
    .catch(function () {
      $('list-status').textContent = 'Could not load the list. Check your connection and reload the page.';
      $('list-status').classList.add('is-error');
    });
})();
