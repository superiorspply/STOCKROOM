# Putting Stockroom online

Stockroom runs as a website at **https://stockroominc.com**. The domain is registered with Squarespace and points at GitHub Pages; the old address, https://superiorspply.github.io/STOCKROOM/, forwards there.

- **GitHub Pages** hosts the site for free. Each time `main` changes, GitHub checks the code and republishes the site in about a minute.
- **Supabase** stores the data, handles accounts and holds product photos. The free plan is enough to start.

You only do these steps once.

## 1. Create the Supabase project

1. Go to [supabase.com](https://supabase.com), sign up and click **New project**.
2. Name it `stockroom`, choose a strong database password (save it somewhere safe) and pick the region closest to you. Click **Create new project** and wait about 2 minutes.

## 2. Set up the database

1. In the project, open **SQL Editor** in the left sidebar and click **New query**.
2. Open [`supabase/migrations/20261020000000_stockroom.sql`](supabase/migrations/20261020000000_stockroom.sql) on GitHub, click the **Copy raw file** button and paste it into the editor.
3. Click **Run**. You should see "Success. No rows returned".

## 3. Set up sign-in

1. Go to **Authentication → URL Configuration**:
   - **Site URL:** `https://stockroominc.com/`
   - Under **Redirect URLs**, click **Add URL** and add `https://stockroominc.com/` and `https://www.stockroominc.com/`.
2. Go to **Authentication → Sign In / Providers → Email**.
   - The simplest option is to turn **Confirm email** off. People can then use the site as soon as they create an account.
   - If you leave it on, Supabase's built-in email sends only a few messages per hour. That's fine for a small team, but with many sign-ups you'll want to connect your own email sender under **Authentication → Emails → SMTP Settings**.

## 4. Connect the site to Supabase

1. Go to **Project Settings → API** (on some projects it's **Data API** and **API Keys**).
2. Copy the **Project URL** and the **anon public** key.
3. Send both to Claude and ask it to put them in `config.js`. Or edit [`config.js`](config.js) on GitHub yourself and paste them between the quotes.

Both values are safe to publish. The anon key can only do what the database's security rules allow.

## 5. Turn on GitHub Pages

1. In the GitHub repo, go to **Settings → Pages**.
2. Under **Build and deployment → Source**, choose **GitHub Actions**.
3. Go to the **Actions** tab, click **Test and publish site**, then **Run workflow**. When it turns green, the site is live.

## 6. Move your Superiorspply data in

1. Open the site, click **Create account**, and create your company **Superiorspply**.
2. Tap the **person icon** (top right) → **Import a backup file**, and choose `superiorspply-stockroom-import.json` (the file Claude gave you). This brings in your items, photos, customers, sales, invoices and logo.

## 7. Invite your team

Tap the **person icon → Invite someone**, pick a role, tap **Create invite link** and send the link. Each link works once and expires after 7 days.

| Role   | Can do |
|--------|--------|
| Owner  | Everything, including the team and company settings |
| Admin  | Everything except changing other admins |
| Staff  | Sells, adds stock and clocks in. Cannot see costs or change settings |
| Viewer | Looks only. Cannot change anything |

## Support access (seeing every company)

To open any company and help fix things, give your own account support access. Do this once, after you've signed up on the site:

1. If you haven't already, run [`supabase/migrations/20261020010000_support_access.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261020010000_support_access.sql) in the **SQL Editor**: copy the whole page, paste it in, and click **Run**.
2. In a new query, run this with your sign-in email:

   ```sql
   insert into platform_admins select id from auth.users where email = 'you@example.com';
   ```

3. Reload the site. The company picker now has **Support: open any company**. You can also get there from the person icon → **Switch company**.

While you're inside someone else's company, a red **Support mode** bar shows at the top. You can fix things there like an admin, but you can't delete the company or change its owner. Each visit is logged, and the company's owner and admins can see it under **Support visits** in their account menu. You never appear in their team list.

To remove support access later: `delete from platform_admins where user_id = (select id from auth.users where email = 'you@example.com');`

## Bringing in stock from invoices and spreadsheets

On the **Inventory** tab, owners and admins have a **Bring in stock** button with two options:

- **Import a spreadsheet** (CSV or Excel) works straight away. You pick which columns hold the name, quantity and cost.
- **Scan an invoice** (photo or PDF) uses Claude to read the invoice, so it needs the one-time setup below.

Both lead to the same review screen. Lines that match an item you already have add to its stock and update its average cost. New items are created and labelled **Needs photo & price** until you add a photo and a selling price with **Edit**.

### Setting up invoice scanning (once)

1. **Get a Claude API key**
   1. Sign up at [console.anthropic.com](https://console.anthropic.com).
   2. Add a payment method under **Billing**.
   3. Under **Limits**, set a monthly spend limit, for example $20.
   4. Create a key under **API Keys** and copy it. It starts with `sk-ant-`. Keep it private, and never paste it into the site's code or config.js.
2. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261021000000_invoice_scanning.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261021000000_invoice_scanning.sql): copy the whole page, paste it, and click **Run**.
3. **Store the key in Supabase.** Go to **Edge Functions → Secrets** and add a secret named `ANTHROPIC_API_KEY` whose value is your key.
4. **Add the scanning function**
   1. Go to **Edge Functions → Deploy a new function → Via Editor**.
   2. Name it exactly `scan-invoice`.
   3. Replace the sample code with everything in [`supabase/functions/scan-invoice/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/scan-invoice/index.ts).
   4. Click **Deploy**.
   5. In the function's **Details**, turn **Verify JWT** off. The function checks sign-in itself through the database.
5. **Turn scanning on for a company.** As support, open the company, then go to the person icon → **Support tools**. Tick **Invoice scanning**, set the scans per month, and click **Save**. Scanning is off for every company until you do this, so you decide who can use it.

**Cost:** each scan is one request to Claude Opus 5.5 and usually costs a few cents, depending on the invoice's length. Scans that fail don't count toward the monthly limit. Anthropic's spend limit from step 1 is your hard cap.

## Operator (AI assistant)

The **Operator** button at the top of Stockroom opens a chat. Type or tap the microphone and talk to it, for example:

- "Who owes us money?"
- "What sold best this week?"
- "Invoice Dom for 200 squishy butters at $2."
- "Dom paid $1,000 Zelle on INV-0042."

It answers from your Stockroom data. It can create invoices, record payments, add customers and change stock. It can also draft texts for you to send.

Before any change, it shows a card with exactly what it will do, and nothing is saved until you tap **Confirm**. It works through your own login, so it can only see and do what you can; staff don't see costs or profit. It can't send messages itself: **Open in Messages** opens the text for you to send.

### Setting up the Operator (once)

It uses the same Claude API key as invoice scanning (`ANTHROPIC_API_KEY`).

1. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261114000000_operator.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261114000000_operator.sql).
2. **Add the Operator function**
   1. Go to **Edge Functions → Deploy a new function → Via Editor**.
   2. Name it exactly `operator`.
   3. Replace the sample code with everything in [`supabase/functions/operator/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/operator/index.ts).
   4. Click **Deploy**.
   5. In the function's **Details**, turn **Verify JWT** off.
3. **Turn it on for a company.** As support, go to the person icon → **Support tools**. Tick **Operator (AI assistant)**, set the requests per month (3,000 to start), and click **Save**. Then refresh Stockroom, and the **Operator** button appears.

**Cost:** every reply from the Operator is one request to Claude Opus 5.5. Looking something up and then answering is usually 2 or 3 requests, and each costs about 1–3 cents. Failed requests don't count toward the monthly limit, and Anthropic's spend limit is your hard cap.

## TikTok Shop finance

**Reports → TikTok Shop** shows what TikTok really pays you:
- every payout
- each order's money lines: TikTok commission, payment processing, creator (affiliate) commission, shipping, refunds and adjustments
- totals for any dates

Only owners and admins can see it, and only in companies where support has switched it on: as support, open the company, then go to the person icon → **Support tools** → **TikTok Shop** and click **Save**. It is off for every other company. Once a company is connected, it updates automatically every hour (step 6 below) and whenever someone opens the page, and **Sync now** pulls the latest straight away.

### Setting up TikTok Shop (once)

1. **Create the app in TikTok Shop Partner Center** (partner.us.tiktokshop.com for a US shop)
   1. Register as a developer using the **in-house seller** option.
   2. Create a **Custom** app.
   3. Set the **Redirect URL** to `https://stockroominc.com/`.
   4. Under **Manage API**, request **Finance** (finance information) and **Authorization** (shop information).
   5. Once TikTok approves the app, copy its **App Key**, **App Secret** and **Authorization link**.
2. **Run the database updates.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261026000000_tiktok_finance.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026000000_tiktok_finance.sql), then [`supabase/migrations/20261026010000_tiktok_access.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026010000_tiktok_access.sql), then [`supabase/migrations/20261026020000_tiktok_report.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026020000_tiktok_report.sql), then [`supabase/migrations/20261026030000_tiktok_rollup.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026030000_tiktok_rollup.sql), then [`supabase/migrations/20261026040000_tiktok_prepare_batches.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026040000_tiktok_prepare_batches.sql), then [`supabase/migrations/20261026050000_tiktok_report_fast.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026050000_tiktok_report_fast.sql), then [`supabase/migrations/20261026060000_tiktok_payouts_fast.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026060000_tiktok_payouts_fast.sql), then [`supabase/migrations/20261026070000_tiktok_statement_dates.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026070000_tiktok_statement_dates.sql), then [`supabase/migrations/20261026080000_tiktok_resend_fast.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026080000_tiktok_resend_fast.sql), then [`supabase/migrations/20261026090000_tiktok_statement_totals.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026090000_tiktok_statement_totals.sql), then [`supabase/migrations/20261026100000_tiktok_payout_reserve.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026100000_tiktok_payout_reserve.sql), then [`supabase/migrations/20261026110000_tiktok_statement_day.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026110000_tiktok_statement_day.sql), then [`supabase/migrations/20261026120000_tiktok_auto_sync.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026120000_tiktok_auto_sync.sql), then [`supabase/migrations/20261026130000_tiktok_sync_timeout.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026130000_tiktok_sync_timeout.sql), then [`supabase/migrations/20261026140000_tiktok_statement_lines.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026140000_tiktok_statement_lines.sql), then [`supabase/migrations/20261026150000_tiktok_sync_once.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261026150000_tiktok_sync_once.sql), then [`supabase/migrations/20261104000000_tiktok_daily_sales.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261104000000_tiktok_daily_sales.sql). For each: copy the whole page, paste it, and click **Run**.
3. **Store the app details in Supabase.** Go to **Edge Functions → Secrets** and add three secrets:
   - `TIKTOK_APP_KEY`: the App Key
   - `TIKTOK_APP_SECRET`: the App Secret
   - `TIKTOK_AUTH_URL`: the Authorization link

   Never put the App Secret in the site's code or config.js.
4. **Add the TikTok function**
   1. Go to **Edge Functions → Deploy a new function → Via Editor**.
   2. Name it exactly `tiktok`.
   3. Replace the sample code with everything in [`supabase/functions/tiktok/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/tiktok/index.ts).
   4. Click **Deploy**.
   5. In the function's **Details**, turn **Verify JWT** off. The function checks sign-in itself through the database.
5. **Connect.** In Stockroom, go to **Reports → TikTok Shop → Connect TikTok Shop**, log in to TikTok, and approve. You come back to Stockroom, and the first sync pulls the last 90 days.
6. **Fill the payout checks (once).** After `20261026140000_tiktok_statement_lines.sql`, run [`supabase/setup/tiktok_statement_lines_fill.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/setup/tiktok_statement_lines_fill.sql) again and again until `statements_left` is 0, with the TikTok page closed.
7. **Keep it synced every hour.** In the **SQL Editor**, run [`supabase/setup/tiktok_auto_sync.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/setup/tiktok_auto_sync.sql). It schedules a job that calls the TikTok function every hour with a secret only the database and the function can read, so the numbers are up to date even when nobody opens the page.

The TikTok tokens are kept in a table that only the server function can read. Disconnecting removes them, and finance data already pulled stays.

### TV dashboard

The **TV** button at the top of Stockroom (owners and admins) opens a full-screen dashboard for a TV:

- today's TikTok sales, orders and items, counted on TikTok's day (Pacific time) like Seller Center's Data Analysis
- each new order popping up with a chime
- best sellers, sales by hour, the sales goal, and today's Stockroom invoices along the bottom

It checks TikTok for new orders every 20 seconds.

**Map view** (button at the top of TV mode) turns the screen into a 3D globe of today's TikTok orders. New orders light up where the buyer is, shipped orders fly from your warehouse, and delivered ones land in green. Beside the globe you see today's orders, how many are on the way, deliveries and the top states. It only shows cities and states, never names or addresses. The warehouse is the ZIP code in **Your business details** (on any invoice), or Hackettstown, NJ. **Race view** turns the screen into a race between US states: every TikTok order from a state moves it forward. Switch to **Products** to race your products instead (with their photos). Races run every hour by default; you can also pick a 15-minute sprint, or a **LIVE race** that you start and end with **Finish race**. The winning state gets a winner screen. The **commentator** (on/off button) calls the action out loud with the Mac's voice, for example lead changes, big orders, streaks, milestones and the winner. **City view** is Squishy City: a 3D city at night where every product is a skyscraper as tall as its sales over the last 7, 30 or 90 days. There's a TikTok district and a Wholesale district (from your Stockroom invoices), and trucks drive out of a tower whenever it sells. Drag to look around and scroll to zoom; left alone, it flies around by itself.

**Make today's video** (on the Map view) plays a 45-second film of the day and saves it as a video file: the globe from space, the zoom into the US, the day's orders replaying with packages flying from your warehouse, the top states, and the totals at the end, with music. Use Chrome on the Mac for an MP4 that plays everywhere.

TV mode remembers which view you had open.

**Squishy City setup (once):** run [`supabase/migrations/20261114100000_tiktok_city.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261114100000_tiktok_city.sql) in the SQL Editor and deploy the latest `tiktok` function. Then run [`supabase/migrations/20261115000000_tiktok_city_story.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261115000000_tiktok_city_story.sql) too (construction sites for new products, dark buildings for ones that stopped selling). The first time you open the city it adds up the last 30 days of TikTok sales by product, which takes a few minutes; after that the hourly job keeps it current. After this update, deploy the latest [`supabase/functions/tiktok/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/tiktok/index.ts) to the `tiktok` function. Move the mouse to show the buttons; they hide again after a few seconds.

**Your TikTok LIVE on the TV.** TikTok doesn't let other sites embed a LIVE, so the dashboard shows it by sharing a browser tab. On the Mac connected to the TV:

1. In Chrome, open your LIVE in one tab.
2. Open Stockroom in another tab and click **TV**.
3. Click **Show our live** and pick the LIVE tab.

The LIVE tab plays its own sound, so the dashboard stays silent apart from the order chime (**Sound on/off**).

**Live orders need TikTok's Order permission (once).**

1. In TikTok Shop Partner Center, open the Stockroom app.
2. Add the **Order** permission (order information, read), and save.
3. If TikTok asks, submit the change for review.
4. In Stockroom, go to **Reports → TikTok Shop**, disconnect, then **Connect TikTok Shop** again, so the connection includes the new permission.
5. Deploy the latest [`supabase/functions/tiktok/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/tiktok/index.ts) to the `tiktok` function. No database change is needed.

Until then, the TV shows the error TikTok gives, and everything else still works.

## StockX prices

The shoe box scan can show StockX's lowest ask and highest bid for a style code and size.

### Setting up StockX (once)

1. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261217000000_stockx_connect.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261217000000_stockx_connect.sql).
2. **Deploy the function.** In Supabase, go to **Edge Functions → Deploy a new function → Via Editor**, name it exactly `stockx`, replace the sample code with everything in [`supabase/functions/stockx/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/stockx/index.ts), and click **Deploy**. Then open the function's **Details** and turn **Verify JWT** off. It needs no secrets.
3. **Set the Callback URL at StockX.** On developer.stockx.com → **Applications**, edit your app and set its Callback URL to exactly `https://stockroominc.com/`.
4. **Connect.** In Stockroom, go to **Export → StockX settings**. Paste the **Client ID**, **Client Secret** and **API Key** from the StockX Keys page, click **Save keys**, then **Connect StockX** and sign in to StockX. Stockroom keeps the sign-in fresh after that.

## UPS shipping labels

Stockroom can show UPS rates, buy a UPS label for an invoice (charged to your own UPS account) and print it, and check tracking. Customers see the tracking number and a **Track package** link on their order in the order portal once the invoice is shipped.

### Setting up UPS (once)

1. **Make a UPS developer app.** Sign in at [developer.ups.com](https://developer.ups.com) with your UPS account, go to **Apps → Create Application**, and link it to your UPS shipping account. Add these products: **Authorization (OAuth)**, **Rating**, **Shipping** and **Tracking**. If it asks for a callback URL, use `https://stockroominc.com/` (Stockroom does not use it). When the app is made, copy its **Client ID** and **Client Secret**.
2. **Find your UPS account number.** It is the 6-character shipper number (letters and digits, e.g. `A1B2C3`) shown on ups.com under **Account Summary**, or on your UPS invoices.
3. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261219000000_ups.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261219000000_ups.sql).
4. **Deploy the function.** In Supabase, go to **Edge Functions → Deploy a new function → Via Editor**, name it exactly `ups`, replace the sample code with everything in [`supabase/functions/ups/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/ups/index.ts), and click **Deploy**. Then open the function's **Details** and turn **Verify JWT** off. It needs no secrets.
5. **Paste the keys.** In Stockroom, go to **Export → UPS shipping settings**. Paste the **Client ID**, **Client Secret** and **account number**, tick **Test mode** for now, and save. Stockroom checks the keys with UPS straight away. Fill in your ship-from address and usual box size there too.
6. **Try it in test mode first.** Open an invoice, click **Buy UPS label**, check the rates and buy one. Test labels are not real and cost nothing. When that works, go back to UPS shipping settings, untick **Test mode** and save; labels bought after that are real and charged to your UPS account.

Owners and admins set it up; owners, admins and staff can buy labels and check tracking. Viewers can't.

## Phone calls (Twilio)

Employees make and answer calls on the company's Twilio number inside Stockroom. Texting is set up separately, below.

1. **Add the keys as Supabase secrets.** In Supabase, go to **Edge Functions → Secrets** and add `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` (from the Twilio dashboard), and `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET` (in Twilio: **Settings → Account settings → API keys & auth tokens → Create API key**, type **Standard**, region United States). Never put them in this repo or in the site.
2. **Update the database.** In the **SQL Editor**, run [`supabase/migrations/20261226000000_calls.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261226000000_calls.sql).
3. **Deploy the function.** Go to **Edge Functions → Deploy a new function → Via Editor**, name it exactly `calls`, replace the sample code with everything in [`supabase/functions/calls/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/calls/index.ts), and deploy. Then turn **Verify JWT** off in its **Details**: Twilio has no Stockroom sign-in, so the function checks Twilio's signature instead.
4. **Switch it on for the company.** In the SQL Editor: `select public.support_set_calls('<company id>', true, '+1XXXXXXXXXX');` with the Twilio number.
5. **Connect the number.** In Stockroom, open **Calls → Set up calling → Connect the number**. This changes only the number's call settings in Twilio, and **Disconnect the number** puts them back.

## Texting Inbox (Twilio)

Customers' texts to the company's number arrive in **Inbox**, and employees answer from there under their own name. Stockroom only texts people who agreed on the order portal or who texted first, and stops as soon as someone replies STOP. It uses the same four Twilio secrets as phone calls.

1. **Update the database.** In the **SQL Editor**, run [`supabase/migrations/20261230000000_texts.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261230000000_texts.sql), then [`20261231000000_text_list.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261231000000_text_list.sql).
2. **Deploy the function.** Deploy [`supabase/functions/texts/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/texts/index.ts) as `texts`, with **Verify JWT** off, the same way as `calls`.
3. **Switch on receiving.** In the SQL Editor: `select public.support_set_texting('<company id>', true, '+1XXXXXXXXXX', 'LEGAL BUSINESS NAME');`. Then in Stockroom: **Inbox → Set up texting → Connect the number**. This changes only the number's texting settings in Twilio, and **Disconnect the number** puts them back.
4. **Set the HELP answer in Twilio.** In the number's Messaging Service, under **Opt-Out Management**, make the HELP reply name the business and say how to reach it. Twilio sends the STOP, START and HELP answers itself.
5. **Switch on sending, only once the carriers have approved the texting campaign** (Texting settings shows **Carrier approval: Approved**): the same line as step 3 with `, true` added at the end: `select public.support_set_texting('<company id>', true, '+1XXXXXXXXXX', 'LEGAL BUSINESS NAME', true);`. Send the first text to your own phone.

## Email blasts

Owners and admins can write one email and send it to many customers at once: **Customers → Email customers**. Pick who gets it (customers with an email address, order portal sign-ups, sellers, or addresses you type), write the subject and message (`{first name}` greets each person by name), add items from inventory with their photo and price and a button (for example your order portal link), then **Preview**, **Send me a test**, and **Send**. Every email ends with your mailing address and an **Unsubscribe** link, as the CAN-SPAM Act asks; people who unsubscribe are skipped on every email after that. **Past emails** shows who each one went to, any that failed and who unsubscribed.

Emails go out through your own [Resend](https://resend.com) account, from your own address. Resend's free plan sends 3,000 emails a month (100 a day); paid plans send more.

### Setting up email (once)

1. **Make a Resend account** at [resend.com](https://resend.com).
2. **Add your domain.** In Resend, go to **Domains → Add domain** and enter the domain you want to send from (for example `superiorspply.com`). Resend shows a few DNS records; add them where your domain is managed (Squarespace: **Domains → your domain → DNS settings → Custom records**). Wait until Resend says **Verified** (usually minutes, sometimes a few hours).
3. **Make an API key.** In Resend, go to **API Keys → Create API key**. **Sending access** is enough. Copy the key (it starts with `re_`).
4. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261220000000_email.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261220000000_email.sql).
5. **Deploy the function.** In Supabase, go to **Edge Functions → Deploy a new function → Via Editor**, name it exactly `email`, replace the sample code with everything in [`supabase/functions/email/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/email/index.ts), and click **Deploy**. Then open the function's **Details** and turn **Verify JWT** off (mail apps use its one-click unsubscribe link without signing in). It needs no secrets.
6. **Save the settings.** In Stockroom, go to **Export → Email settings** (or **Email customers → Set up email**). Paste the API key, enter the address the emails come from (on the domain you verified), the sender name, an optional reply-to address and your mailing address, and save. Stockroom checks the key and the domain with Resend straight away.
7. **Send yourself a test** from **Email customers** before your first real send.

## Applications and the mentorship website

The mentorship website (the `mentorship/` folder) sends each application into Stockroom. They show up under **Reports → Applications**, which only owners and admins can see. You can mark each one New, Contacted, Call booked, Enrolled or Not a fit, keep notes, and email them straight from it. The website itself can only send an application: it can never read one.

**Setup (once):**

1. **Run the database update.** In the Supabase **SQL Editor**, run [`supabase/migrations/20261204000000_applications.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261204000000_applications.sql): copy the whole page, paste it, and click **Run**.
2. **Turn on the website form.** In Stockroom, open **Reports → Applications** in the company that should receive them, leave the form name as `superior-mentorship` and click **Turn on website applications**. **Switch off** closes applications at any time; the website then tells visitors applications are closed.
3. **Put the website online** (free on Vercel):
   1. At vercel.com, click **Add New → Project** and import `superiorspply/STOCKROOM`.
   2. Set **Root Directory** to `mentorship` and **Framework Preset** to **Other**. Leave the build command empty. Click **Deploy**.
   3. In the project's **Settings → Domains**, add your domain and follow the DNS steps Vercel shows.
4. **Optional:** in [`mentorship/config.js`](mentorship/config.js), add your booking link (Calendly or Cal.com) so applicants can book their call straight away, and your TikTok Pixel, Meta Pixel or Google Analytics IDs to track ads.

## Card payments (Stripe)

Customers can pay invoices by card (and Apple Pay or Google Pay) through your own Stripe account. Every unpaid invoice gets a **Pay now** button on its PDF and web page and a link in the payment reminder text, and approved order-portal customers see a **Pay by card** button for what they owe. The link opens a page on stockroominc.com (`pay.html`) that sends them to Stripe's checkout. When they pay, Stripe tells Stockroom and the payment is recorded on the invoice as **Card (Stripe)**. If the invoice carries an earlier balance, the oldest invoice is paid first.

**Setup (once):**

1. **Run the database update:** [`supabase/migrations/20261221000000_card_payments.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261221000000_card_payments.sql) in the Supabase **SQL Editor**.
2. **Deploy the function:** in Supabase, go to **Edge Functions → Deploy a new function → Via Editor**, name it `pay`, paste [`supabase/functions/pay/index.ts`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/functions/pay/index.ts) and deploy. Then open its **Details** and turn **Verify JWT** off: customers and Stripe have no Stockroom sign-in, and the function checks everything itself. No secrets are needed.
3. **Connect Stripe in Stockroom:** open any invoice, then **Your business details on invoices → Take card payments with Stripe**. Paste your Stripe **secret key** (dashboard.stripe.com → **Developers → API keys**, starts with `sk_live_`). Stockroom checks it, sets up Stripe's webhook by itself and keeps the key on the server only. **Turn off card payments** on the same screen removes both.

Stripe takes its usual fee (in the US, 2.9% + 30¢ a card payment) and pays out to your bank on its schedule. A payment link pasted on an invoice still wins over the card link for that invoice.

## The domain (stockroominc.com)

These steps are already done. They're here in case the domain ever needs setting up again.

1. **Squarespace** (account.squarespace.com/domains → stockroominc.com → DNS → DNS Settings). Under **Custom records**, the domain has:
   - four **A** records for host `@`: `185.199.108.153`, `185.199.109.153`, `185.199.110.153` and `185.199.111.153`
   - a **CNAME** record for host `www`, pointing to `superiorspply.github.io`
2. **GitHub**: in the repo, **Settings → Pages → Custom domain** is set to `stockroominc.com`, with **Enforce HTTPS** ticked.
3. **Supabase**: **Authentication → URL Configuration** uses the stockroominc.com addresses (see step 3 above).

## Other businesses

Anyone can open the site, create an account and set up their own company. Each company's inventory, customers, sales and team are completely separate. Nobody can see another company's data except people you've given support access to (see above). It's worth saying so in any terms you show customers.

## Good to know

- **Free plan pause:** Supabase pauses free projects after a week with no activity. If that happens, open the Supabase dashboard and click **Restore**. Upgrading to the Pro plan stops the pausing.
- **Backups:** the app's **Back up now** button saves a file you can import again later. Supabase's paid plans also back up the database daily.
- **Photo links:** product photos are viewable by anyone who has a photo's exact link. The links are random and impossible to guess, and nothing else is public.
- **Ask and Live:** these were turned off for the website, since they need a paid Claude API key.

**Bills setup (once):** run [`supabase/migrations/20261122000000_bills.sql`](https://raw.githubusercontent.com/superiorspply/STOCKROOM/main/supabase/migrations/20261122000000_bills.sql) in the SQL Editor. It adds the private storage for supplier invoices and keeps bills visible to owners and admins only. Then open Reports → Bills.
