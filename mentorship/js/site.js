// Page motion for the home page: the top bar, the header turning solid, sections fading in, the hero
// numbers counting up, the scroll film and the sticky "Apply" dock on phones.
(function(){
  const C = window.SUPERIOR || {};
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clamp = (v,a,b)=>Math.max(a,Math.min(b,v)), ease = x=>{ x = clamp(x,0,1); return x*x*(3-2*x); };
  const money = n => '$' + Math.round(n).toLocaleString('en-US');

  const bar = document.getElementById('announce');
  if (bar && C.announcement){ bar.textContent = C.announcement + ' '; const a = document.createElement('a'); a.href = 'apply.html'; a.textContent = 'Apply now →'; a.dataset.cta = 'bar'; bar.append(a); bar.hidden = false; }
  const yr = document.getElementById('yr'); if (yr) yr.textContent = new Date().getFullYear();

  // Header and dock.
  const top = document.getElementById('top'), dock = document.getElementById('dock'), final = document.querySelector('.final');
  function onScroll(){
    if (top) top.classList.toggle('solid', scrollY > 10);
    if (dock){
      const pastHero = scrollY > innerHeight*0.8;
      const atEnd = final && final.getBoundingClientRect().top < innerHeight;
      dock.classList.toggle('on', pastHero && !atEnd);
    }
  }
  addEventListener('scroll', onScroll, {passive:true}); onScroll();

  // Fade sections in as they arrive.
  const rv = document.querySelectorAll('.rv');
  if (reduce || !('IntersectionObserver' in window)) rv.forEach(el=>el.classList.add('in'));
  else {
    const io = new IntersectionObserver(es=>es.forEach(e=>{ if (e.isIntersecting){ e.target.classList.add('in'); io.unobserve(e.target); } }), {rootMargin:'0px 0px -8% 0px'});
    rv.forEach(el=>io.observe(el));
  }

  // Hero numbers count up once.
  if (!reduce) document.querySelectorAll('[data-count]').forEach(el=>{
    const to = +el.dataset.count, t0 = performance.now() + 500, dur = 1800;
    el.textContent = money(0);
    (function tick(now){ const u = ease((now - t0)/dur); el.textContent = money(to*u); if (u < 1) requestAnimationFrame(tick); })(t0);
  });

  // The film: maps the scroll position through the pinned section to a time t (0..6, one unit per scene) and
  // draws that moment. The current scene pushes in towards the camera and dissolves into the next, its words
  // rise and fade, and the strip along the bottom reads out the chapter.
  const film = document.getElementById('build');
  if (!film || reduce) return;
  const scenes = [...film.querySelectorAll('.scene')], copies = [...film.querySelectorAll('.copy')], N = scenes.length;
  const names = ['Ground','First buy','Team','Warehouse','Scale','You'];
  const chap = document.getElementById('hChap'), stage = document.getElementById('hStage'), hint = document.getElementById('filmHint');
  const track = document.getElementById('hTrack'), tbar = track.querySelector('i'), dots = [...track.querySelectorAll('span')], big = film.querySelector('[data-film-count]');
  let ticking = false;
  function draw(){
    ticking = false;
    const r = film.getBoundingClientRect(), span = film.offsetHeight - innerHeight;
    if (r.bottom < -100 || r.top > innerHeight + 100) return;
    const p = clamp(-r.top/span, 0, 1), t = p*(N - 0.001);
    scenes.forEach((el, i)=>{
      const local = t - i;
      let o, s;
      if (local < -0.35){ o = 0; s = 0.92; }
      else if (local < 0){ const u = ease((local + 0.35)/0.35); o = u; s = 0.92 + 0.08*u; }
      else { o = 1 - ease((local - 0.72)/0.28); s = 1 + 0.32*ease(local); }
      if (i===0) s = 1 + 0.12*ease(local);
      if (i===N-1 && local >= 0) o = 1;
      el.style.opacity = o.toFixed(3);
      if (el.classList.contains('s-proof')){
        const card = el.querySelector('.card'), u = ease(local + 0.3);
        card.style.transform = innerWidth <= 760 ? 'scale(' + (0.86 + 0.14*u).toFixed(3) + ')'
          : 'translateY(-50%) perspective(1400px) rotateY(' + (-22*(1-u)).toFixed(2) + 'deg) rotateX(' + (6*(1-u)).toFixed(2) + 'deg) scale(' + (0.86 + 0.14*u + 0.06*ease(local - 0.4)).toFixed(3) + ')';
      } else el.style.transform = 'scale(' + s.toFixed(4) + ')';
    });
    copies.forEach((el, i)=>{
      const local = t - i, last = i===N-1;
      const inn = ease((local - 0.08)/0.22), out = last ? 0 : ease((local - 0.68)/0.2);
      el.style.opacity = (inn*(1 - out)).toFixed(3);
      el.style.transform = 'translateY(' + ((1 - inn)*40 - out*40).toFixed(1) + 'px)';
      el.style.pointerEvents = inn*(1 - out) > 0.5 ? 'auto' : 'none';
    });
    const i = Math.min(N - 1, Math.floor(t));
    chap.textContent = String(i + 1).padStart(2,'0') + ' / ' + String(N).padStart(2,'0');
    stage.textContent = names[i];
    dots.forEach((d, k)=>d.classList.toggle('on', k <= i));
    tbar.style.width = (clamp(t/(N - 1), 0, 1)*100*(N - 1)/N + 100/(2*N)) + '%';
    if (big){ const v = +big.dataset.filmCount*ease((t - 4.1)/0.6); big.textContent = v >= 1e6 || +big.dataset.filmCount >= 1e6 ? '$' + (v/1e6).toFixed(1) + 'M' : money(v); }
    hint.style.opacity = p > 0.02 ? 0 : 1;
  }
  const req = ()=>{ if (!ticking){ ticking = true; requestAnimationFrame(draw); } };
  addEventListener('scroll', req, {passive:true}); addEventListener('resize', req);
  draw();
})();
