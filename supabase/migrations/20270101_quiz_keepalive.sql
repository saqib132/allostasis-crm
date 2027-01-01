-- Keep the breath challenge quiz's Supabase project (free plan) from pausing.
-- Free projects pause after 7 days with no API traffic. Once a day this reads
-- one question id from the quiz's public questions list (read only, nothing
-- is written there). The key below is the quiz's publishable key, which is
-- already public in the quiz front end.
-- To stop it: select cron.unschedule('quiz-keepalive');

select cron.schedule(
  'quiz-keepalive',
  '0 9 * * *',
  $$select net.http_get(
      url := 'https://wbkccyrmohzfmqxvtfga.supabase.co/rest/v1/questions?select=id&limit=1',
      headers := '{"apikey": "sb_publishable_UO3hAWmcnvnhStnnj0QTJQ_yJAKOFSj"}'::jsonb
    )$$
);
