// The order map: where our TikTok orders went over the last 30 days, from Stockroom's public_order_map (area
// totals only: the first 3 digits of the ZIP and the state). The section stays hidden unless the owner has
// switched the map on and there are orders to show. The globe (globe.gl, the same library as Stockroom's TV
// map) loads only when the section comes near the screen; arcs fly from the warehouse to each area.
(function(){
  const C = window.SUPERIOR || {}, sec = document.getElementById('map');
  if (!sec || !C.supabaseUrl || !C.supabaseAnonKey || !C.formKey) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const HOME = Array.isArray(C.warehouse) ? {lat:C.warehouse[0], lng:C.warehouse[1]} : {lat:40.85, lng:-74.83};   // Hackettstown, NJ
  const fmt = n => Math.round(n).toLocaleString('en-US');
  const ABBR = {AL:'Alabama',AK:'Alaska',AZ:'Arizona',AR:'Arkansas',CA:'California',CO:'Colorado',CT:'Connecticut',DE:'Delaware',DC:'Washington, D.C.',FL:'Florida',GA:'Georgia',HI:'Hawaii',ID:'Idaho',IL:'Illinois',IN:'Indiana',IA:'Iowa',KS:'Kansas',KY:'Kentucky',LA:'Louisiana',ME:'Maine',MD:'Maryland',MA:'Massachusetts',MI:'Michigan',MN:'Minnesota',MS:'Mississippi',MO:'Missouri',MT:'Montana',NE:'Nebraska',NV:'Nevada',NH:'New Hampshire',NJ:'New Jersey',NM:'New Mexico',NY:'New York',NC:'North Carolina',ND:'North Dakota',OH:'Ohio',OK:'Oklahoma',OR:'Oregon',PA:'Pennsylvania',RI:'Rhode Island',SC:'South Carolina',SD:'South Dakota',TN:'Tennessee',TX:'Texas',UT:'Utah',VT:'Vermont',VA:'Virginia',WA:'Washington',WV:'West Virginia',WI:'Wisconsin',WY:'Wyoming',PR:'Puerto Rico'};
  const stateName = s => { s = String(s || '').trim(); return ABBR[s.toUpperCase()] || s; };

  function whereIs(a){
    const G = window.STOCKROOM_GEO || {z3:{}, st:{}, names:{}};
    const p = a.z && G.z3[a.z];
    if (p) return {lat:p[0], lng:p[1]};
    const ab = String(a.s || '').length === 2 ? String(a.s).toUpperCase() : G.names[String(a.s || '').toLowerCase()];
    const q = ab && G.st[ab];
    return q ? {lat:q[0], lng:q[1]} : null;
  }

  async function load(){
    try {
      const r = await fetch(C.supabaseUrl.replace(/\/$/, '') + '/rest/v1/rpc/public_order_map', {method:'POST',
        headers:{'Content-Type':'application/json', apikey:C.supabaseAnonKey, Authorization:'Bearer ' + C.supabaseAnonKey}, body:JSON.stringify({form_key:C.formKey})});
      if (!r.ok) return null;
      const m = await r.json();
      return m && Number(m.orders) > 0 && Array.isArray(m.areas) ? m : null;
    } catch(e){ return null; }
  }

  function side(m){
    document.getElementById('mOrders').textContent = fmt(m.orders);
    document.getElementById('mStates').textContent = fmt(m.states);
    const by = new Map();
    m.areas.forEach(a => { const k = stateName(a.s) || 'Other'; by.set(k, (by.get(k) || 0) + Number(a.n)); });
    const top = [...by.entries()].filter(([k]) => k !== 'Other').sort((a, b) => b[1] - a[1]).slice(0, 5), max = top.length ? top[0][1] : 1;
    const ol = document.getElementById('mTop');
    top.forEach(([k, n]) => {
      const li = document.createElement('li'), name = document.createElement('span'), v = document.createElement('b'), bar = document.createElement('i');
      name.textContent = k; v.textContent = fmt(n); bar.style.setProperty('--w', Math.max(4, n / max * 100) + '%');
      li.append(name, v, bar); ol.append(li);
    });
    if (m.updated){
      const mins = Math.max(1, Math.round((Date.now() - Date.parse(m.updated)) / 60000));
      document.getElementById('mNote').textContent = 'Updated ' + (mins < 90 ? mins + ' min' + (mins === 1 ? '' : 's') : Math.round(mins / 60) + ' hours') + ' ago from Stockroom. Areas only: never names or addresses.';
    }
  }

  function script(src){ return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.append(s); }); }

  async function globe(m){
    const box = document.getElementById('globe');
    try {
      if (!window.Globe) await script('https://cdn.jsdelivr.net/npm/globe.gl@2.45.3/dist/globe.gl.min.js');
    } catch(e){ box.querySelector('.gload').textContent = 'The map could not load.'; return; }
    const pts = [];
    m.areas.forEach(a => { const g = whereIs(a); if (g) pts.push({lat:g.lat, lng:g.lng, n:Number(a.n)}); });
    if (!pts.length){ box.querySelector('.gload').textContent = ''; return; }
    const max = Math.max(...pts.map(p => p.n)), lg = n => Math.log(1 + n) / Math.log(1 + max);
    const arcs = pts.slice(0, reduce ? 60 : 160).map((p, i) => ({s:HOME, e:p, w:lg(p.n), i}));
    let g;
    try {
      g = window.Globe({animateIn:!reduce})(box)
        .backgroundColor('rgba(0,0,0,0)')
        .globeImageUrl('https://cdn.jsdelivr.net/npm/three-globe@2.45.6/example/img/earth-night.jpg')
        .showAtmosphere(true).atmosphereColor('#C9F27A').atmosphereAltitude(0.17)
        .pointsData(pts).pointLat('lat').pointLng('lng').pointColor(() => '#C9F27A').pointAltitude(p => 0.006 + 0.1 * lg(p.n)).pointRadius(p => 0.12 + 0.3 * lg(p.n)).pointsMerge(true)
        .arcsData(arcs).arcStartLat(a => a.s.lat).arcStartLng(a => a.s.lng).arcEndLat(a => a.e.lat).arcEndLng(a => a.e.lng)
        .arcColor(() => ['rgba(201,242,122,0.9)', 'rgba(142,227,181,0.25)']).arcStroke(a => 0.25 + 0.6 * a.w).arcAltitudeAutoScale(0.42)
        .arcDashLength(reduce ? 1 : 0.4).arcDashGap(reduce ? 0 : 1.6).arcDashInitialGap(a => (a.i % 20) / 10).arcDashAnimateTime(reduce ? 0 : 2600)
        .ringsData([HOME]).ringColor(() => t => 'rgba(201,242,122,' + (1 - t) + ')').ringMaxRadius(4).ringPropagationSpeed(2).ringRepeatPeriod(reduce ? 0 : 1100);
    } catch(e){ box.querySelector('.gload').textContent = 'The map needs a browser with 3D graphics turned on.'; return; }
    const gl = box.querySelector('.gload'); if (gl) gl.remove();
    g.pointOfView({lat:37.5, lng:-95, altitude:reduce ? 1.4 : 2.1}, 0);
    if (!reduce) setTimeout(() => g.pointOfView({lat:37.5, lng:-93, altitude:1.4}, 2400), 300);
    const ctl = g.controls();
    ctl.enableZoom = false; ctl.autoRotate = !reduce; ctl.autoRotateSpeed = 0.35;
    if (matchMedia('(pointer:coarse)').matches) ctl.enableRotate = false;
    const fit = () => { g.width(box.clientWidth); g.height(box.clientHeight); };
    fit(); new ResizeObserver(fit).observe(box);
    // Stop drawing while the map is off screen.
    new IntersectionObserver(es => es.forEach(e => { e.isIntersecting ? g.resumeAnimation() : g.pauseAnimation(); })).observe(box);
  }

  load().then(m => {
    if (!m) return;
    sec.hidden = false;
    side(m);
    sec.querySelectorAll('.rv').forEach(el => el.classList.add('in'));
    const start = () => globe(m);
    if (!('IntersectionObserver' in window)) return start();
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)){ io.disconnect(); start(); } }, {rootMargin:'600px 0px'});
    io.observe(sec);
  });
})();
