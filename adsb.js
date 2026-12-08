/* adsb.js - ADS-B 데이터 조회(공급자 폴백), 정규화, 지리 계산, 단위 변환, 항적 저장 (UI와 분리) */
(function (root) {
  'use strict';

  var KM_PER_NM = 1.852;
  var R_EARTH = 6371.0088;

  function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; }
  function rad(d) { return d * Math.PI / 180; }
  function deg(r) { return r * 180 / Math.PI; }
  function round2(v) { return Math.round(v * 100) / 100; }

  /* ---------- 데이터 정규화 ---------- */
  // readsb/ADSBexchange v2 형식 (adsb.lol, airplanes.live, adsb.fi 공통)
  function normalizeReadsb(json) {
    var arr = (json && (json.ac || json.aircraft)) || [];
    var out = [];
    arr.forEach(function (a) {
      var lat = num(a.lat), lon = num(a.lon);
      if (lat == null || lon == null) return;            // 위치 없는 항목은 제외
      var onGround = a.alt_baro === 'ground';
      var alt = onGround ? 0 : num(a.alt_baro);
      if (alt == null && !onGround) alt = num(a.alt_geom);
      var track = num(a.track);
      if (track == null) track = num(a.true_heading);
      if (track == null) track = num(a.mag_heading);
      var rate = num(a.baro_rate);
      if (rate == null) rate = num(a.geom_rate);
      var seen = num(a.seen_pos);
      if (seen == null) seen = num(a.seen) || 0;
      out.push({
        hex: String(a.hex || '').toLowerCase(),
        callsign: String(a.flight || '').trim(),
        reg: a.r || '', type: a.t || '', desc: a.desc || '', op: a.ownOp || '',
        altFt: alt, onGround: onGround, gsKt: num(a.gs), track: track, vrFpm: rate,
        squawk: a.squawk || '', emergency: (a.emergency && a.emergency !== 'none') ? a.emergency : '',
        category: a.category || '', lat: lat, lon: lon, age: seen, mil: !!((a.dbFlags || 0) & 1)
      });
    });
    return out;
  }

  // OpenSky states/all 형식
  function normalizeOpenSky(json) {
    var rows = (json && json.states) || [];
    var out = [];
    rows.forEach(function (s) {
      var lon = num(s[5]), lat = num(s[6]);
      if (lat == null || lon == null) return;
      var altM = num(s[13]); if (altM == null) altM = num(s[7]);
      var v = num(s[9]), vr = num(s[11]);
      var tp = num(s[3]), now = num(json.time);
      out.push({
        hex: String(s[0] || '').toLowerCase(), callsign: String(s[1] || '').trim(),
        reg: '', type: '', desc: '', op: s[2] || '',
        altFt: s[8] ? 0 : (altM == null ? null : altM * 3.28084), onGround: !!s[8],
        gsKt: v == null ? null : v * 1.94384, track: num(s[10]), vrFpm: vr == null ? null : vr * 196.85,
        squawk: s[14] || '', emergency: '', category: '', lat: lat, lon: lon,
        age: (tp != null && now != null) ? Math.max(0, now - tp) : 0, mil: false
      });
    });
    return out;
  }

  /* ---------- 공급자 ---------- */
  var PROVIDERS = [
    { id: 'adsb.lol', name: 'adsb.lol', kind: 'readsb',
      url: function (c) { return 'https://api.adsb.lol/v2/lat/' + c.lat + '/lon/' + c.lon + '/dist/' + c.nm; } },
    { id: 'airplanes.live', name: 'airplanes.live', kind: 'readsb',
      url: function (c) { return 'https://api.airplanes.live/v2/point/' + c.lat + '/' + c.lon + '/' + c.nm; } },
    { id: 'adsb.fi', name: 'adsb.fi', kind: 'readsb',
      url: function (c) { return 'https://opendata.adsb.fi/api/v2/lat/' + c.lat + '/lon/' + c.lon + '/dist/' + c.nm; } },
    { id: 'opensky', name: 'OpenSky', kind: 'opensky',
      url: function (c) {
        var dLat = c.km / 111, dLon = c.km / (111 * Math.max(0.1, Math.cos(rad(c.lat))));
        return 'https://opensky-network.org/api/states/all?lamin=' + (c.lat - dLat).toFixed(3) + '&lomin=' + (c.lon - dLon).toFixed(3) +
          '&lamax=' + (c.lat + dLat).toFixed(3) + '&lomax=' + (c.lon + dLon).toFixed(3);
      } }
  ];

  function fillTemplate(t, c) {
    return t.replace(/\{lat\}/g, c.lat).replace(/\{lon\}/g, c.lon).replace(/\{nm\}/g, c.nm).replace(/\{km\}/g, Math.round(c.km));
  }

  /*
   * o: { lat, lon, radiusKm, custom, prefer, signal, fetchImpl, timeoutMs }
   * 개인정보 보호를 위해 서버로 보내는 좌표는 소수 둘째 자리(약 1 km)로 줄인다.
   */
  async function fetchAircraft(o) {
    var f = o.fetchImpl || root.fetch.bind(root);
    var km = o.radiusKm + 2;
    var c = { lat: round2(o.lat), lon: round2(o.lon), km: km, nm: Math.min(250, Math.ceil(km / KM_PER_NM)) };
    var list = [];
    if (o.custom && /^https?:\/\//i.test(o.custom)) {
      list.push({ id: 'custom', name: '사용자 지정', kind: 'auto', url: function (cc) { return fillTemplate(o.custom, cc); } });
    }
    var rest = PROVIDERS.slice();
    if (o.prefer) {
      rest.sort(function (a, b) { return (a.id === o.prefer ? -1 : 0) - (b.id === o.prefer ? -1 : 0); });
    }
    list = list.concat(rest);

    var errors = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, o.timeoutMs || 8000);
      var onAbort = function () { ctl.abort(); };
      if (o.signal) o.signal.addEventListener('abort', onAbort);
      try {
        var res = await f(p.url(c), { signal: ctl.signal, cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var json = await res.json();
        var ac = (p.kind === 'opensky' || (p.kind === 'auto' && json && json.states)) ? normalizeOpenSky(json) : normalizeReadsb(json);
        return { id: p.id, provider: p.name, aircraft: ac, fetchedAt: Date.now() };
      } catch (e) {
        if (o.signal && o.signal.aborted) { var ae = new Error('aborted'); ae.name = 'AbortError'; throw ae; }
        errors.push(p.name + ': ' + (e && e.name === 'AbortError' ? '시간 초과' : (e && e.message) || '실패'));
      } finally {
        clearTimeout(timer);
        if (o.signal) o.signal.removeEventListener('abort', onAbort);
      }
    }
    var err = new Error('모든 데이터 서버에 연결하지 못했어요.');
    err.details = errors;
    throw err;
  }

  /* ---------- 지리 계산 ---------- */
  function distKm(lat1, lon1, lat2, lon2) {
    var dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function bearing(lat1, lon1, lat2, lon2) {
    var y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
    var x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  function destPoint(lat, lon, brg, km) {
    var d = km / R_EARTH, b = rad(brg), la = rad(lat), lo = rad(lon);
    var la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    var lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return [deg(la2), ((deg(lo2) + 540) % 360) - 180];
  }
  var COMPASS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
  function compassKo(b) { return COMPASS[Math.round((((b % 360) + 360) % 360) / 45) % 8]; }

  // 마지막 관측 이후 dtSec초가 지난 위치를 속도·방향으로 추정
  function projectPos(ac, dtSec) {
    if (ac.gsKt == null || ac.track == null || ac.onGround || ac.gsKt < 30 || !(dtSec > 0)) return [ac.lat, ac.lon];
    return destPoint(ac.lat, ac.lon, ac.track, ac.gsKt * KM_PER_NM * dtSec / 3600);
  }
  // 현재 방향·속도로 계속 날아갈 때의 예상 경로
  function predictPath(ac, fromPos, minutes, steps) {
    if (ac.gsKt == null || ac.track == null || ac.onGround || ac.gsKt < 30) return [];
    var pts = [fromPos];
    var stepKm = ac.gsKt * KM_PER_NM * (minutes / 60) / steps;
    for (var i = 1; i <= steps; i++) pts.push(destPoint(fromPos[0], fromPos[1], ac.track, stepKm * i));
    return pts;
  }

  /* ---------- 단위·표시 ---------- */
  function thousands(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function fmtAlt(ft, unit, onGround) {
    if (onGround) return '지상';
    if (ft == null) return '–';
    return unit === 'aviation' ? thousands(ft) + ' ft' : thousands(ft * 0.3048) + ' m';
  }
  function fmtSpeed(kt, unit) {
    if (kt == null) return '–';
    return unit === 'aviation' ? Math.round(kt) + ' kt' : Math.round(kt * KM_PER_NM) + ' km/h';
  }
  function fmtRate(fpm, unit) {
    if (fpm == null) return '–';
    if (Math.abs(fpm) < 64) return '수평 비행';
    var up = fpm > 0 ? '▲ ' : '▼ ';
    return up + (unit === 'aviation' ? thousands(Math.abs(fpm)) + ' ft/min' : (Math.abs(fpm) * 0.00508).toFixed(1) + ' m/s');
  }
  function fmtDist(km, unit) {
    if (km == null) return '–';
    if (unit === 'aviation') { var nm = km / KM_PER_NM; return (nm < 10 ? nm.toFixed(1) : Math.round(nm)) + ' nm'; }
    return (km < 10 ? km.toFixed(1) : Math.round(km)) + ' km';
  }
  function altColor(ft, onGround) {
    if (onGround || ft == null) return '#9ca3af';
    if (ft < 3000) return '#f59e0b';
    if (ft < 10000) return '#22c55e';
    if (ft < 25000) return '#06b6d4';
    return '#6366f1';
  }
  function altBands(unit) {
    return unit === 'aviation'
      ? [['지상', '#9ca3af'], ['~3,000 ft', '#f59e0b'], ['~10,000 ft', '#22c55e'], ['~25,000 ft', '#06b6d4'], ['25,000 ft+', '#6366f1']]
      : [['지상', '#9ca3af'], ['~0.9 km', '#f59e0b'], ['~3 km', '#22c55e'], ['~7.6 km', '#06b6d4'], ['7.6 km+', '#6366f1']];
  }
  var CATEGORY = {
    A1: '경항공기(약 7t 미만)', A2: '소형기(약 7~34t)', A3: '대형기(약 34~136t)', A4: '대형기(B757급)', A5: '초대형기(136t 초과)',
    A6: '고성능기', A7: '회전익(헬리콥터)', B1: '글라이더', B2: '경량 비행체', B3: '낙하산', B4: '초경량', B6: '무인기', B7: '우주선',
    C1: '지상 긴급차량', C2: '지상 서비스차량'
  };
  function categoryKo(c) { return CATEGORY[c] || ''; }
  var SQUAWK = { '7500': '하이재킹 코드(7500)', '7600': '무선 통신 두절(7600)', '7700': '비상 선언(7700)' };
  function squawkAlert(code) { return SQUAWK[code] || ''; }

  /* ---------- 항적 저장 ---------- */
  function TrailStore(maxPts, ttlMs) {
    this.m = new Map(); this.max = maxPts || 120; this.ttl = ttlMs || 300000;
  }
  TrailStore.prototype.update = function (list, now) {
    var self = this;
    list.forEach(function (ac) {
      var t = self.m.get(ac.hex);
      if (!t) { t = { pts: [], last: now }; self.m.set(ac.hex, t); }
      var lp = t.pts[t.pts.length - 1];
      if (!lp || distKm(lp[0], lp[1], ac.lat, ac.lon) > 0.03) {
        t.pts.push([ac.lat, ac.lon, now, ac.altFt]);
        if (t.pts.length > self.max) t.pts.shift();
      }
      t.last = now;
    });
    self.m.forEach(function (t, hex) { if (now - t.last > self.ttl) self.m.delete(hex); });
  };
  TrailStore.prototype.get = function (hex) { var t = this.m.get(hex); return t ? t.pts : []; };
  TrailStore.prototype.clear = function () { this.m.clear(); };

  var API = {
    KM_PER_NM: KM_PER_NM, PROVIDERS: PROVIDERS, normalizeReadsb: normalizeReadsb, normalizeOpenSky: normalizeOpenSky,
    fetchAircraft: fetchAircraft, distKm: distKm, bearing: bearing, destPoint: destPoint, compassKo: compassKo,
    projectPos: projectPos, predictPath: predictPath, fmtAlt: fmtAlt, fmtSpeed: fmtSpeed, fmtRate: fmtRate, fmtDist: fmtDist,
    altColor: altColor, altBands: altBands, categoryKo: categoryKo, squawkAlert: squawkAlert, TrailStore: TrailStore
  };
  root.ADSB = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
