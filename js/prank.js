/* A joke "pay your bill" screen, only for the Superiorspply company.
 *
 * It looks like it can't be closed, but it collects nothing and links nowhere:
 * "Pay now" runs away from the pointer and the × just shakes.
 *
 * Hidden ways out (each one turns it off on that browser for good):
 *   - tap the amount due 5 times quickly
 *   - open the site with ?paid=1 on the end, e.g. https://stockroominc.com/?paid=1
 * Open the site with ?prank=1 to turn it back on in that browser.
 *
 * To remove it for everyone: set ON to false below, or delete this file and its
 * <script src="js/prank.js"> line in index.html.
 *
 * The "send it here" line comes from the company's settings/prank document
 * ({pay:"..."}), not from this file, so no personal details sit in the public repo.
 */
(function(){
  const ON = true;
  const COMPANY = 'superiorspply';        // company name it shows for (any case)
  const AMOUNT = '$69,420.00';
  const OFF_KEY = 'stockroom_prank_paid';

  if (!ON) return;
  const q = new URLSearchParams(location.search);
  try {
    if (q.has('paid')) localStorage.setItem(OFF_KEY, '1');
    if (q.has('prank')) localStorage.removeItem(OFF_KEY);
    if (localStorage.getItem(OFF_KEY)) return;
  } catch(e){}

  const css = `
#prankBill{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;
  background:rgba(6,6,8,.82);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);font-family:Geist,system-ui,-apple-system,sans-serif;color:#f4f4f6}
#prankBill .pb-card{position:relative;width:100%;max-width:440px;background:#141418;border:1px solid rgba(255,143,132,.35);border-radius:18px;
  padding:28px 26px 22px;box-shadow:0 30px 80px rgba(0,0,0,.6);text-align:center}
#prankBill .pb-x{position:absolute;top:10px;right:12px;width:34px;height:34px;border-radius:50%;border:0;background:transparent;color:#9a9aa6;font-size:22px;cursor:pointer}
#prankBill .pb-x:hover{background:#222228;color:#f4f4f6}
#prankBill .pb-badge{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#ff8f84;
  background:rgba(255,143,132,.12);border-radius:999px;padding:5px 11px;margin-bottom:14px}
#prankBill h2{margin:0 0 8px;font-size:22px;font-weight:700}
#prankBill p{margin:0 0 6px;color:#b8b8c2;font-size:14.5px;line-height:1.45}
#prankBill .pb-amt{margin:18px 0 4px;font-size:44px;font-weight:800;color:#ff8f84;user-select:none;-webkit-user-select:none;cursor:default}
#prankBill .pb-due{font-size:12.5px;color:#9a9aa6;margin-bottom:20px}
#prankBill .pb-row{position:relative;height:52px}
#prankBill .pb-pay{position:absolute;left:50%;top:0;transform:translateX(-50%);height:48px;padding:0 30px;border-radius:12px;border:0;
  background:#ff8f84;color:#1a0b09;font-size:16px;font-weight:700;cursor:pointer;transition:left .18s,top .18s;white-space:nowrap}
#prankBill .pb-zelle{margin:-8px 0 18px;font-size:14px;color:#f4f4f6;background:#1d1d23;border-radius:10px;padding:10px 12px}
#prankBill .pb-msg{min-height:20px;margin-top:12px;font-size:13px;color:#ffb84d}
#prankBill .pb-foot{margin-top:14px;font-size:11.5px;color:#6c6c78}
#prankBill.pb-shake .pb-card{animation:pbShake .4s}
@keyframes pbShake{20%,60%{transform:translateX(-10px)}40%,80%{transform:translateX(10px)}}
#prankBill .pb-gotcha{font-size:54px;margin-bottom:6px}
`;
  const lines = ['Nice try.', 'That button is decorative.', 'The bill is still here.', 'Closing it won’t make it go away.', 'Accounting has been notified.'];
  let shown = null, n = 0, taps = [];

  function show(){
    if (shown) return;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    const w = document.createElement('div'); w.id = 'prankBill';
    w.innerHTML = `<div class="pb-card" role="alertdialog" aria-modal="true">
      <button class="pb-x" aria-label="Close">×</button>
      <div class="pb-badge">Final notice</div>
      <h2>Your account is past due</h2>
      <p>Your Stockroom subscription for <b></b> is 92 days overdue. Pay the balance to keep using your inventory, invoices and reports.</p>
      <div class="pb-amt" title="">${AMOUNT}</div>
      <div class="pb-due">Due immediately · Late fees apply daily</div>
      <div class="pb-zelle" hidden></div>
      <div class="pb-row"><button class="pb-pay">Pay now</button></div>
      <div class="pb-msg"></div>
      <div class="pb-foot">This notice can’t be dismissed until the balance is paid.</div>
    </div>`;
    w.querySelector('b').textContent = (window.STOCKROOM && STOCKROOM.brand()) || 'your company';
    document.body.appendChild(w);
    shown = w;
    payLine().then(t=>{ const z = w.querySelector('.pb-zelle'); if (t && z){ z.textContent = t; z.hidden = false; } });
    const msg = w.querySelector('.pb-msg'), row = w.querySelector('.pb-row'), pay = w.querySelector('.pb-pay');
    const nope = ()=>{ msg.textContent = lines[n++ % lines.length]; w.classList.remove('pb-shake'); void w.offsetWidth; w.classList.add('pb-shake'); };
    w.querySelector('.pb-x').addEventListener('click', nope);
    // "Pay now" dodges the pointer; if someone does catch it, it still does nothing.
    const dodge = ()=>{
      const r = row.getBoundingClientRect(), bw = pay.offsetWidth;
      const x = Math.random() * Math.max(0, r.width - bw) + bw/2;
      pay.style.left = x + 'px'; pay.style.top = (Math.random() * 6 - 3) + 'px';
    };
    pay.addEventListener('pointerenter', dodge);
    pay.addEventListener('click', e=>{ e.preventDefault(); dodge(); msg.textContent = 'Payment system busy. Please try again.'; });
    // Secret: 5 quick taps on the amount.
    w.querySelector('.pb-amt').addEventListener('click', ()=>{
      const t = Date.now(); taps = taps.filter(x=>t - x < 2500); taps.push(t);
      if (taps.length >= 5) gotcha();
    });
    // Swallow Escape so it can't be closed from the keyboard.
    document.addEventListener('keydown', e=>{ if (shown && e.key === 'Escape'){ e.stopImmediatePropagation(); e.preventDefault(); nope(); } }, true);
  }

  async function payLine(){
    try {
      const S = window.STOCKROOM, cid = S && S.company && S.company.id;
      if (!cid || !S.sb) return '';
      const {data} = await S.sb.from('docs').select('data').eq('company_id', cid).eq('coll', 'settings').eq('id', 'prank').maybeSingle();
      return (data && data.data && typeof data.data.pay === 'string') ? data.data.pay.slice(0, 120) : '';
    } catch(e){ return ''; }
  }

  function gotcha(){
    try { localStorage.setItem(OFF_KEY, '1'); } catch(e){}
    const card = shown.querySelector('.pb-card');
    card.style.borderColor = 'rgba(142,227,181,.5)';
    card.innerHTML = `<div class="pb-gotcha">😄</div><h2>Gotcha</h2><p>There’s no bill. You’re all paid up.</p>`;
    setTimeout(()=>{ if (shown){ shown.remove(); shown = null; } }, 2500);
  }

  // The company is known only after sign-in, and can be switched, so keep looking.
  const timer = setInterval(()=>{
    let off = false; try { off = !!localStorage.getItem(OFF_KEY); } catch(e){}
    if (off){ clearInterval(timer); return; }
    const c = window.STOCKROOM && STOCKROOM.company;
    const match = !!(c && String(c.name || '').trim().toLowerCase() === COMPANY);
    if (match && !shown) show();
    if (!match && shown){ shown.remove(); shown = null; }
  }, 1000);
})();
