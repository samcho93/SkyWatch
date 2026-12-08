/* app.js - 하늘 레이더: 지도·목록·상세 UI */
(function () {
  'use strict';
  var A = window.ADSB;

  /* ---------- 도우미 ---------- */
  function $(id) { return document.getElementById(id); }
  function h(tag, props, kids) {
    var e = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function load(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 저장 불가 환경 */ } }
  function clock(t) { return new Date(t).toLocaleTimeString('ko-KR', { hour12: false }); }

  /* ---------- 상태 ---------- */
  var DEFAULT_CENTER = { lat: 37.5665, lon: 126.978, label: '서울 (기본 위치)' };
  var S = Object.assign({ radius: 100, refresh: 10, unit: 'metric', tile: 'dark', trails: true, hideGround: false, custom: '' }, load('sw.settings', {}));
  var home = load('sw.home', null);
  var center = home || DEFAULT_CENTER;
  var ac = {};                 // hex -> 정규화된 항공기 (+ _pos, fetchedAt, _d)
  var markers = {};            // hex -> { m, el }
  var trailLines = {};         // hex -> L.polyline
  var trails = new A.TrailStore(120, 300000);
  var sel = null;              // 선택된 hex
  var selSnap = null;          // 선택 항공기의 마지막 데이터
  var extra = {};              // hex -> { photo, route, past }
  var lastProvider = null, lastErr = null, lastOk = 0;
  var pollTimer = null, ctl = null, polling = false;

  /* ---------- 지도 ---------- */
  var map = L.map('map', { preferCanvas: true, zoomControl: false, attributionControl: true }).setView([center.lat, center.lon], 8);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  var TILES = {
    dark: { url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', attr: '© OpenStreetMap © CARTO', theme: 'dark', sub: 'abcd' },
    osm: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap', theme: 'light', sub: 'abc' },
    topo: { url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attr: '© OpenTopoMap © OpenStreetMap', theme: 'light', sub: 'abc' }
  };
  var tileLayer = null;
  function applyTile() {
    var t = TILES[S.tile] || TILES.dark;
    if (tileLayer) map.removeLayer(tileLayer);
    tileLayer = L.tileLayer(t.url, { attribution: t.attr, subdomains: t.sub, maxZoom: 14, detectRetina: false }).addTo(map);
    document.body.setAttribute('data-theme', t.theme);
    document.querySelector('meta[name=theme-color]').setAttribute('content', t.theme === 'dark' ? '#0b1530' : '#ffffff');
    $('map').style.background = t.theme === 'dark' ? '#0e1a38' : '#dfe6ee';
  }
  var centerCircle = null, centerDot = null;
  function drawCenter() {
    if (centerCircle) map.removeLayer(centerCircle);
    if (centerDot) map.removeLayer(centerDot);
    centerCircle = L.circle([center.lat, center.lon], { radius: S.radius * 1000, color: '#4cc2ff', weight: 1, dashArray: '4 6', fill: false, interactive: false }).addTo(map);
    centerDot = L.circleMarker([center.lat, center.lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#4cc2ff', fillOpacity: 1, interactive: false }).addTo(map);
    $('centerLabel').textContent = '기준: ' + center.label + ' · 반경 ' + A.fmtDist(S.radius, S.unit);
  }
  function fitCenter() { map.fitBounds(centerCircle.getBounds(), { padding: [10, 10] }); }
  function onZoom() { $('map').classList.toggle('zlabels', map.getZoom() >= 9); }
  map.on('zoomend', onZoom); onZoom();
  map.on('click', function () { if (sel) select(null); });
  if (window.ResizeObserver) new ResizeObserver(function () { map.invalidateSize(); }).observe($('map'));

  /* ---------- 마커 ---------- */
  var PLANE = '<svg class="pl" viewBox="0 0 24 24"><path d="M12 2L14 9L22 14V16L14 13.5L13.5 19L16 21V22L12 21L8 22V21L10.5 19L10 13.5L2 16V14L10 9Z"/></svg><span class="lbl"></span>';
  function ensureMarker(a) {
    var r = markers[a.hex];
    if (!r) {
      var m = L.marker([a.lat, a.lon], { icon: L.divIcon({ className: 'acwrap', html: PLANE, iconSize: [26, 26], iconAnchor: [13, 13] }), keyboard: false, riseOnHover: true });
      m.on('click', function (ev) { L.DomEvent.stopPropagation(ev); select(a.hex); });
      m.addTo(map);
      r = markers[a.hex] = { m: m, el: m.getElement() };
    }
    return r;
  }
  function styleMarker(a) {
    var r = ensureMarker(a), el = r.el;
    if (!el) { el = r.el = r.m.getElement(); if (!el) return; }
    var pl = el.querySelector('.pl');
    pl.style.transform = 'rotate(' + (a.track || 0) + 'deg)';
    pl.querySelector('path').setAttribute('fill', A.altColor(a.altFt, a.onGround));
    el.classList.toggle('sel', a.hex === sel);
    el.classList.toggle('gnd', !!a.onGround);
    el.classList.toggle('emg', !!(a.emergency || A.squawkAlert(a.squawk)));
    el.querySelector('.lbl').textContent = a.callsign || a.reg || a.hex;
    el.setAttribute('aria-label', (a.callsign || a.hex) + ' ' + A.fmtAlt(a.altFt, S.unit, a.onGround));
  }

  /* ---------- 데이터 적용 ---------- */
  function apply(res) {
    var now = res.fetchedAt, next = {};
    res.aircraft.forEach(function (a) {
      if (!a.hex) return;
      a.fetchedAt = now;
      a._d = A.distKm(center.lat, center.lon, a.lat, a.lon);
      if (a._d > S.radius + 3) return;
      if (S.hideGround && a.onGround) return;
      next[a.hex] = a;
    });
    Object.keys(markers).forEach(function (hex) {
      if (!next[hex]) { map.removeLayer(markers[hex].m); delete markers[hex]; }
    });
    Object.keys(trailLines).forEach(function (hex) { if (!next[hex]) { map.removeLayer(trailLines[hex]); delete trailLines[hex]; } });
    ac = next;
    trails.update(Object.keys(ac).map(function (k) { return ac[k]; }), now);
    Object.keys(ac).forEach(function (hex) { ac[hex]._pos = [ac[hex].lat, ac[hex].lon]; styleMarker(ac[hex]); markers[hex].m.setLatLng(ac[hex]._pos); });
    if (sel && ac[sel]) selSnap = ac[sel];
    drawTrails(); drawSelected(); renderList(); if (sel) renderDetail();
  }

  function drawTrails() {
    Object.keys(ac).forEach(function (hex) {
      var pts = trails.get(hex), show = S.trails && hex !== sel && pts.length >= 2;
      var ln = trailLines[hex];
      if (!show) { if (ln) { map.removeLayer(ln); delete trailLines[hex]; } return; }
      var ll = pts.map(function (p) { return [p[0], p[1]]; });
      if (!ln) ln = trailLines[hex] = L.polyline(ll, { weight: 2, opacity: 0.55, interactive: false }).addTo(map);
      else ln.setLatLngs(ll);
      ln.setStyle({ color: A.altColor(ac[hex].altFt, ac[hex].onGround) });
    });
  }

  /* ---------- 선택 항공기: 지나온 경로 + 예상 경로 ---------- */
  var selLayers = { past: null, trail: null, pred: null, plan: null };
  function clearSelLayers() { Object.keys(selLayers).forEach(function (k) { if (selLayers[k]) { map.removeLayer(selLayers[k]); selLayers[k] = null; } }); }
  function setLine(key, ll, opts) {
    if (!ll || ll.length < 2) { if (selLayers[key]) { map.removeLayer(selLayers[key]); selLayers[key] = null; } return; }
    if (selLayers[key]) selLayers[key].setLatLngs(ll); else selLayers[key] = L.polyline(ll, Object.assign({ interactive: false }, opts)).addTo(map);
  }
  function drawSelected() {
    if (!sel) { clearSelLayers(); return; }
    var a = ac[sel] || selSnap; if (!a) return;
    var ex = extra[sel] || {};
    var col = A.altColor(a.altFt, a.onGround);
    var live = trails.get(sel).map(function (p) { return [p[0], p[1]]; });
    setLine('past', ex.past, { color: '#9fb4e6', weight: 2, opacity: 0.8, dashArray: '2 6' });
    setLine('trail', live, { color: col, weight: 4, opacity: 0.95 });
    setLine('plan', ex.plan, { color: '#8a94ad', weight: 1.5, opacity: 0.7, dashArray: '8 8' });
    updatePred();
  }
  function updatePred() {
    if (!sel) return;
    var a = ac[sel]; if (!a || !a._pos) { setLine('pred', null); return; }
    setLine('pred', A.predictPath(a, a._pos, 15, 12), { color: '#ffffff', weight: 2, opacity: 0.8, dashArray: '3 7' });
  }

  /* ---------- 1초 단위 위치 보간 ---------- */
  setInterval(function () {
    if (document.hidden) return;
    var now = Date.now();
    Object.keys(ac).forEach(function (hex) {
      var a = ac[hex], r = markers[hex]; if (!r) return;
      var dt = Math.min(45, (now - a.fetchedAt) / 1000 + (a.age || 0));
      a._pos = A.projectPos(a, dt);
      r.m.setLatLng(a._pos);
    });
    updatePred();
  }, 1000);

  /* ---------- 목록 ---------- */
  function sortedList() {
    return Object.keys(ac).map(function (k) { return ac[k]; }).sort(function (a, b) { return a._d - b._d; });
  }
  function renderList() {
    var list = sortedList();
    $('count').textContent = String(list.length);
    var ul = $('list'); ul.textContent = '';
    if (!list.length) { ul.appendChild(h('li', { class: 'muted', text: lastOk ? '이 반경 안에는 지금 수신된 항공기가 없어요. 반경을 늘려 보세요.' : '데이터를 불러오는 중…' })); return; }
    list.slice(0, 150).forEach(function (a) {
      var b = h('button', { type: 'button', 'data-hex': a.hex, onclick: function () { select(a.hex, true); } }, [
        h('span', { class: 'dot', style: 'background:' + A.altColor(a.altFt, a.onGround) }),
        h('span', { class: 'l1' }, [a.callsign || a.reg || a.hex.toUpperCase(), h('small', { text: a.type || '' })]),
        h('span', { class: 'l2', text: A.fmtAlt(a.altFt, S.unit, a.onGround) + ' · ' + A.fmtSpeed(a.gsKt, S.unit) + (a.track != null ? ' · ' + A.compassKo(a.track) + '쪽' : '') }),
        h('span', { class: 'r1' }, [h('b', { text: A.fmtDist(a._d, S.unit) }), h('br'), A.compassKo(A.bearing(center.lat, center.lon, a.lat, a.lon)) + '쪽'])
      ]);
      ul.appendChild(h('li', { class: a.hex === sel ? 'sel' : '' }, [b]));
    });
  }

  /* ---------- 상세 ---------- */
  function select(hex, fly) {
    var prev = sel; sel = hex;
    if (prev && ac[prev]) styleMarker(ac[prev]);
    if (!hex) {
      selSnap = null; clearSelLayers(); $('detailView').hidden = true; $('listView').hidden = false; drawTrails(); renderList(); return;
    }
    selSnap = ac[hex] || selSnap;
    styleMarker(ac[hex]);
    if (trailLines[hex]) { map.removeLayer(trailLines[hex]); delete trailLines[hex]; }
    $('listView').hidden = true; $('detailView').hidden = false;
    $('panel').scrollTop = 0;
    if (fly && ac[hex]) map.panTo(ac[hex]._pos || [ac[hex].lat, ac[hex].lon]);
    drawSelected(); renderDetail(); enrich(hex);
  }
  function kv(k, v) { return h('div', null, [h('dt', { text: k }), h('dd', { text: v })]); }
  function renderDetail() {
    var a = ac[sel] || selSnap, box = $('detailView'); if (!a) return;
    var live = !!ac[sel], ex = extra[sel] || {};
    var warn = A.squawkAlert(a.squawk) || (a.emergency ? '비상: ' + a.emergency : '');
    var d = A.distKm(center.lat, center.lon, (a._pos || [a.lat])[0], (a._pos || [0, a.lon])[1]);
    var brg = A.bearing(center.lat, center.lon, a.lat, a.lon);
    box.textContent = '';
    var wrap = h('div', { class: 'detail' });
    wrap.appendChild(h('button', { class: 'back', type: 'button', id: 'btnBack', onclick: function () { select(null); }, text: '← 목록' }));
    wrap.appendChild(h('h2', null, [a.callsign || a.reg || a.hex.toUpperCase(),
      warn ? h('span', { class: 'badge danger', text: warn }) : null,
      a.mil ? h('span', { class: 'badge warn', text: '군용' }) : null,
      live ? null : h('span', { class: 'badge', text: '신호 끊김' })]));
    wrap.appendChild(h('div', { class: 'sub', text: [a.desc || a.type, a.op || ex.opName, A.categoryKo(a.category)].filter(Boolean).join(' · ') || '기종 정보 없음' }));
    if (ex.route) wrap.appendChild(h('div', { class: 'route', id: 'routeLine', text: ex.route }));
    if (ex.photo) wrap.appendChild(h('div', { class: 'photo' }, [
      h('img', { src: ex.photo.src, alt: (a.reg || a.hex) + ' 사진', loading: 'lazy', referrerpolicy: 'no-referrer' }),
      h('small', { text: '사진: ' + (ex.photo.by || 'Planespotters') })]));
    wrap.appendChild(h('dl', { class: 'grid' }, [
      kv('고도', A.fmtAlt(a.altFt, S.unit, a.onGround)), kv('대지속도', A.fmtSpeed(a.gsKt, S.unit)),
      kv('상승/하강', A.fmtRate(a.vrFpm, S.unit)), kv('진행 방향', a.track == null ? '–' : Math.round(a.track) + '° ' + A.compassKo(a.track)),
      kv('내 기준 거리', A.fmtDist(d, S.unit) + ' · ' + A.compassKo(brg) + '쪽'), kv('트랜스폰더', a.squawk || '–'),
      kv('등록기호', a.reg || '–'), kv('기종', a.type || '–'), kv('ICAO 주소', a.hex.toUpperCase()),
      kv('마지막 수신', live ? Math.round(a.age || 0) + '초 전 (' + clock(a.fetchedAt) + ' 갱신)' : '–')
    ]));
    wrap.appendChild(h('div', { class: 'links' }, [
      a.callsign ? h('a', { href: 'https://flightaware.com/live/flight/' + encodeURIComponent(a.callsign), target: '_blank', rel: 'noopener noreferrer', text: 'FlightAware ↗' }) : null,
      h('a', { href: 'https://globe.adsbexchange.com/?icao=' + encodeURIComponent(a.hex), target: '_blank', rel: 'noopener noreferrer', text: 'ADS-B Exchange ↗' })]));
    wrap.appendChild(h('p', { class: 'note', text: '실선: 앱이 본 이동 경로 · 점선(흰색): 지금 방향·속도 기준 15분 예상 경로 · 점선(푸른색): 가능하면 OpenSky의 지난 경로' }));
    box.appendChild(wrap);
  }

  /* 선택 시 부가 정보(실패해도 무시): 지난 경로, 출발·도착, 사진 */
  async function getJSON(url, init, ms) {
    var c = new AbortController(), t = setTimeout(function () { c.abort(); }, ms || 7000);
    try {
      var r = await fetch(url, Object.assign({ signal: c.signal }, init || {}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function enrich(hex) {
    var a = ac[hex]; if (!a) return;
    var ex = extra[hex] || (extra[hex] = { tried: {} });
    var again = function () { if (sel === hex) { drawSelected(); renderDetail(); } };
    if (!ex.tried.past) { ex.tried.past = 1;
      getJSON('https://opensky-network.org/api/tracks/all?icao24=' + encodeURIComponent(hex) + '&time=0').then(function (j) {
        var p = (j && j.path || []).filter(function (r) { return r && r[1] != null && r[2] != null; }).map(function (r) { return [r[1], r[2]]; });
        if (p.length > 1) { ex.past = p; again(); }
      }).catch(function () {});
    }
    if (!ex.tried.route && a.callsign) { ex.tried.route = 1;
      getJSON('https://api.adsb.lol/api/0/routeset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planes: [{ callsign: a.callsign, lat: a.lat, lon: a.lon }] }) }).then(function (j) {
        var r = Array.isArray(j) ? j[0] : null; if (!r) return;
        var aps = (r._airports || []).filter(Boolean);
        var code = function (x) { return x.iata || x.icao || ''; };
        var name = function (x) { return (x.location || x.name || '') + (code(x) ? ' (' + code(x) + ')' : ''); };
        if (aps.length >= 2) {
          ex.route = name(aps[0]) + ' → ' + name(aps[aps.length - 1]);
          var o = aps[0], d = aps[aps.length - 1];
          if (typeof o.lat === 'number' && typeof d.lat === 'number') ex.plan = [[o.lat, o.lon], [d.lat, d.lon]];
        } else if (typeof r._airport_codes_iata === 'string' && r._airport_codes_iata.indexOf('-') > 0) {
          ex.route = r._airport_codes_iata.split('-').join(' → ');
        }
        if (ex.route) again();
      }).catch(function () {});
    }
    if (!ex.tried.photo) { ex.tried.photo = 1;
      getJSON('https://api.planespotters.net/pub/photos/hex/' + encodeURIComponent(hex)).then(function (j) {
        var p = j && j.photos && j.photos[0], src = p && p.thumbnail_large && p.thumbnail_large.src;
        if (src && /^https:\/\//.test(src)) { ex.photo = { src: src, by: p.photographer }; again(); }
      }).catch(function () {});
    }
  }

  /* ---------- 조회 루프 ---------- */
  function setStatus(msg, err) { var s = $('status'); s.textContent = msg; s.classList.toggle('err', !!err); s.title = msg; }
  async function poll() {
    if (polling) { if (ctl) ctl.abort(); }
    clearTimeout(pollTimer);
    ctl = new AbortController(); polling = true;
    var mine = ctl;
    setStatus('불러오는 중…');
    try {
      var res = await A.fetchAircraft({ lat: center.lat, lon: center.lon, radiusKm: S.radius, custom: S.custom, prefer: lastProvider, signal: mine.signal });
      lastProvider = res.id; lastOk = res.fetchedAt; lastErr = null;
      apply(res);
      setStatus(res.provider + ' · ' + clock(res.fetchedAt) + ' · ' + Object.keys(ac).length + '대');
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      lastErr = e;
      setStatus(lastOk ? '갱신 실패(마지막 성공 ' + clock(lastOk) + ') – ' + e.message : (e.message || '실패') + ' ' + (e.details ? '(' + e.details.join(', ') + ')' : ''), true);
    } finally {
      if (ctl === mine) { polling = false; schedule(); }
    }
  }
  function schedule() {
    clearTimeout(pollTimer);
    if (document.hidden) return;
    pollTimer = setTimeout(poll, S.refresh * 1000);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearTimeout(pollTimer); if (ctl) ctl.abort(); polling = false; }
    else poll();
  });

  /* ---------- 위치 ---------- */
  function setCenter(c, noFit) {
    center = c; ac = {}; trails.clear(); select(null);
    Object.keys(markers).forEach(function (k) { map.removeLayer(markers[k].m); }); markers = {};
    Object.keys(trailLines).forEach(function (k) { map.removeLayer(trailLines[k]); }); trailLines = {};
    drawCenter(); if (!noFit) fitCenter(); renderList(); poll();
  }
  function locate() {
    if (!navigator.geolocation) { setStatus('이 기기는 위치 기능을 지원하지 않아요.', true); return; }
    setStatus('내 위치 확인 중…');
    navigator.geolocation.getCurrentPosition(function (p) {
      setCenter({ lat: p.coords.latitude, lon: p.coords.longitude, label: '내 위치' });
    }, function (e) {
      setStatus(e && e.code === 1 ? '위치 권한이 꺼져 있어요. 주소로 검색하거나 브라우저 설정에서 허용해 주세요.' : '위치를 확인하지 못했어요.', true);
    }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 });
  }
  async function search(q) {
    var box = $('results'); box.textContent = ''; box.hidden = false;
    var m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180) { box.hidden = true; setCenter({ lat: +m[1], lon: +m[2], label: '좌표 ' + (+m[1]).toFixed(3) + ', ' + (+m[2]).toFixed(3) }); return; }
    box.appendChild(h('li', { class: 'empty', text: '검색 중…' }));
    try {
      var j = await getJSON('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=ko&q=' + encodeURIComponent(q), null, 10000);
      box.textContent = '';
      if (!j.length) { box.appendChild(h('li', { class: 'empty', text: '검색 결과가 없어요.' })); return; }
      j.forEach(function (r) {
        var label = String(r.display_name || '').split(',').slice(0, 3).join(',').trim();
        box.appendChild(h('li', null, [h('button', { type: 'button', text: r.display_name, onclick: function () {
          box.hidden = true; $('q').value = ''; setCenter({ lat: parseFloat(r.lat), lon: parseFloat(r.lon), label: label });
        } })]));
      });
    } catch (e) { box.textContent = ''; box.appendChild(h('li', { class: 'empty', text: '검색에 실패했어요. 잠시 후 다시 시도해 주세요.' })); }
  }

  /* ---------- UI 연결 ---------- */
  $('searchForm').addEventListener('submit', function (e) { e.preventDefault(); var q = $('q').value.trim(); if (q) search(q); });
  document.addEventListener('click', function (e) { if (!$('results').contains(e.target) && e.target !== $('q')) $('results').hidden = true; });
  $('btnLocate').addEventListener('click', locate);
  $('btnRefresh').addEventListener('click', poll);
  $('btnHere').addEventListener('click', function () { var c = map.getCenter(); setCenter({ lat: c.lat, lon: c.lng, label: '지도 중심 ' + c.lat.toFixed(2) + ', ' + c.lng.toFixed(2) }, true); });
  function refreshHomeBtn() { $('btnHome').disabled = !home; }
  $('btnHome').addEventListener('click', function () { if (home) setCenter(home); });
  $('btnSaveHome').addEventListener('click', function () { home = { lat: center.lat, lon: center.lon, label: center.label.replace(/^기준: /, '') }; store('sw.home', home); refreshHomeBtn(); setStatus('이 위치를 주소지로 저장했어요.'); });
  $('btnClearHome').addEventListener('click', function () { home = null; try { localStorage.removeItem('sw.home'); } catch (e) {} refreshHomeBtn(); setStatus('저장한 주소지를 삭제했어요.'); });
  $('handle').addEventListener('click', function () { $('panel').classList.toggle('big'); });
  $('btnSettings').addEventListener('click', function () {
    $('setRadius').value = String(S.radius); $('setRefresh').value = String(S.refresh); $('setUnit').value = S.unit; $('setTile').value = S.tile;
    $('setTrails').checked = S.trails; $('setHideGround').checked = S.hideGround; $('setCustom').value = S.custom || '';
    var d = $('settings'); if (d.showModal) d.showModal(); else d.setAttribute('open', '');
  });
  function legend() {
    var box = $('legend'); box.textContent = '';
    A.altBands(S.unit).forEach(function (b) { box.appendChild(h('div', null, [h('i', { style: 'background:' + b[1] }), b[0]])); });
  }
  function changed(k, v, redo) {
    S[k] = v; store('sw.settings', S);
    if (k === 'tile') applyTile();
    if (k === 'radius') { drawCenter(); fitCenter(); }
    if (k === 'unit') { legend(); drawCenter(); }
    if (k === 'trails') { if (!v) { Object.keys(trailLines).forEach(function (h2) { map.removeLayer(trailLines[h2]); }); trailLines = {}; } else drawTrails(); }
    if (redo === 'poll') { ac = {}; poll(); } else if (redo === 'render') { renderList(); if (sel) renderDetail(); }
    if (k === 'refresh') schedule();
  }
  $('setRadius').addEventListener('change', function (e) { changed('radius', +e.target.value, 'poll'); });
  $('setRefresh').addEventListener('change', function (e) { changed('refresh', +e.target.value); });
  $('setUnit').addEventListener('change', function (e) { changed('unit', e.target.value, 'render'); });
  $('setTile').addEventListener('change', function (e) { changed('tile', e.target.value); });
  $('setTrails').addEventListener('change', function (e) { changed('trails', e.target.checked); });
  $('setHideGround').addEventListener('change', function (e) { changed('hideGround', e.target.checked, 'poll'); });
  $('setCustom').addEventListener('change', function (e) { changed('custom', e.target.value.trim(), 'poll'); });

  /* 설치 버튼 */
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; $('btnInstall').hidden = false; });
  $('btnInstall').addEventListener('click', async function () { if (!deferred) return; deferred.prompt(); try { await deferred.userChoice; } catch (e) {} deferred = null; $('btnInstall').hidden = true; });
  window.addEventListener('appinstalled', function () { $('btnInstall').hidden = true; });
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(function () {});

  /* ---------- 시작 ---------- */
  applyTile(); legend(); refreshHomeBtn(); drawCenter(); fitCenter(); renderList();
  var started = false;
  function start() { if (started) return; started = true; poll(); }
  // 이미 위치 권한을 허용했다면 자동으로 현재 위치를 사용 (권한 팝업을 자동으로 띄우지 않음)
  if (navigator.permissions && navigator.permissions.query && navigator.geolocation) {
    navigator.permissions.query({ name: 'geolocation' }).then(function (p) {
      if (p.state === 'granted') { started = true; locate(); } else start();
    }).catch(start);
  } else start();
})();
