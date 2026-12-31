create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('gagyebu-hourly', '0 * * * *', $$
  select net.http_post(url := 'https://rfgdrgacqxedtxgxraby.supabase.co/functions/v1/api',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body := jsonb_build_object('op','cron','key',(select v #>> '{}' from gb.kv where k='cron')), timeout_milliseconds := 30000);
$$);
