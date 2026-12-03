/**
 * voting_sync.js — Фестиваль «Торонто» | Приз глядацьких симпатій
 * Publer → Facebook API → jsonbin.io
 * (без Битрикс24 — всі дані парсимо з тексту поста Publer)
 *
 * Запуск: node voting_sync.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');

// ══════════════════════════════════════════════════════════
//  КОНФІГУРАЦІЯ З .env
// ══════════════════════════════════════════════════════════

const envPath = path.join(__dirname, '.env');
if (!fs.existsSync(envPath)) {
  console.error('ПОМИЛКА: Файл .env не знайдено в ' + __dirname);
  process.exit(1);
}

const cfg = parseEnv(envPath);

const PUBLER_API_KEY      = cfg.PUBLER_API_KEY      || '';
const PUBLER_WORKSPACE_ID = cfg.PUBLER_WORKSPACE_ID || '';
const GITHUB_TOKEN        = cfg.GITHUB_TOKEN        || '';
const GIST_ID             = cfg.GIST_ID             || '';
const PUBLER_FB_ACCOUNT   = cfg.PUBLER_FB_ACCOUNT_ID || '';
const FB_PAGE_TOKEN       = cfg.FB_PAGE_TOKEN       || '';
const FB_PAGE_ID          = cfg.FB_PAGE_ID          || '103044108399553'; // сторінка «Канадська асоціація…»

const THUMB_OVERRIDES = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'thumb_overrides.json'), 'utf8')); }
  catch (_) { return {}; }
})();

const LOG_FILE  = path.join(__dirname, 'logs', 'voting_sync.log');
const LOCK_FILE = path.join(__dirname, 'logs', 'voting_sync.lock');

// Запобігаємо паралельним запускам (два Task Scheduler одночасно)
if (fs.existsSync(LOCK_FILE)) {
  const age = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;
  if (age < 60 * 60 * 1000) { // lockfile молодший 1 години — виходимо
    const ts = new Date().toLocaleString('uk-UA');
    fs.appendFileSync(LOG_FILE, `[${ts}] ⚠ Вже запущено (lock age=${Math.round(age/1000)}s) — пропускаємо\n`);
    process.exit(0);
  }
  fs.unlinkSync(LOCK_FILE); // застарілий lockfile — видаляємо
}
fs.writeFileSync(LOCK_FILE, String(process.pid));
const removeLock = () => { try { fs.unlinkSync(LOCK_FILE); } catch (_) {} };
process.on('exit', removeLock);
process.on('SIGINT', () => { removeLock(); process.exit(130); });
process.on('SIGTERM', () => { removeLock(); process.exit(143); });

// ══════════════════════════════════════════════════════════
//  MEDIA PARSERS — каскадне виявлення thumbnail (стабільні URL)
// ══════════════════════════════════════════════════════════

// imgbb/imgur блокують hotlink (imgbb з 11.2026 віддає 403 + заглушку "upgrade to Pro")
const UNRELIABLE_IMG_HOST = /imgbb\.com|ibb\.co|imgur\.com/i;

const MEDIA_PARSERS = [
  {
    name: 'youtube',
    extract: text => {
      const m = text.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
      return m ? `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg` : null;
    },
  },
  {
    name: 'google_drive',
    extract: text => {
      const m = text.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^&\s]*&)*id=)([A-Za-z0-9_-]{10,})/i);
      return m ? `https://drive.google.com/thumbnail?id=${m[1]}&sz=w640-h360` : null;
    },
  },
  {
    name: 'direct_image',
    extract: text => {
      const m = text.match(/https?:\/\/\S+?\.(?:jpg|jpeg|png|webp|gif)(?:[?#][^\s]*)?/i);
      return (m && !m[0].includes('fbcdn.net') && !UNRELIABLE_IMG_HOST.test(m[0])) ? m[0] : null;
    },
  },
];

// ── ДІАПАЗОН ДАТ ФЕСТИВАЛЮ (береться з .env) ────────────
const DATE_FROM = new Date((cfg.DATE_FROM || '2026-04-21') + 'T00:00:00Z');
const DATE_TO   = new Date((cfg.DATE_TO   || '2026-06-10') + 'T23:59:59Z');

// ── ГОЛОСУВАННЯ (береться з .env) ────────────────────────
const VOTING_NAME     = cfg.VOTING_NAME     || 'Приз глядацьких симпатій';
const VOTING_DEADLINE = cfg.VOTING_DEADLINE || '';

// ══════════════════════════════════════════════════════════
//  ТОЧКА ВХОДУ
// ══════════════════════════════════════════════════════════

(async () => {
  logMsg('=== Старт синхронізації ' + new Date().toLocaleString('uk-UA') + ' ===');

  try {
    // 1. Отримати ВСІ пости з Publer (з пагінацією)
    logMsg('Крок 1: Отримуємо пости з Publer...');
    const allPosts = await publerGetPosts();
    logMsg(`  Всього отримано постів: ${allPosts.length}`);

    // 2. Фільтрація за датою + парсинг тексту
    logMsg('Крок 2: Парсимо та фільтруємо пости...');
    const participants = [];
    let skippedNoLink = 0, skippedDate = 0, skippedFormat = 0;

    for (const post of allPosts) {
      // Потрібна ссылка на Facebook
      if (!post.post_link) { skippedNoLink++; continue; }

      // Фільтр за датою публікації
      const rawDate = post.scheduled_at || post.published_at || post.posted_at
                   || post.created_at   || post.date;
      if (rawDate) {
        const d = new Date(rawDate);
        if (!isNaN(d.getTime()) && (d < DATE_FROM || d > DATE_TO)) {
          skippedDate++;
          continue;
        }
      }

      // Reels від shorts-agent (відео shorts_<dealId>.mp4) — не учасники голосування
      if ((post.media || []).some(m => /\/shorts_\d+\.mp4/i.test(String((m && m.path) || '')))) {
        skippedFormat++;
        continue;
      }

      // Парсимо дані учасника з тексту поста
      const parsed = parsePostText(post.text || '');
      if (!parsed.name) {
        skippedFormat++;
        logMsg(`  ⚠ Пропущено (немає імені): ${(post.text||'').slice(0,80).replace(/\n/g,' ')}`);
        continue;
      }

      // Thumbnail: YouTube/Drive/direct-image у тексті, url та sublinks Publer
      if (!parsed.thumbnail) {
        parsed.thumbnail = extractThumbnailFromPost(post);
      }

      // Унікальний ключ — ID поста Facebook (з URL)
      const fbId = extractFbPostId(post.post_link);
      if (!fbId) { skippedNoLink++; continue; }

      participants.push({
        fbId,
        fbUrl:     normalizeFbUrl(post.post_link),
        name:      parsed.name,
        teacher:   parsed.teacher,
        category:  parsed.category,
        age:       parsed.age,
        thumbnail: parsed.thumbnail, // YouTube thumbnail з тексту поста
        // Пост-посилання на toronto.org.ua = у заявці немає посилання на роботу.
        // Тоді FB-картинка — це афіша фестивалю, а не робота → краще заглушка.
        noWork: !parsed.thumbnail && post.type === 'link'
             && /toronto\.org\.ua/i.test(post.url || ''),
      });
      const thumbSrc = parsed.thumbnail
        ? (parsed.thumbnail.includes('youtube') ? 'youtube'
         : parsed.thumbnail.includes('drive.google') ? 'drive'
         : 'text')
        : 'none-yet';
      logMsg(`  ✓ ${parsed.name} | ${parsed.category} | thumb=${thumbSrc}`);
    }

    logMsg(`  Учасників знайдено: ${participants.length}`);
    logMsg(`  Пропущено: без_ссилки=${skippedNoLink}, поза_датою=${skippedDate}, не_той_формат=${skippedFormat}`);

    if (!participants.length) {
      logMsg('УВАГА: Не знайдено жодного учасника. Перевірте формат постів у Publer.');
      process.exit(0);
    }

    // 3. Facebook API: лайки + превью → GitHub Gist
    logMsg('Крок 3: Запитуємо Facebook та зберігаємо в GitHub Gist...');
    await generateAndSaveScores(participants);

    logMsg('=== Готово! ===');

  } catch (err) {
    logMsg('КРИТИЧНА ПОМИЛКА: ' + err.message);
    console.error(err);
    process.exit(1);
  }
})();


// ══════════════════════════════════════════════════════════
//  ПАРСИНГ ТЕКСТУ ПОСТА PUBLER
// ══════════════════════════════════════════════════════════

function parsePostText(text) {
  // Єдина обов'язкова умова — ім'я учасника
  // Всі інші поля (керівник, вік, номінація) — необов'язкові

  // Ім'я: "Вітаємо [ІМ'Я] з отриманням"
  const nameM = text.match(/Вітаємо\s+(.+?)\s+з\s+отриманням/su);
  const name = nameM ? nameM[1].replace(/\s+/g, ' ').trim() : '';

  // Керівник: необов'язковий, може бути порожнім
  const teacherM = text.match(/Керівник:\s*([^\n💎◆🔹]*)/u);
  const teacher = teacherM ? teacherM[1].replace(/концертмейстер.*/u, '').replace(/,\s*$/, '').trim() : '';

  // Вікова категорія: необов'язкова, беремо до "/" (тільки укр. частина)
  const ageM = text.match(/Вікова категорія:\s*([^\n💎◆🔹/]*)/u);
  const age = ageM ? ageM[1].trim() : '';

  // Номінація: необов'язкова
  const catM = text.match(/Номінація:\s*([^\n💎◆🔹#\\]*)/u);
  const category = catM ? catM[1].trim() : '';

  const thumbnail = extractThumbnailFromText(text);
  return { name, teacher, age, category, thumbnail };
}

function extractFbPostId(url) {
  if (!url) return null;
  // Формат: https://www.facebook.com/103044108399553_1342999154516383
  const m = url.match(/facebook\.com\/[^/]*\/(\d+_\d+)/);
  if (m) return m[1];
  const m2 = url.match(/facebook\.com\/(\d+_\d+)/);
  if (m2) return m2[1];
  // Формат: story_fbid=123&id=456
  const m3 = url.match(/story_fbid=(\d+)/);
  if (m3) return m3[1];
  // Формат після повторної публікації Publer (recovery):
  // https://www.facebook.com/1317340907082208/posts/1578629474286682
  // Перше число — не ID сторінки, тому складаємо PAGE_ID_POST_ID самі.
  const m4 = url.match(/facebook\.com\/[^/?#]+\/posts\/(\d+)/);
  if (m4) return `${FB_PAGE_ID}_${m4[1]}`;
  return null;
}

// Посилання для віджета завжди у стандартному форматі PAGE_ID_POST_ID —
// віджет вміє перетворювати його на адресу, що відкривається в мобільному FB.
function normalizeFbUrl(url) {
  const id = extractFbPostId(url);
  return id && /^\d+_\d+$/.test(id) ? `https://www.facebook.com/${id}` : url;
}


// ══════════════════════════════════════════════════════════
//  FACEBOOK API
// ══════════════════════════════════════════════════════════

// Текст останнього коментаря. Потребує дозволу pages_read_user_content у FB_PAGE_TOKEN;
// без нього FB повертає #200 — тоді тихо віддаємо null (віджет покаже лише кількість).
let fbCommentTextDenied = false;
async function fbGetLastComment(postId) {
  if (fbCommentTextDenied) return null;
  try {
    const r = await (await fetch(
      `https://graph.facebook.com/v25.0/${postId}/comments?fields=message,from{name},created_time&order=reverse_chronological&limit=1&access_token=${FB_PAGE_TOKEN}`
    )).json();
    if (r?.error) {
      if (r.error.code === 200) { fbCommentTextDenied = true; logMsg('  ℹ текст коментарів недоступний (немає pages_read_user_content) — лише кількість'); }
      return null;
    }
    const c = r?.data?.[0];
    return c?.message ? { author: c.from?.name || '', text: c.message.slice(0, 200), time: c.created_time } : null;
  } catch { return null; }
}

async function fbGetPostData(fbUrl) {
  if (!FB_PAGE_TOKEN) return { likes: 0, thumbnail: '' };

  const postId = extractFbPostId(fbUrl);
  if (!postId) {
    logMsg(`  ⚠ fbGetPostData: не вдалося витягти post_id з ${fbUrl}`);
    return { likes: 0, thumbnail: '' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000); // 15 сек timeout

  try {
    const res = await fetch(
      `https://graph.facebook.com/v25.0/${postId}?fields=reactions.summary(true),comments.summary(true).limit(0),full_picture,message,attachments{type,media{image{src}},subattachments{type,url,media{image{src}}}}&access_token=${FB_PAGE_TOKEN}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      logMsg(`  ⚠ FB API HTTP ${res.status} для ${postId}: ${errText.slice(0, 200)}`);
      return { likes: 0, thumbnail: '', message: '' };
    }

    const data = await res.json();

    if (data?.error) {
      logMsg(`  ⚠ FB API error для ${postId}: [${data.error.code}] ${data.error.message}`);
      return { likes: 0, thumbnail: '', message: '' };
    }

    const attach = data?.attachments?.data?.[0];
    const subs   = attach?.subattachments?.data || [];

    // Carousel: ітеруємо subattachments, шукаємо YouTube або не-toronto.org.ua
    // (перший subattachment зазвичай афіша/логотип — пропускаємо)
    let fbThumb = '';
    for (const sub of subs) {
      let subUrl = sub?.url || '';
      try { subUrl = decodeURIComponent(subUrl); } catch {}
      const subImg = sub?.media?.image?.src || '';
      const ytInUrl = subUrl.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
      if (ytInUrl) {
        fbThumb = `https://img.youtube.com/vi/${ytInUrl[1]}/hqdefault.jpg`;
        break;
      }
      const unreliableHost = UNRELIABLE_IMG_HOST.test(decodeURIComponent(subImg + subUrl));
      if (subImg && !subUrl.includes('toronto.org.ua') && !unreliableHost) {
        fbThumb = subImg;
        break;
      }
    }
    if (!fbThumb) {
      // Фолбек лише на надійні картинки — FB-проксі мертвої imgbb-афіші дає порожню картку
      const ok = u => u && !UNRELIABLE_IMG_HOST.test(decodeURIComponent(u));
      const firstOk = subs.map(s => s?.media?.image?.src).find(ok);
      fbThumb = firstOk || (ok(attach?.media?.image?.src) ? attach.media.image.src : '');
    }

    const commentsCount = data?.comments?.summary?.total_count || 0;
    return {
      likes:     data?.reactions?.summary?.total_count || 0,
      thumbnail: fbThumb,
      message:   (data?.message || '').slice(0, 200),
      commentsCount,
      lastComment: commentsCount ? await fbGetLastComment(postId) : null,
    };
  } catch (e) {
    clearTimeout(timer);
    const reason = e.name === 'AbortError' ? 'timeout 15s' : e.message;
    logMsg(`  ⚠ FB API exception для ${postId}: ${reason}`);
    return { likes: 0, thumbnail: '', message: '' };
  }
}


// ══════════════════════════════════════════════════════════
//  MEDIA HELPERS
// ══════════════════════════════════════════════════════════

function extractThumbnailFromText(text) {
  for (const p of MEDIA_PARSERS) {
    const r = p.extract(text || '');
    if (r) return r;
  }
  return '';
}

function extractThumbnailFromPost(post) {
  // sublinks можуть бути рядками або об'єктами {url, images, ...}
  const sublinkUrls = (post.sublinks || []).map(s =>
    typeof s === 'string' ? s : (s && s.url) || ''
  ).filter(Boolean);

  const combined = [post.url || '', post.text || '', ...sublinkUrls].join(' ');
  return extractThumbnailFromText(combined);
}

const MAX_THUMB_BYTES = 50 * 1024; // 50 KB

async function fetchAndCacheThumb(url) {
  if (!url) return '';
  // Стабільні URL — кеш не потрібен
  if (url.startsWith('data:')
   || url.includes('img.youtube.com')
   || url.includes('drive.google.com/thumbnail')) {
    return url;
  }
  // Нестабільні FB CDN URL — завантажуємо і кодуємо у base64
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return url;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_THUMB_BYTES) {
      logMsg(`  ℹ thumb ${(buf.length / 1024).toFixed(0)}KB > ${MAX_THUMB_BYTES / 1024}KB — зберігаємо URL`);
      return url;
    }
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!ct.startsWith('image/')) return ''; // HTML-сторінка замість зображення (imgbb, etc.)
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch (e) {
    clearTimeout(timer);
    logMsg(`  ⚠ fetchAndCacheThumb: ${e.message}`);
    return url;
  }
}

// ══════════════════════════════════════════════════════════
//  SCORES → GITHUB GIST
// ══════════════════════════════════════════════════════════

async function generateAndSaveScores(participants) {
  const scores = {};

  for (const p of participants) {
    const fbData = await fbGetPostData(p.fbUrl);
    // Кешуємо FB CDN URL у base64 щоб thumbnail не протухав між синхронізаціями
    // thumb_overrides.json: {fbId: dataURI} — фото роботи з Bitrix для постів без превʼю (робота лише файлом)
    const rawThumb = THUMB_OVERRIDES[p.fbId] || p.thumbnail || (p.noWork ? '' : fbData.thumbnail);
    const finalThumb = rawThumb ? await fetchAndCacheThumb(rawThumb) : '';
    const thumbType = !finalThumb ? 'none'
      : finalThumb.startsWith('data:') ? 'base64'
      : finalThumb.includes('youtube') ? 'youtube'
      : finalThumb.includes('drive.google') ? 'drive'
      : 'url';
    logMsg(`    thumb=${thumbType} likes=${fbData.likes}`);

    scores[p.fbId] = {
      likes:     fbData.likes,
      thumbnail: finalThumb,
      message:   fbData.message || '',
      comments:  fbData.commentsCount || 0,
      last_comment: fbData.lastComment || null,
      name:      p.name,
      category:  p.category,
      age:       p.age,
      teacher:   p.teacher,
      fb_url:    p.fbUrl,
    };
    await sleep(300);
  }

  // Сортуємо за кількістю лайків
  const sorted = Object.entries(scores).sort((a, b) => b[1].likes - a[1].likes);
  const sortedScores = {};
  sorted.forEach(([id, entry], i) => {
    sortedScores[id] = { ...entry, rank: i + 1 };
  });

  const now  = new Date();
  const next = new Date(now.getTime() + 3600000);

  const output = {
    updated:          now.toISOString(),
    next_update:      next.toISOString(),
    total:            sorted.length,
    voting_name:      VOTING_NAME,
    voting_deadline:  VOTING_DEADLINE,
    date_from:        cfg.DATE_FROM || '',
    date_to:          cfg.DATE_TO   || '',
    scores:           sortedScores,
  };

  const res = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method:  'PATCH',
    headers: {
      'Authorization': `token ${GITHUB_TOKEN}`,
      'Content-Type':  'application/json',
      'Accept':        'application/vnd.github.v3+json',
    },
    body: JSON.stringify({
      // 03.12.2026: Netlify-акаунт зупинено → старі адреси картинок ведуть на GitHub festival-assets
      files: { 'scores.json': { content: JSON.stringify(output).split('https://toronto-festival-assets.netlify.app/').join('https://raw.githubusercontent.com/Toronto2026/festival-assets/main/') } }
    }),
  });

  if (!res.ok) {
    const txt = await res.text();
    logMsg(`  ❌ GitHub Gist HTTP ${res.status}: ${txt.slice(0, 200)}`);
    return;
  }

  logMsg(`  ✅ GitHub Gist оновлено: ${sorted.length} учасників`);
  const top3 = sorted.slice(0, 3).map(([, e]) => `${e.name} (${e.likes} лайків)`);
  if (top3.length) logMsg('  Топ-3: ' + top3.join(', '));
}


