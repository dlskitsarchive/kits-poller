# Kits Archive poller

Runs every ~10 minutes on GitHub Actions. Reads the dlskitsarchive.com Blogger feed and sends FCM push notifications to the Kits Archive for DLS app (topics `new_<offset>` and `daily_<offset>`).
Rules: at most 3 pushes per day per device time zone, quiet hours 22:00-09:00 local, one daily push at 19:30 local. Message texts: `messages.json`.
Secret needed: `FCM_SERVICE_ACCOUNT` (Firebase service account JSON).
