// Page motion for v2.html: sections fading in, the best-day number counting up, the story phone that changes
// picture as each chapter scrolls past, and the Apply dock on phones.
(function(){
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const yr = document.getElementById('yr'); if (yr) yr.textContent = new Date().getFullYear();

  // Fade in.
  const rv = document.querySelectorAll('.rv');
  if (reduce || !('IntersectionObserver' in window)) rv.forEach(el=>el.classList.add('in'));
  else {
    const io = new IntersectionObserver(es=>es.forEach(e=>{ if (e.isIntersecting){ e.target.classList.add('in'); io.unobserve(e.target); } }), {rootMargin:'0px 0px -8% 0px'});
    rv.forEach(el=>io.observe(el));
  }

  // Count up.
  if (!reduce) document.querySelectorAll('[data-count]').forEach(el=>{
    const to = +el.dataset.count, t0 = performance.now() + 600, dur = 1800;
    const ease = x => { x = Math.max(0, Math.min(1, x)); return 1 - Math.pow(1 - x, 3); };
    (function tick(now){ const u = ease((now - t0)/dur); el.textContent = '$' + Math.round(to*u).toLocaleString('en-US'); if (u < 1) requestAnimationFrame(tick); })(t0);
  });

  // Story: whichever chapter is nearest the middle of the screen is "on", and the phone shows its picture.
  const steps = [...document.querySelectorAll('.tell .step')], pics = [...document.querySelectorAll('.phone img')];
  const names = ['Ground','The first buy','The team','The warehouse','Scale','Your shop'];
  const capT = document.getElementById('capT'), capN = document.getElementById('capN'), capBar = document.getElementById('capBar');
  let cur = -1;
  function story(){
    if (!steps.length) return;
    const mid = innerHeight/2; let best = 0, bd = Infinity;
    steps.forEach((s, i)=>{ const r = s.getBoundingClientRect(), d = Math.abs((r.top + r.bottom)/2 - mid); if (d < bd){ bd = d; best = i; } });
    if (best === cur) return; cur = best;
    steps.forEach((s, i)=>s.classList.toggle('on', i === best));
    pics.forEach((p, i)=>p.classList.toggle('on', i === best));
    capT.textContent = names[best]; capN.textContent = (best + 1) + '/' + steps.length; capBar.style.width = ((best + 1)/steps.length*100) + '%';
  }

  // Dock on phones: after the hero, until the final call to action.
  const dock = document.getElementById('dock'), final = document.querySelector('.final');
  function onScroll(){
    story();
    if (dock){ const atEnd = final && final.getBoundingClientRect().top < innerHeight; dock.classList.toggle('on', scrollY > innerHeight*0.8 && !atEnd); }
  }
  addEventListener('scroll', onScroll, {passive:true}); addEventListener('resize', onScroll); onScroll();
})();
