/**
 * sendpulse_unanswered.js (03.12.2026) — контроль клієнтів без відповіді в SendPulse (Telegram + Viber).
 * План: toronto-package/plans/2026-12-03-sendpulse-openlines.md, фаза 1.
 *
 * Джерело правди — історія чатів SendPulse (не Bitrix, не bridge), тому працює навіть коли bridge зламаний.
 *   Відповідь людини = вихідне повідомлення з channel "ma_chat" (оператор в інбоксі SendPulse)
 *                      або "api" (bridge з Bitrix, агенти). Автовідповідач/ланцюжки бота ("ma") — НЕ відповідь.
 *   Не потребують відповіді: /start та інші команди, службові JSON (оплата), натискання кнопок,
 *   короткі «дякую/добре/👍».
 * Сповіщення в Bitrix (im.notify, вебхук №80):
 *   • клієнт чекає ≥ THRESHOLD_MIN робочих хвилин (9:00–19:00 Київ) → одне сповіщення на повідомлення;
 *   • о 9:xx — ранковий список усіх, хто чекає (раз на день);
 *   • перший запуск — одразу список усіх, хто чекає.
 * У лог (публічний репозиторій!) пишуться лише кількості, без імен і текстів.
 *
 *   node sendpulse_unanswered.js          звичайний запуск
 *   node sendpulse_unanswered.js --dry    показати повідомлення в консолі, нічого не надсилати і не зберігати
 *   node sendpulse_unanswered.js --digest надіслати список зараз
 */
const fs = require("fs");
const path = require("path");

const env = { ...process.env };
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) fs.readFileSync(envFile, "utf8").split("\n").forEach((l) => {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^"|"$/g, "");
});
const BX = (env.BX24_NOTIFY_WEBHOOK || "").replace(/\/$/, "");
const BX_USER = env.BX24_NOTIFY_USER_ID || "1";
const THRESHOLD_MIN = Number(env.UNANSWERED_THRESHOLD_MIN || 120);
const WORK_START = Number(env.WORK_START_HOUR || 9);
const WORK_END = Number(env.WORK_END_HOUR || 19);
const LOOKBACK_DAYS = 7;
const STATE_FILE = path.join(__dirname, "logs", "unanswered_state.json");
const DRY = process.argv.includes("--dry");
const FORCE_DIGEST = process.argv.includes("--digest");
const SP = "https://api.sendpulse.com/";
const CHANNELS = [
  { base: "telegram", label: "Telegram" },
  { base: "viber/chatbots", label: "Viber" },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kyiv = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
};
const isWork = (d) => { const h = kyiv(d).hour; return h >= WORK_START && h < WORK_END; };

/** Робочі хвилини між from і to (крок 5 хв, точності достатньо). */
function workMinutes(from, to) {
  let n = 0;
  for (let t = from.getTime(); t < to.getTime(); t += 5 * 60e3) if (isWork(new Date(t))) n += 5;
  return n;
}
const fmtWait = (min) => (min >= 60 ? `${Math.floor(min / 60)} год ${min % 60 ? (min % 60) + " хв" : ""}`.trim() : `${min} хв`);

let token;
async function sp(p) {
  if (!token) {
    const r = await fetch(SP + "oauth/access_token", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: env.SENDPULSE_CLIENT_ID, client_secret: env.SENDPULSE_CLIENT_SECRET }) });
    token = (await r.json()).access_token;
    if (!token) throw new Error("SendPulse: не отримано токен (перевірте SENDPULSE_CLIENT_ID/SECRET)");
  }
  for (let i = 0; i < 3; i++) {
    const r = await fetch(SP + p, { headers: { Authorization: "Bearer " + token } });
    if (r.status === 429) { await sleep(2000 * (i + 1)); continue; }
    const d = await r.json();
    if (d.success === false || !r.ok) throw new Error(`SendPulse ${p.split("?")[0]}: HTTP ${r.status}`);
    return d.data;
  }
  throw new Error(`SendPulse ${p.split("?")[0]}: 429`);
}

function msgText(m) {
  const d = m.data || {};
  if (typeof d.text === "string") return d.text;
  if (d.text?.text) return d.text.text;
  if (d.caption) return d.caption;
  return "";
}
const isMedia = (m) => { const d = m.data || {}; return !!(d.photo || d.video || d.document || d.voice || d.audio || d.media || ["picture", "file", "video"].includes(d.type)); };
const THANKS = /(дяку|спасиб|спс|thank|^ок|^окей|^ok|^добре|^гаразд|зрозуміл|понял|чудово|^супер|👍|🙏|❤|♥|🥰|😊|🫶|💐|🌹)/i;

/** Чи потребує вхідне повідомлення відповіді людини. */
function needsAnswer(m) {
  const d = m.data || {};
  if (d.action_body || d.callback_query || d.reply_markup?.callback_data) return false; // кнопка
  const t = msgText(m).trim();
  if (!t) return isMedia(m); // фото/файл (напр. квитанція) — так
  if (t.startsWith("/")) return false; // /start тощо
  if (t.startsWith("{") || t.startsWith("[")) return false; // службовий JSON (оплата)
  if (t.length <= 40 && !t.includes("?") && THANKS.test(t)) return false;
  return true;
}
const isHumanReply = (m) => m.direction === 2 && (m.channel === "ma_chat" || m.channel === "api");

