// The application form: three steps, checked as you go, then sent to Stockroom through Supabase's
// submit_application function (the only thing this site's public key is allowed to do). Answers are kept in
// this tab while you fill it in, so a refresh doesn't lose them.
(function(){
  const C = window.SUPERIOR || {};
  const form = document.getElementById('app'), steps = [...form.querySelectorAll('.step')], done = document.getElementById('done');
  const pBar = document.getElementById('pBar'), pLabel = document.getElementById('pLabel'), KEEP = 'superior_apply';
  let cur = 1, started = false, sending = false;
  const val = n => { const el = form.elements[n]; return el ? String(el.value || '').trim() : ''; };

  // Restore answers, and the program picked on the home page (?program=Scale).
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEEP) || '{}');
    Object.entries(saved).forEach(([k, v]) => { const el = form.elements[k]; if (!el || k === 'website') return; if (el instanceof RadioNodeList) el.value = v; else el.value = v; });
  } catch(e){}
  const pick = new URLSearchParams(location.search).get('program');
  if (pick && [...form.querySelectorAll('input[name=program]')].some(r => r.value === pick)) form.elements.program.value = pick;
  const save = () => { const o = {}; ['shop','sales','program','goal','name','email','phone'].forEach(k => { o[k] = val(k); }); try { sessionStorage.setItem(KEEP, JSON.stringify(o)); } catch(e){} };
  form.addEventListener('input', () => { save(); if (!started){ started = true; if (window.track) window.track('StartApplication', {}); } });
  form.addEventListener('change', save);

  const count = document.getElementById('gCount'), goal = form.elements.goal;
  const upCount = () => { count.textContent = goal.value.length.toLocaleString('en-US') + ' / 4,000'; };
  goal.addEventListener('input', upCount); upCount();

  function show(n){
    cur = n;
    steps.forEach(s => s.classList.toggle('on', +s.dataset.step === n));
    pBar.style.width = (n/3*100) + '%'; pLabel.textContent = 'Step ' + n + ' of 3';
    const first = steps[n-1].querySelector('input:not([type=radio]):not([name=website]),textarea');
    if (first && matchMedia('(min-width:900px)').matches) first.focus({preventScroll:true});
    window.scrollTo({top:0, behavior:'smooth'});
  }
  function check(n){
    const miss = [];
    if (n === 1){
      if (!val('shop')) miss.push('your shop name or handle');
      if (!val('sales')) miss.push('your monthly sales');
      if (!val('program')) miss.push('a program (or "Not sure yet")');
    }
    if (n === 2 && val('goal').length < 10) miss.push('a sentence or two about what is holding your shop back');
    if (n === 3){
      if (!val('name')) miss.push('your name');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val('email'))) miss.push('a valid email');
    }
    const err = steps[n-1].querySelector('.err');
    err.textContent = miss.length ? 'Please add ' + miss.join(', ') + '.' : '';
    return !miss.length;
  }
  form.addEventListener('click', e => {
    if (e.target.closest('[data-next]') && check(cur)) show(cur + 1);
    if (e.target.closest('[data-back]')) show(cur - 1);
  });
  // Enter in a text box moves on rather than submitting early.
  form.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && cur < 3){ e.preventDefault(); if (check(cur)) show(cur + 1); } });

  function source(){
    let s = 'mentorship site';
    try { const src = JSON.parse(sessionStorage.getItem('superior_src') || 'null'); if (src) s += ' · ' + Object.entries(src).map(([k, v]) => k + '=' + v).join(', '); } catch(e){}
    return s.slice(0, 300);
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (sending) return;
    for (let n = 1; n <= 3; n++) if (!check(n)){ show(n); return; }
    const err = steps[2].querySelector('.err'), btn = document.getElementById('send');
    if (!C.supabaseUrl || !C.supabaseAnonKey || !C.formKey){ err.textContent = 'Applications are not connected yet. Please try again soon.'; return; }
    sending = true; btn.disabled = true; btn.firstChild.textContent = 'Sending… '; err.textContent = '';
    const body = {form_key:C.formKey, name:val('name'), email:val('email'), phone:val('phone'), shop:val('shop'), sales:val('sales'),
      program:val('program'), goal:val('goal'), website:form.elements.website.value, source:source()};
    try {
      const r = await fetch(C.supabaseUrl.replace(/\/$/, '') + '/rest/v1/rpc/submit_application', {method:'POST',
        headers:{'Content-Type':'application/json', apikey:C.supabaseAnonKey, Authorization:'Bearer ' + C.supabaseAnonKey}, body:JSON.stringify(body)});
      if (!r.ok){
        let msg = ''; try { msg = (await r.json()).message || ''; } catch(x){}
        // The database's own messages are written for people; anything technical gets a plain one instead.
        throw new Error(/^(Please|Applications are closed|We are getting)/.test(msg) ? msg : 'Something went wrong sending your application. Please try again.');
      }
      try { sessionStorage.removeItem(KEEP); } catch(x){}
      if (window.track) window.track('Lead', {program:body.program, sales:body.sales});
      document.getElementById('dName').textContent = body.name.split(/\s+/)[0];
      if (C.bookingUrl && /^https:\/\//.test(C.bookingUrl)){
        const u = new URL(C.bookingUrl); u.searchParams.set('name', body.name); u.searchParams.set('email', body.email);
        document.getElementById('bookBtn').href = u.toString(); const bk = document.getElementById('book'); bk.hidden = false; bk.style.cssText = 'display:grid;gap:10px;justify-items:start';
      }
      form.hidden = true; done.classList.add('on'); window.scrollTo({top:0, behavior:'smooth'});
    } catch(x){
      err.textContent = x.message && !/fetch|network|load failed/i.test(x.message) ? x.message : 'We couldn’t reach our server. Check your connection and try again.';
      sending = false; btn.disabled = false; btn.firstChild.textContent = 'Submit application ';
    }
  });
})();
