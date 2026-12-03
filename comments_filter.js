/**
 * comments_filter.js  (28.11.2026) — фільтр коментарів сторінки FB замість Bitrix «Facebook: Коментарі».
 *
 * Кожні 20 хв (Windows Task «Toronto FB Comments») читає нові коментарі під постами і Reels:
 *   ВАЖЛИВЕ → одразу сповіщення в Bitrix (im.notify) + logs/COMMENTS_IMPORTANT.md
 *     • будь-який коментар під постом, що НЕ є голосуванням (#ID) і не Reels — афіша, оголошення, реклама
 *     • будь-де: питання, гроші, диплом/доставка, «не можу/не бачу», скарги, посилання
 *   ШУМ (похвала/емодзі/стікери під голосуванням і Shorts) → лише підрахунок, підсумок раз на день після 20:00
 *
 *   node comments_filter.js            звичайний запуск
 *   node comments_filter.js --dry      показати, що було б надіслано (стан не змінюється)
 *   node comments_filter.js --digest   надіслати денний підсумок зараз
 * Перший запуск лише запам'ятовує наявні коментарі (без сповіщень).
 */
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const env = {};
fs.readFileSync(path.join(__dirname, ".env"), "utf8").split("\n").forEach((l) => {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^"|"$/g, "");
});
const PAGE = "103044108399553";
const G = "https://graph.facebook.com/v25.0/";
// окремий вебхук «Чат та сповіщення» (Bitrix №80); якщо його немає — основний
const BX = (env.BX24_NOTIFY_WEBHOOK || env.BX24_WEBHOOK || "").replace(/\/$/, "");
const BX_USER = env.BX24_NOTIFY_USER_ID || "1"; // Игорь Счастливый
const LOG_DIR = path.join(__dirname, "logs");
const STATE_FILE = path.join(LOG_DIR, "comments_state.json");
const IMPORTANT_MD = path.join(LOG_DIR, "COMMENTS_IMPORTANT.md");
const DRY = process.argv.includes("--dry");
const LOOKBACK_DAYS = 75; // пости сезону (голосування триває до 31.12)

const IMPORTANT = new RegExp([
  "\\?", "https?://",
  "ціна", "ціни", "ціну", "варт", "скільк", "сколько", "цена", "стоим", "оплат", "реквізит", "рахун", "карт[уи] ",
  "як (подат|взят|оплат|отрим|зареєстр|проголос)", "как (подать|оплат|получ|проголос)",
  "диплом", "сертиф", "доставк", "нов(а|ая|ою|ой) пошт", "почт", "відправ", "отправ",
  "не (можу|могу|бачу|вижу|працю|работа|отрима|получ|прийш|приш|відкрива|открыва|знайш|наш[ел])",
  "де (мій|моя|наш|диплом|робот)", "где ", "результат", "заявк", "контакт", "телефон", "e-?mail",
  "помилк", "ошибк", "скарг", "жалоб", "обман", "шахра", "мошен", "поверн", "верните",
  "коли буд", "когда буд", "дедлайн", "термін", "участь", "участ",
].join("|"), "i");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
const kyivHour = () => Number(new Date().toLocaleString("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", hour12: false }));
const firstLine = (s) => (s || "").replace(/^🎉\s*/, "").split("\n").find((l) => l.trim())?.trim().slice(0, 70) || "(без тексту)";

async function graph(url) {
  for (let a = 1; a <= 3; a++) {
    const d = await (await fetch(url)).json().catch(() => ({ error: { message: "bad json" } }));
    if (!d.error) return d;
    if (a === 3 || d.error.code === 190 || d.error.code === 200) throw new Error(`Graph: [${d.error.code}] ${d.error.message}`);
    await sleep(5000 * a);
  }
}

const COMMENTS = "comments.filter(stream).order(reverse_chronological).limit(25).summary(true){id,message,created_time,from,permalink_url,attachment{type}}";

/** Усі пости/Reels сезону з останніми коментарями */
async function collect() {
  const since = Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86400;
  const items = [];
  for (const [edge, fields, kind] of [["posts", "message,permalink_url,created_time", "post"], ["video_reels", "description,permalink_url,created_time", "reel"]]) {
    let url = `${G}${PAGE}/${edge}?since=${since}&limit=100&fields=${fields},${COMMENTS}&access_token=${env.FB_PAGE_TOKEN}`;
    for (let page = 0; url && page < 20; page++) {
      const d = await graph(url);
      for (const x of d.data || []) items.push({ ...x, kind, text: x.message || x.description || "" });
      url = d.paging?.next;
    }
  }
  return items;
}