// ══════════════════════════════════════════════════════════
//  PUBLER API — повна пагінація
// ══════════════════════════════════════════════════════════

async function publerGetPosts() {
  const allPosts   = [];
  let page         = 1;
  let totalFetched = 0;
  const seenIds    = new Set();

  // Без from/to Publer не віддає найновіші пости, а з from/to ігнорує page
  // і повертає лише першу сотню. Тому йдемо вікнами по 3 дні (≈30 постів у вікні).
  const WINDOW_MS = 3 * 86400000;
  const endMs     = Math.min(DATE_TO.getTime(), Date.now()) + 86400000;
  let winStart    = DATE_FROM.getTime();

  while (winStart <= endMs) {
    const winEnd = winStart + WINDOW_MS;
    const params = new URLSearchParams({
      state:    'published_posted',
      per_page: '100',
      from:     new Date(winStart).toISOString().slice(0, 10),
      to:       new Date(winEnd).toISOString().slice(0, 10),
    });
    winStart = winEnd;
    if (PUBLER_FB_ACCOUNT) params.set('account_ids[]', PUBLER_FB_ACCOUNT);

    const res = await fetch(`https://app.publer.com/api/v1/posts?${params}`, {
      headers: {
        'Authorization':       `Bearer-API ${PUBLER_API_KEY}`,
        'Publer-Workspace-Id': PUBLER_WORKSPACE_ID,
        'Accept':              'application/json',
      },
    });

    if (!res.ok) {
      logMsg(`  Publer HTTP ${res.status}`);
      break;
    }

    const data  = await res.json();
    const posts = data.posts || [];
    if (posts.length >= 100) logMsg(`  ⚠ ≥100 постів у вікні ${params.get('from')}…${params.get('to')} — частину могло бути пропущено`);

    // Вікна перетинаються на межі (to включно) — прибираємо дублікати
    const fresh = posts.filter(p => {
      const id = p.id || p.post_link;
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    totalFetched += fresh.length;
    allPosts.push(...fresh);  // зберігаємо ВСІ пости (фільтрація пізніше)
    logMsg(`  Publer вікно ${page} (${params.get('from')}…${params.get('to')}): ${posts.length} постів | отримано=${totalFetched}`);

    page++;
    await sleep(400);
  }

  return allPosts;
}


// ══════════════════════════════════════════════════════════
//  УТИЛІТИ
// ══════════════════════════════════════════════════════════

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function parseEnv(filePath) {
  const cfg   = {};
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    cfg[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
  }
  return cfg;
}

function logMsg(msg) {
  const line = `[${new Date().toLocaleString('uk-UA')}] ${msg}`;
  console.log(line);
  const logDir = path.dirname(LOG_FILE);
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
}
