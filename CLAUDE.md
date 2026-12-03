# toronto-cloud-sync

Хмарні задачі фестивалю Toronto (GitHub Actions, публічний репо = безкоштовні хвилини). Повна карта системи: `PROGRAM/toronto-package/CLAUDE.md` на ноутбуці власника.

- `voting.yml`: щогодини о :07 → `voting_sync.js` → Gist `scores.json` (віджет toronto2026.github.io/voting-widget).
- `comments.yml`: кожні 20 хв → `comments_filter.js` → сповіщення Bitrix; стан у actions/cache (seed із секрету `COMMENTS_STATE_SEED_B64`); 1-го числа порожній keepalive-коміт (GitHub вимикає розклад після 60 днів без активності).
- `unanswered.yml`: кожні 15 хв (робочі 9–19 Київ) → `sendpulse_unanswered.js` → клієнти Telegram/Viber без відповіді ≥2 год → сповіщення Bitrix; о 9:xx список. Джерело — історія чатів SendPulse (відповідь = channel `ma_chat`/`api`). Стан у actions/cache. Лише цей скрипт живе тільки тут (не в `scripts/`).

## Правила
- Скрипти — копії з `toronto-package/scripts/`. Змінюєш там → копіюєш сюди (і навпаки).
- **Сезон голосування** (`DATE_FROM`, `DATE_TO`, `VOTING_NAME`, `VOTING_DEADLINE`) записаний прямо у `voting.yml`; міняти на старті нового голосування.
- Логи публічні: не виводити токени, суми доходу, тексти коментарів. `voting_sync` пише детальний лог у файл і показує лише підсумок.
- Секрети: PUBLER_API_KEY, PUBLER_WORKSPACE_ID, GIST_ID, GIST_TOKEN, FB_PAGE_TOKEN (дійсний до 26.02.2027), BX24_NOTIFY_WEBHOOK, SENDPULSE_CLIENT_ID, SENDPULSE_CLIENT_SECRET (ті самі, що в bridge на Railway).
