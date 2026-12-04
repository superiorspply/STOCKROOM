// Optional ad and analytics tracking. Each tracker loads only when its ID is set in config.js.
// window.track(name, data) sends one event to every tracker that is on:
//   'ClickApply' (any Apply button), 'StartApplication' (first step of the form), 'Lead' (application sent).
(function(){
  const C = window.SUPERIOR || {}, q = [];
  window.track = function(name, data){ q.push([name, data || {}]); flush(); };
  function flush(){
    while (q.length){
      const [name, data] = q.shift();
      try {
        if (window.ttq) window.ttq.track(name === 'Lead' ? 'SubmitForm' : name === 'ClickApply' ? 'ClickButton' : 'ViewContent', data);
        if (window.fbq) name === 'Lead' ? window.fbq('track', 'Lead', data) : window.fbq('trackCustom', name, data);
        if (window.gtag) window.gtag('event', name === 'Lead' ? 'generate_lead' : name, data);
      } catch(e){}
    }
  }
  function script(src){ const s = document.createElement('script'); s.async = true; s.src = src; document.head.append(s); }
  const ok = v => typeof v === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(v);

  if (ok(C.tiktokPixelId)){
    // TikTok Pixel, the standard loader in short form.
    const ttq = window.ttq = window.ttq || [];
    ttq.methods = ['page','track','identify','instances','debug','on','off','once','ready','alias','group','enableCookie','disableCookie'];
    ttq.setAndDefer = (t, e) => { t[e] = function(){ t.push([e].concat([].slice.call(arguments, 0))); }; };
    ttq.methods.forEach(m => ttq.setAndDefer(ttq, m));
    ttq.load = id => { ttq._i = ttq._i || {}; ttq._i[id] = []; ttq._t = ttq._t || {}; ttq._t[id] = +new Date(); script('https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=' + id + '&lib=ttq'); };
    ttq.load(C.tiktokPixelId); ttq.page();
  }
  if (ok(C.metaPixelId)){
    const f = window.fbq = function(){ f.callMethod ? f.callMethod.apply(f, arguments) : f.queue.push(arguments); };
    if (!window._fbq) window._fbq = f; f.push = f; f.loaded = true; f.version = '2.0'; f.queue = [];
    script('https://connect.facebook.net/en_US/fbevents.js');
    f('init', C.metaPixelId); f('track', 'PageView');
  }
  if (ok(C.googleAnalyticsId)){
    script('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(C.googleAnalyticsId));
    window.dataLayer = window.dataLayer || [];
    window.gtag = function(){ window.dataLayer.push(arguments); };
    window.gtag('js', new Date()); window.gtag('config', C.googleAnalyticsId);
  }
  // Every Apply button.
  document.addEventListener('click', e => { const a = e.target.closest && e.target.closest('[data-cta]'); if (a) window.track('ClickApply', {placement:a.dataset.cta}); });
  // Remember where the visitor came from (ad, TikTok bio link...) so the application can say so.
  try {
    const p = new URLSearchParams(location.search), keep = {};
    ['utm_source','utm_medium','utm_campaign','utm_content','ref'].forEach(k => { if (p.get(k)) keep[k] = p.get(k).slice(0, 60); });
    if (Object.keys(keep).length) sessionStorage.setItem('superior_src', JSON.stringify(keep));
    else if (document.referrer && !sessionStorage.getItem('superior_src')){
      const host = new URL(document.referrer).hostname;
      if (host && host !== location.hostname) sessionStorage.setItem('superior_src', JSON.stringify({ref:host}));
    }
  } catch(e){}
})();
