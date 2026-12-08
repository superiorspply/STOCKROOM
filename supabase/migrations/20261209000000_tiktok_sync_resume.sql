-- TikTok sync carries on where it stopped. A busy shop's daily statement has thousands of order lines (60+ pages),
-- more than one run of the edge function can pull before it is stopped at 150 seconds, so the hourly sync kept
-- starting the same statement over and never finished it. The function now keeps the next page token here after
-- every few pages and picks it up on the next run; it is cleared once the statement's lines are all in.
alter table public.tiktok_statements add column if not exists transactions_next_token text;
