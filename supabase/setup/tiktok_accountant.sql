-- The AI accountant's morning report: runs the TikTok function's "accountant" action every hour; each company
-- gets its report once a day, on the first run after 6:45 AM Eastern (the function decides, so daylight saving
-- needs nothing here). Run once in the Supabase SQL editor, after supabase/migrations/20261215000000_tiktok_accountant.sql
-- and supabase/setup/tiktok_auto_sync.sql (it uses the same URL and secret). Safe to run again (it replaces the job).
select cron.schedule('tiktok-accountant', '50 * * * *', $job$
  select net.http_post(
    url := c.url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', c.secret),
    body := '{"action":"accountant"}'::jsonb,
    timeout_milliseconds := 150000)
  from public.tiktok_cron c where c.url is not null
$job$);

-- To check it later: select * from public.tiktok_accountant_reports order by made_at desc limit 5;
-- To stop it:        select cron.unschedule('tiktok-accountant');