function contactName(c) {
  const d = c.channel_data || {};
  const n = [d.first_name, d.last_name].filter(Boolean).join(" ") || d.name || (d.username ? "@" + d.username : "");
  return (n && n !== "untitled" ? n : "Без імені").slice(0, 40);
}

async function collect() {
  const now = new Date();
  const waiting = [];
  let scanned = 0;
  for (const ch of CHANNELS) {
    const bots = Object.fromEntries((await sp(`${ch.base}/bots`)).map((b) => [b.id, b.channel_data?.name || b.name || ""]));
    const chats = await sp(`${ch.base}/chats?size=100`);
    for (const c of chats) {
      const last = new Date(c.inbox_last_message?.created_at || 0);
      if (now - last > LOOKBACK_DAYS * 864e5) continue;
      scanned++;
      const msgs = (await sp(`${ch.base}/chats/messages?contact_id=${c.contact.id}&size=30`))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      let lastReply = -1;
      msgs.forEach((m, i) => { if (isHumanReply(m)) lastReply = i; });
      const pending = msgs.slice(lastReply + 1).filter((m) => m.direction === 1 && needsAnswer(m) && now - new Date(m.created_at) < LOOKBACK_DAYS * 864e5);
      if (!pending.length) continue;
      const first = pending[0];
      const since = new Date(first.created_at);
      waiting.push({
        id: first.id,
        name: contactName(c.contact),
        channel: ch.label,
        bot: bots[c.contact.bot_id] || "",
        since,
        waitMin: workMinutes(since, now),
        count: pending.length,
        text: (msgText(pending.at(-1)) || "[фото/файл]").replace(/\s+/g, " ").slice(0, 90),
      });
      await sleep(150);
    }
  }
  waiting.sort((a, b) => b.waitMin - a.waitMin);
  return { waiting, scanned };
}

const when = (d) => d.toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(",", "");
const line = (w) => `• ${w.name} (${w.channel}${w.bot ? ", " + w.bot : ""}) — чекає з ${when(w.since)} (${fmtWait(w.waitMin)} роб. часу)${w.count > 1 ? `, ${w.count} повід.` : ""}: «${w.text}»`;

async function notify(message) {
  if (DRY) { console.log("---- [dry] сповіщення ----\n" + message + "\n--------------------------"); return; }
  if (!BX) throw new Error("немає BX24_NOTIFY_WEBHOOK");
  const r = await fetch(`${BX}/im.notify.system.add.json`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ USER_ID: BX_USER, MESSAGE: message }) });
  const d = await r.json();
  if (d.error) throw new Error(`Bitrix: ${d.error}`);
}

(async () => {
  const now = new Date();
  const k = kyiv(now);
  const first = !fs.existsSync(STATE_FILE);
  const state = first ? { alerted: {}, lastDigest: "" } : JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  const inWork = isWork(now);
  if (!inWork && !FORCE_DIGEST && !first) { console.log(`поза робочим часом (${k.hour}:xx Київ) — пропуск`); return; }

  const { waiting, scanned } = await collect();
  const digestDue = FORCE_DIGEST || first || (k.hour === WORK_START && state.lastDigest !== k.day);
  const fresh = waiting.filter((w) => w.waitMin >= THRESHOLD_MIN && !state.alerted[w.id]);

  if (digestDue) {
    if (waiting.length) {
      await notify(`📨 SendPulse: без відповіді ${waiting.length} клієнт(ів)\n` + waiting.slice(0, 25).map(line).join("\n") +
        (waiting.length > 25 ? `\n…і ще ${waiting.length - 25}` : "") + "\nВідповісти: SendPulse → Чати (або чат у Bitrix).");
    } else if (!first) {
      await notify("✅ SendPulse: усім клієнтам відповіли.");
    }
    state.lastDigest = k.day;
    waiting.forEach((w) => { if (w.waitMin >= THRESHOLD_MIN) state.alerted[w.id] = now.toISOString(); });
  } else if (fresh.length) {
    await notify(`⏰ Клієнт чекає відповіді понад ${fmtWait(THRESHOLD_MIN)}:\n` + fresh.map(line).join("\n") + "\nВідповісти: SendPulse → Чати.");
    fresh.forEach((w) => { state.alerted[w.id] = now.toISOString(); });
  }

  for (const [id, t] of Object.entries(state.alerted)) if (now - new Date(t) > 14 * 864e5) delete state.alerted[id];
  console.log(`чатів за ${LOOKBACK_DAYS} дн: ${scanned}; без відповіді: ${waiting.length}; ≥${THRESHOLD_MIN} хв: ${waiting.filter((w) => w.waitMin >= THRESHOLD_MIN).length}; ` +
    `нових сповіщень: ${digestDue ? "список" : fresh.length}`);
  if (!DRY) { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state)); }
})().catch((e) => { console.error("❌", e.message); process.exit(1); });
