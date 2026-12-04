// Reach section: an illustrative 3D globe (globe.gl from jsDelivr, loaded only when the section comes near).
// Orders "land" at major US cities and arcs ship out from the warehouse in Hackettstown, NJ. It uses no shop
// data: the cities are a fixed list and the timing is random. The caption on the page says so.
(function(){
  const box = document.getElementById('globe'); if (!box) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const HOME = {lat:40.853, lng:-74.829, name:'Hackettstown, NJ'};
  // [lat, lng, weight] — big metros come up more often.
  const CITIES = [[40.71,-74.01,9],[34.05,-118.24,9],[41.88,-87.63,7],[29.76,-95.37,7],[33.45,-112.07,5],[39.95,-75.17,5],
    [29.42,-98.49,4],[32.72,-117.16,4],[32.78,-96.8,6],[30.27,-97.74,4],[30.33,-81.66,3],[37.34,-121.89,3],[39.96,-83,3],
    [35.23,-80.84,4],[39.77,-86.16,3],[37.77,-122.42,4],[47.61,-122.33,4],[39.74,-104.99,4],[38.91,-77.04,5],[42.36,-71.06,5],
    [36.16,-86.78,3],[35.47,-97.52,2],[36.17,-115.14,3],[45.52,-122.68,3],[35.15,-90.05,2],[38.25,-85.76,2],[43.04,-87.91,2],
    [35.08,-106.65,2],[32.22,-110.97,2],[36.74,-119.79,2],[38.58,-121.49,2],[33.75,-84.39,6],[25.76,-80.19,6],[27.95,-82.46,4],
    [28.54,-81.38,4],[44.98,-93.27,3],[39.1,-94.58,3],[38.63,-90.2,3],[41.5,-81.69,3],[40.44,-79.99,3],[42.33,-83.05,4],
    [29.95,-90.07,2],[35.78,-78.64,3],[36.85,-75.98,2],[40.76,-111.89,2],[43.62,-116.2,1],[42.89,-78.88,2],[43.16,-77.61,1],
    [41.82,-71.41,1],[41.76,-72.68,1],[33.52,-86.8,2],[32.3,-90.18,1],[34.75,-92.29,1],[37.69,-97.34,1],[41.26,-95.93,1],
    [46.88,-96.79,1],[61.22,-149.9,1],[21.31,-157.86,1],[32.08,-81.09,1],[34,-81.03,1],[37.54,-77.44,2],[39.29,-76.61,3]];
  const bag = []; CITIES.forEach(c=>{ for (let i=0;i<c[2];i++) bag.push(c); });
  const pick = () => { const c = bag[Math.floor(Math.random()*bag.length)]; return {lat:c[0]+(Math.random()-.5)*.6, lng:c[1]+(Math.random()-.5)*.6}; };

  const load = src => new Promise((ok, no)=>{ const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = ()=>no(new Error('load')); document.head.appendChild(s); });
  function webgl(){ try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch(e){ return false; } }
  function off(){ box.classList.add('off'); box.textContent = 'Orders ship from Hackettstown, NJ across the US.'; }

  let started = false;
  async function start(){
    if (started) return; started = true;
    if (!webgl()){ off(); return; }
    try { await load('https://cdn.jsdelivr.net/npm/globe.gl@2.45.3/dist/globe.gl.min.js'); } catch(e){ off(); return; }
    const pts = [], arcs = [], rings = [];
    const g = window.Globe()(box)
      .width(box.clientWidth).height(box.clientHeight).backgroundColor('rgba(0,0,0,0)')
      .globeImageUrl('https://cdn.jsdelivr.net/npm/three-globe@2.45.6/example/img/earth-night.jpg')
      .atmosphereColor('#C9F27A').atmosphereAltitude(0.14)
      .pointLat('lat').pointLng('lng').pointColor(()=>'#C9F27A').pointRadius(0.16).pointAltitude(0.01)
      .arcStartLat(()=>HOME.lat).arcStartLng(()=>HOME.lng).arcEndLat('lat').arcEndLng('lng')
      .arcColor(()=>['rgba(255,184,77,0.95)','rgba(201,242,122,0.9)']).arcStroke(0.32).arcAltitudeAutoScale(0.35)
      .arcDashLength(0.4).arcDashGap(1.4).arcDashInitialGap(()=>Math.random()).arcDashAnimateTime(reduce ? 0 : 2400)
      .ringLat('lat').ringLng('lng').ringColor(()=>t=>'rgba(201,242,122,'+(1-t)+')').ringMaxRadius(2.6).ringPropagationSpeed(2.2).ringRepeatPeriod(900)
      .labelsData([HOME]).labelLat('lat').labelLng('lng').labelText('name').labelSize(1).labelDotRadius(0.4).labelColor(()=>'#F3F2EE').labelResolution(2)
      .pointOfView({lat:36, lng:-95, altitude:1.15});
    try { const c = g.controls(); c.enableZoom = false; c.autoRotate = false; } catch(e){}
    // Drift slowly east and west over the US so it never sits still but stays in frame.
    let east = true;
    if (!reduce) setInterval(()=>{ east = !east; if (!document.hidden) g.pointOfView({lat:east ? 37 : 35, lng:east ? -88 : -102, altitude:1.15}, 24000); }, 25000);
    const paint = () => { g.pointsData(pts.slice()); g.arcsData(arcs.slice()); g.ringsData(rings.slice()); };
    // Start with the map already busy, then add an order every second or so.
    for (let i=0;i<70;i++){ const p = pick(); pts.push(p); if (i%2) arcs.push(p); }
    paint();
    const resize = () => { if (box.clientWidth) g.width(box.clientWidth).height(box.clientHeight); };
    addEventListener('resize', resize);
    if (reduce) return;
    let visible = true;
    new IntersectionObserver(es=>{ visible = es[0].isIntersecting; visible ? g.resumeAnimation() : g.pauseAnimation(); }).observe(box);
    setInterval(()=>{
      if (!visible || document.hidden) return;
      const p = pick(); p.at = Date.now();
      pts.push(p); rings.push(p); if (pts.length > 160) pts.shift();
      if (Math.random() < .6){ arcs.push(pick()); if (arcs.length > 60) arcs.shift(); }
      while (rings.length && Date.now() - rings[0].at > 3500) rings.shift();
      paint();
    }, 1100);
  }
  if ('IntersectionObserver' in window){
    const io = new IntersectionObserver(es=>{ if (es[0].isIntersecting){ io.disconnect(); start(); } }, {rootMargin:'400px 0px'});
    io.observe(box);
  } else start();
})();