function category(item) {
  // Reels від shorts-agent приходять і через /posts (permalink .../reel/...)
  // але відео учасника голосування (#ID) теж може стати Reels → спершу #ID
  if (/#ID\d+/.test(item.text)) return "vote";
  if (item.kind === "reel" || /\/reel\//.test(item.permalink_url || "")) return "shorts";
  return "other";
}

async function bitrixNotify(message) {
  if (!BX) return "немає BX24_WEBHOOK";
  try {
    const r = await fetch(`${BX}/im.notify.system.add.json`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ USER_ID: BX_USER, MESSAGE: message }) });
    const d = await r.json();
    return d.error ? `${d.error}: ${d.error_description || ""}` : "";
  } catch (e) { return e.message; }
}

function toast(title, text) {
  const esc = (s) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
  const ps = `
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml('<toast duration="long" activationType="protocol" launch="file:///${IMPORTANT_MD.replace(/\\/g, "/")}"><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(text)}</text></binding></visual></toast>')
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  return new Promise((res) => execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], () => res()));
}

module.exports = { IMPORTANT, category };
if (require.main === module) (async () => {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const first = !fs.existsSync(STATE_FILE);
  const state = first ? { seen: {}, counts: {}, lastDigest: "" } : JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  const items = await collect();
  const day = today();
  const cnt = (state.counts[day] ||= { vote: 0, shorts: 0, other: 0, important: 0 });
  const important = [];
  let fresh = 0;

  for (const item of items) {
    for (const c of item.comments?.data || []) {
      if (state.seen[c.id]) continue;
      if (!DRY) state.seen[c.id] = c.created_time;
      if (first || c.from?.id === PAGE) continue; // свої відповіді сторінки не рахуємо
      fresh++;
      const cat = category(item);
      cnt[cat]++;
      const msg = (c.message || "").trim();
      const why = cat === "other" ? "під постом, що не є голосуванням" : (msg && IMPORTANT.test(msg) ? "питання / ключове слово" : "");
      if (why) {
        cnt.important++;
        important.push({ cat, why, msg: msg || `(без тексту: ${c.attachment?.type || "стікер/фото"})`, post: firstLine(item.text), link: c.permalink_url || item.permalink_url, time: c.created_time });
      }
    }
  }

  // відправка важливих
  let bxErr = "";
  for (const i of important) {
    const label = { vote: "голосування", shorts: "Shorts/Reels", other: "пост сторінки" }[i.cat];
    const text = `💬 FB-коментар (${label}) — ${i.why}\n«${i.msg.slice(0, 400)}»\nПост: ${i.post}\n[URL=${i.link}]Відкрити коментар[/URL]`;
    if (DRY) { console.log("\n" + text); continue; }
    fs.appendFileSync(IMPORTANT_MD, `\n- ${new Date(i.time).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })} · **${label}** · ${i.why}\n  > ${i.msg.replace(/\n/g, " ").slice(0, 400)}\n  Пост: ${i.post} · ${i.link}\n`, "utf8");
    const e = await bitrixNotify(text);
    if (e) bxErr = e;
  }
  if (important.length && bxErr && !DRY) {
    await toast(`FB: ${important.length} важлив. коментар(і)`, important.map((i) => i.msg).join(" | ").slice(0, 180));
  }

  // денний підсумок після 20:00 (або --digest)
  const wantDigest = process.argv.includes("--digest") || (kyivHour() >= 20 && state.lastDigest !== day);
  if (wantDigest && !first && !DRY) {
    const t = state.counts[day];
    const e = await bitrixNotify(`📊 FB-коментарі за ${day}: голосування ${t.vote}, Shorts/Reels ${t.shorts}, інші пости ${t.other}. Важливих надіслано: ${t.important}.`);
    if (e) bxErr ||= e;
    state.lastDigest = day;
  }

  // прибирання стану (>120 днів)
  const cutoff = Date.now() - 120 * 864e5;
  for (const [id, ts] of Object.entries(state.seen)) if (new Date(ts).getTime() < cutoff) delete state.seen[id];
  for (const d of Object.keys(state.counts)) if (new Date(d).getTime() < cutoff) delete state.counts[d];
  if (!DRY) fs.writeFileSync(STATE_FILE, JSON.stringify(state));

  const line = `[${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}] items=${items.length} new=${fresh} important=${important.length}${first ? " (перший запуск: запам'ятовано " + Object.keys(state.seen).length + ")" : ""}${bxErr ? " bitrix_err=" + bxErr : ""}`;
  if (!DRY) fs.appendFileSync(path.join(LOG_DIR, "comments_filter.log"), line + "\n", "utf8");
  console.log(line);
})().catch((e) => {
  const line = `[${new Date().toISOString()}] ❌ ${e.message}`;
  try { fs.appendFileSync(path.join(LOG_DIR, "comments_filter.log"), line + "\n", "utf8"); } catch {}
  console.error(line);
  process.exit(1);
});
