# Бекенд записів (Cloudflare Worker + D1)

Безкоштовно, без банківської картки. Потрібен лише акаунт на cloudflare.com.

1. Зареєструйся на dash.cloudflare.com (пошта і пароль).
2. Зліва: **Storage & databases → D1 SQL database → Create database**, назва `viktori`.
3. **Workers & Pages → Create → Start with Hello World** (не Pages!), назва `viktori-api` → Deploy.
4. Натисни **Edit code**, видали все, встав вміст `worker.js`, натисни **Deploy**.
5. Воркер → **Settings → Bindings → Add → D1 database**: Variable name `DB`, база `viktori` → Deploy.
6. Воркер → **Settings → Variables and Secrets → Add**: тип **Secret**, імʼя `ADMIN_PASSWORD`, значення твій довгий пароль (8+ символів, краще 12+) → Deploy.
7. Адреса воркера (вгорі сторінки воркера, `https://viktori-api.<щось>.workers.dev`) іде в `config.js` як `window.VIKTORIA_API`.

Сповіщення в Telegram (необовʼязково): створи бота в @BotFather, напиши йому будь-що, дізнайся свій chat id у @userinfobot. Додай два Secret: `TG_TOKEN` (токен бота) і `TG_CHAT` (chat id).
