# Stream2Scale mentorship website

The public website for Stream2Scale's TikTok Shop mentorship. Plain HTML, CSS and JavaScript: no build step,
so any static host can serve this folder as it is.

- `index.html`: the home page. `apply.html`: the three-step application. `privacy.html`, `404.html`.
- `config.js`: the settings you may want to change: the booking link shown after someone applies, the bar
  at the top, and the TikTok, Meta and Google tracking IDs.
- `js/apply.js` sends each application to Stockroom (stockroominc.com) by calling the Supabase function
  `submit_application` with the form name in `config.js`. The site's public key can do nothing else.
  Applications show up in Stockroom under **Reports → Applications** (owners and admins only).
- `js/site.js` runs the page motion; `js/track.js` runs the optional tracking.

## Hosting on Vercel (free)

1. vercel.com → **Add New → Project** → import `superiorspply/STOCKROOM`.
2. **Root Directory:** `mentorship`. Framework preset: **Other**. No build command. Deploy.
3. **Settings → Domains** → add your domain and follow the DNS steps Vercel shows.

Netlify works the same way: base directory `mentorship`, no build command, publish directory `mentorship`.

## Checking it locally

`python3 -m http.server -d mentorship 8090`, then open http://localhost:8090.
