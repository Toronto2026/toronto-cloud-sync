# toronto-cloud-sync

Cloud jobs for the Toronto festival FB page (moved from a laptop's Windows Task Scheduler, 12.2026):

- `voting.yml` — hourly: `voting_sync.js` reads Publer posts + FB likes/comments → GitHub Gist `scores.json` (voting widget data).
- `comments.yml` — every 20 min: `comments_filter.js` — important FB comments → Bitrix24 notification, daily digest after 20:00 Kyiv.

Secrets live in repository Actions secrets; `.env` is generated at run time. Logs are kept minimal on purpose (public repo).
