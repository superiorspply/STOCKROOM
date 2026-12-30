# Local test server

`server.mjs` runs the site against a local stand-in for Supabase, so changes can be tested without touching the real project.

- **Real:** PostgreSQL with the real migration and security rules, and [PostgREST](https://postgrest.org), the database API Supabase itself uses.
- **Run as-is:** the edge functions in `supabase/functions/`, at `/functions/v1/<name>` (with a small Deno stand-in). Their Claude calls go to a stand-in at `/mock-anthropic`, which returns a fixed invoice and remembers the last request (GET `/mock-anthropic` shows it). TikTok calls go to a stand-in at `/mock-tiktok`, which checks each request's signature and returns one payout with one order.
- **Simplified:** sign-in (`/auth/v1`), photo storage (`/storage/v1`) and live updates (`/realtime/v1`, broadcast only). These follow the same protocols the Supabase client library uses.

## Setup

1. Start PostgreSQL 16 locally: `pg_ctlcluster 16 main start`. The server uses `su postgres` to create its database.
2. Download the PostgREST binary from its [releases page](https://github.com/PostgREST/postgrest/releases) (`postgrest-v12.2.3-linux-static-x64.tar.xz`). Put it on your PATH, or set `POSTGREST=/path/to/postgrest`.
3. Run `cd dev && npm install`.

## Run

```sh
node dev/server.mjs        # site on http://localhost:8080, API on :54321 (starts from an empty database each time)
node dev/tests/e2e.mjs     # full browser test: sign-up, company, items + photos, invites, roles, live updates, isolation, import
node dev/tests/orders.mjs  # cart, invoice editing, orders list, sales lookup, date ranges, shipping report
node dev/tests/cards.mjs   # product cards for Instagram: from an item and from the price list, save and share
node dev/tests/item-link.mjs  # an item's order link: copy it, sign up from it, order, approve, invoice
node dev/tests/payments.mjs  # card payments: connect Stripe (stand-in), pay an invoice on pay.html, webhook and return both record it
node dev/tests/tiktok.mjs  # TikTok Shop: connect through the stand-in TikTok, sync, fee breakdown
node dev/tests/calls.mjs   # phone calls: connect the number, call out, answer, voicemail, link a number (stand-in Twilio)
node dev/tests/texts.mjs   # texting Inbox: texts in, answers out, who may be texted, STOP (stand-in Twilio)
node dev/tests/blast.mjs   # Text blast tab: who gets it, the text, sending, results, Finish sending (stand-in Twilio)
node dev/tests/invoice-text.mjs  # text an invoice: its web page, the Pay button, sending rules (stand-in Twilio and Stripe)
node dev/tests/stockx.mjs  # StockX: save keys, connect through the stand-in StockX, price lookup, token refresh
node dev/tests/sell.mjs    # Sell to us: a seller signs up, sends an offer with a photo, accepts a counter
node dev/tests/sell-review.mjs  # Sell to us in Stockroom: turn it on, counter, Make purchase
node dev/tests/shots.mjs /tmp   # screenshots of the sign-up and account screens
```

The browser tests serve the CDN libraries (Supabase client, jsPDF) from `node_modules`, so they run offline.
