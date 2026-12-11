import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import pg from "pg";
import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";

/* ============ Налаштування ============ */
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? Number(process.env.ADMIN_CHAT_ID) : null;
const PORT = Number(process.env.PORT) || 3000;
// Оплата після того, як адмін натиснув «Прийняти» (переказ на картку + скрін)
const POST_PRICE = Number(process.env.POST_PRICE || process.env.AD_PRICE) || 200; // подача оголошення, грн
const SEARCH_PRICE = Number(process.env.SEARCH_PRICE) || 100; // пошук житла, грн
const PAY_CARD = (process.env.PAY_CARD || "").trim();
const PAY_RECIPIENT = (process.env.PAY_RECIPIENT || "").trim();
// Папка для бази (заявки та опубліковані оголошення). На Render підключіть Disk і вкажіть його шлях
const DATA_DIR = process.env.DATA_DIR || "./data";
// Рядок підключення до безкоштовного Postgres (Neon / Supabase). Якщо задано — файл не використовується
// channel_binding=require з рядка Neon призначений для psql; драйвер pg його не підтримує, тому прибираємо
// sslmode теж прибираємо: SSL вмикається явно в Pool, а sslmode у рядку викликає попередження Node
function cleanDbUrl(raw) {
  const v = (raw || "").trim();
  if (!v) return "";
  try {
    const u = new URL(v);
    u.searchParams.delete("channel_binding");
    u.searchParams.delete("sslmode");
    return u.toString();
  } catch {
    return v;
  }
}
const DATABASE_URL = cleanDbUrl(process.env.DATABASE_URL);
const SEARCH_PAGE = 3; // скільки оголошень показувати за раз
// На Render змінна RENDER_EXTERNAL_URL підставляється автоматично
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
const MAX_PHOTOS = 10;
const COOLDOWN_MS = 60_000; // пауза між заявками від одного користувача
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

if (!BOT_TOKEN) {
  console.error("❌ Не задано BOT_TOKEN");
  process.exit(1);
}
if (!ADMIN_CHAT_ID) {
  console.warn("⚠️ ADMIN_CHAT_ID не задано: заявки не зможуть надійти адміну. Дізнайтесь ID командою /chatid");
}
if (!DATABASE_URL) {
  console.warn("⚠️ DATABASE_URL не задано: база зберігається у файлі й на Render стирається при деплої.");
}
if (!PAY_CARD) {
  console.warn("⚠️ PAY_CARD не задано: після «Прийняти» люди не побачать реквізити для оплати.");
}

const SECRET =
  process.env.WEBHOOK_SECRET ||
  crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 32);

const bot = new Bot(BOT_TOKEN);

bot.use(async (ctx, next) => {
  try { await next(); }
  finally { persistSessions(); }
});

/* ============ Допоміжні функції ============ */
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmtNum = (n) => Number(n).toLocaleString("uk-UA", { maximumFractionDigits: 2 });
const short = (s, n = 24) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/* ============ База ============ */
// requests[id] = { id, kind: "post"|"search", userId, username, d, photos, status, createdAt }
// status: new → accepted (адмін прийняв, чекаємо оплату) → paid; або rejected
// Оголошення (kind "post") зі статусом "paid" — опубліковані й доступні в пошуку.
//
// Зберігання: якщо задано DATABASE_URL — безкоштовний Postgres (Neon / Supabase), дані переживають деплої.
// Якщо ні — JSON-файл у DATA_DIR (на Render без диска він стирається при кожному деплої).
const DB_FILE = path.join(DATA_DIR, "db.json");
let db = { requests: {}, sessions: {}, successStories: {}, successSessions: {} };
let pool = null;
let writeChain = Promise.resolve();

async function loadDb() {
  if (DATABASE_URL) {
    pool = new pg.Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
    pool.on("error", (e) => console.error("pg pool:", e.message));
    await pool.query("CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, value jsonb NOT NULL)");
    const r = await pool.query("SELECT value FROM kv WHERE key = 'db'");
    if (r.rows[0]) db = r.rows[0].value;
    console.log(`✅ База підключена (Postgres), заявок: ${Object.keys(db.requests || {}).length}`);
  } else {
    try {
      db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    } catch {
      /* файлу ще немає — починаємо з порожньої бази */
    }
  }
  if (!db.requests) db.requests = {};
  if (!db.sessions) db.sessions = {};
  if (!db.successStories) db.successStories = {};
  if (!db.successSessions) db.successSessions = {};
  for (const [uid, saved] of Object.entries(db.successSessions)) {
    if (saved && Date.now() - (saved.touched || 0) <= SESSION_TTL_MS) successSessions.set(Number(uid), saved);
  }
  for (const [uid, saved] of Object.entries(db.sessions)) {
    if (!saved || Date.now() - (saved.touched || 0) > SESSION_TTL_MS) continue;
    const mode = saved.mode === "search" ? "search" : "post";
    sessions.set(Number(uid), { ...saved, mode, steps: mode === "search" ? SEARCH_STEPS : STEPS, busy: false, submitting: false, photoTimer: null });
  }
  console.log(`♻️ Відновлено анкет: ${sessions.size}`);
}

function saveDb() {
  if (pool) {
    // записи йдуть по черзі, щоб старіший знімок не перезаписав новіший
    const snapshot = JSON.stringify(db);
    writeChain = writeChain
      .then(() =>
        pool.query(
          "INSERT INTO kv (key, value) VALUES ('db', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [snapshot]
        )
      )
      .catch((e) => console.error("saveDb (postgres):", e.message));
    return;
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error("saveDb:", e.message);
  }
}
const genId = () => {
  let id;
  do id = crypto.randomBytes(3).toString("hex").toUpperCase();
  while (db.requests[id]);
  return id;
};
const priceOf = (kind) => (kind === "search" ? SEARCH_PRICE : POST_PRICE);
// Остання прийнята заявка користувача, за яку ще чекаємо оплату
const awaitingPayment = (userId) =>
  Object.values(db.requests)
    .filter((r) => r.userId === userId && r.status === "accepted")
    .sort((a, b) => (b.acceptedAt || 0) - (a.acceptedAt || 0))[0] || null;

const BTN_BACK = "⬅️ Назад";
const BTN_CANCEL = "❌ Скасувати";

const L = {
  dealType: { rent: "🏠 Здати в оренду", sale: "💰 Продати" },
  propType: {
    flat: "🏢 Квартира",
    house: "🏡 Будинок",
    room: "🚪 Кімната",
    commercial: "🏬 Комерційна",
    land: "🌳 Ділянка",
    other: "✏️ Інше",
  },
  rooms: { 1: "1", 2: "2", 3: "3", 4: "4", 5: "5+" },
  currency: { UAH: "₴ Гривня", USD: "$ Долар", EUR: "€ Євро" },
};
const SYM = { UAH: "грн", USD: "$", EUR: "€" };

/* ============ Кроки анкети ============ */
const STEPS = [
  {
    key: "dealType",
    kind: "choice",
    q: "Що ви хочете зробити з нерухомістю?",
    options: L.dealType,
    perRow: 1,
  },
  {
    key: "propType",
    kind: "choice",
    q: "Який тип нерухомості?",
    options: L.propType,
    perRow: 2,
  },
  {
    key: "propTypeOther",
    kind: "text",
    when: (d) => d.propType === "other",
    q: "✏️ Напишіть, який саме тип нерухомості. Наприклад: гараж, склад, паркомісце, будинок біля озера…",
    min: 2,
    max: 40,
  },
  {
    key: "city",
    kind: "text",
    q: "📍 У якому місті знаходиться об’єкт?",
    min: 2,
    max: 60,
  },
  {
    key: "address",
    kind: "text",
    q: "🗺 Вкажіть район або адресу (вулиця, номер будинку):",
    min: 3,
    max: 150,
  },
  {
    key: "rooms",
    kind: "choice",
    when: (d) => ["flat", "house"].includes(d.propType),
    q: "🛏 Скільки кімнат?",
    options: L.rooms,
    perRow: 5,
  },
  {
    key: "area",
    kind: "number",
    q: "📐 Яка загальна площа (у м²)? Наприклад: 54 або 54.5",
    max: 1_000_000,
  },
  {
    key: "floor",
    kind: "text",
    when: (d) => ["flat", "room", "commercial"].includes(d.propType),
    skippable: true,
    q: "🏢 Який поверх і скільки всього поверхів у будинку? Наприклад: 3/9",
    max: 20,
  },
  {
    key: "price",
    kind: "number",
    q: (d) =>
      d.dealType === "rent"
        ? "💵 Яка ціна оренди за місяць? Введіть число:"
        : "💵 Яка ціна продажу? Введіть число:",
    max: 10_000_000_000,
  },
  {
    key: "currency",
    kind: "choice",
    q: "💱 У якій валюті ціна?",
    options: L.currency,
    perRow: 3,
  },
  {
    key: "description",
    kind: "text",
    skippable: true,
    q: "📝 Додайте короткий опис: стан, меблі, техніка, умови для орендарів тощо. Або натисніть «Пропустити».",
    max: 1500,
  },
  {
    key: "photos",
    kind: "photos",
    skippable: true,
    q: `📷 Надішліть до ${MAX_PHOTOS} фото. Коли додасте всі — натисніть «Готово». Можна пропустити.`,
  },
  {
    key: "contact",
    kind: "contact",
    q: "📞 Як з вами зв’язатися? Натисніть кнопку нижче, щоб поділитися номером, або напишіть номер телефону чи @username.",
  },
];

/* ============ Кроки пошуку ============ */
const SEARCH_STEPS = [
  {
    key: "dealType",
    kind: "choice",
    q: "🔎 Що ви шукаєте?",
    options: { rent: "🏠 Оренда", sale: "💰 Купівля" },
    perRow: 1,
  },
  {
    key: "propType",
    kind: "choice",
    q: "Який тип нерухомості?",
    options: { any: "🔍 Будь-який", ...L.propType },
    perRow: 2,
  },
  {
    key: "city",
    kind: "text",
    q: "📍 У якому місті шукаєте?",
    min: 2,
    max: 60,
  },
  {
    key: "rooms",
    kind: "choice",
    when: (d) => ["any", "flat", "house"].includes(d.propType),
    skippable: true,
    q: "🛏 Скільки кімнат? Або натисніть «Пропустити» — покажу будь-які.",
    options: L.rooms,
    perRow: 5,
  },
  {
    key: "priceMax",
    kind: "number",
    skippable: true,
    q: (d) =>
      d.dealType === "rent"
        ? "💵 Максимальна ціна оренди за місяць? Введіть число або натисніть «Пропустити»."
        : "💵 Максимальна ціна? Введіть число або натисніть «Пропустити».",
    max: 10_000_000_000,
  },
  {
    key: "currency",
    kind: "choice",
    when: (d) => d.priceMax !== undefined,
    q: "💱 У якій валюті ця ціна?",
    options: L.currency,
    perRow: 3,
  },
  {
    key: "wishes",
    kind: "text",
    skippable: true,
    q: "💬 Опишіть свої побажання: район, поверх, з тваринами чи ні, меблі, термін, бюджет — що завгодно. Або натисніть «Пропустити».",
    max: 800,
  },
  {
    key: "contact",
    kind: "contact",
    q: "📞 Як з вами зв’язатися? Натисніть кнопку нижче, щоб поділитися номером, або напишіть номер телефону чи @username.",
  },
];

const active = (step, d) => !step.when || step.when(d);
const qText = (step, d) => (typeof step.q === "function" ? step.q(d) : step.q);

function findNext(state, from) {
  for (let i = from + 1; i < state.steps.length; i++) if (active(state.steps[i], state.d)) return i;
  return state.steps.length;
}
function findPrev(state, from) {
  for (let i = from - 1; i >= 0; i--) if (active(state.steps[i], state.d)) return i;
  return -1;
}
function progress(state) {
  let n = 0;
  let total = 0;
  for (let i = 0; i < state.steps.length; i++) {
    if (!active(state.steps[i], state.d)) continue;
    total++;
    if (i <= state.i) n++;
  }
  return { n, total };
}
function buildData(state) {
  const out = {};
  for (const step of state.steps) {
    if (step.kind === "photos") continue;
    if (active(step, state.d) && state.d[step.key] !== undefined) out[step.key] = state.d[step.key];
  }
  return out;
}

/* ============ Сесії ============ */
const sessions = new Map();
const successSessions = new Map();
const lastSubmit = new Map();
const searchCache = new Map(); // userId -> { ids, shown, touched } — результати пошуку для «Показати ще»

setInterval(() => {
  const now = Date.now();
  for (const [uid, s] of sessions) {
    if (now - s.touched > SESSION_TTL_MS) {
      clearTimeout(s.photoTimer);
      sessions.delete(uid);
    }
  }
  for (const [uid, r] of searchCache) {
    if (now - r.touched > SESSION_TTL_MS) searchCache.delete(uid);
  }
}, 30 * 60 * 1000).unref();

function persistSessions() {
  db.sessions = Object.fromEntries([...sessions.entries()].map(([uid, s]) => [uid, {
    mode: s.mode, i: s.i, d: s.d, photos: s.photos, lastMsgId: s.lastMsgId,
    photoMsgId: s.photoMsgId, replyKb: s.replyKb, photoLimitShown: s.photoLimitShown,
    touched: Date.now(),
  }]));
  db.successSessions = Object.fromEntries([...successSessions.entries()].map(([uid, state]) => [uid, { ...state, touched: Date.now() }]));
  saveDb();
}

function getState(ctx) {
  const s = ctx.from ? sessions.get(ctx.from.id) : null;
  if (s) s.touched = Date.now();
  return s || null;
}
async function withLock(state, fn, ctx) {
  if (state.busy) {
    if (ctx) await ctx.reply("⏳ Зачекайте, я ще обробляю попередню дію.").catch(() => {});
    return;
  }
  state.busy = true;
  try {
    await fn();
  } finally {
    state.busy = false;
  }
}

/* ============ Форматування оголошення ============ */
function formatListing(d, photosCount, { showPhotos = true } = {}) {
  const lines = [];
  const propLabel = d.propType === "other" && d.propTypeOther ? `✏️ ${esc(d.propTypeOther)}` : L.propType[d.propType];
  lines.push(`${L.dealType[d.dealType]} · ${propLabel}`);
  lines.push(`📍 <b>${esc(d.city)}</b>, ${esc(d.address)}`);
  if (d.rooms) lines.push(`🛏 Кімнат: ${L.rooms[d.rooms]}`);
  lines.push(`📐 Площа: ${fmtNum(d.area)} м²`);
  if (d.floor) lines.push(`🏢 Поверх: ${esc(d.floor)}`);
  lines.push(`💵 Ціна: <b>${fmtNum(d.price)} ${SYM[d.currency]}${d.dealType === "rent" ? " / міс" : ""}</b>`);
  if (d.description) lines.push(`\n📝 ${esc(d.description)}`);
  lines.push(`\n📞 Контакт: ${esc(d.contact)}`);
  if (showPhotos) lines.push(`📷 Фото: ${photosCount || "немає"}`);
  return lines.join("\n");
}

// Параметри пошуку (для заявки на пошук)
function formatCriteria(c) {
  const lines = [
    `${c.dealType === "rent" ? "🏠 Оренда" : "💰 Купівля"} · ${c.propType === "any" ? "будь-який тип" : L.propType[c.propType]}`,
    `📍 ${esc(c.city)}`,
  ];
  if (c.rooms) lines.push(`🛏 Кімнат: ${L.rooms[c.rooms]}`);
  if (c.priceMax) lines.push(`💵 До ${fmtNum(c.priceMax)} ${SYM[c.currency]}`);
  if (c.wishes) lines.push(`💬 Побажання: ${esc(c.wishes)}`);
  if (c.contact) lines.push(`📞 Контакт: ${esc(c.contact)}`);
  return lines.join("\n");
}

const menuKb = () =>
  new InlineKeyboard()
    .text(`📝 Подати оголошення · ${fmtNum(POST_PRICE)} грн`, "begin")
    .row()
    .text(`🔎 Шукати житло · ${fmtNum(SEARCH_PRICE)} грн`, "search")
    .row()
    .text("🎉 Успішні угоди", "success:list")
    .row()
    .text("🏡 Я знайшов житло", "success:new");

/* ============ Показ кроків ============ */
async function clearKb(ctx, ids) {
  for (const id of ids) {
    if (!id) continue;
    await ctx.api
      .editMessageReplyMarkup(ctx.chat.id, id, { reply_markup: { inline_keyboard: [] } })
      .catch(() => {});
  }
}

async function dropReplyKb(ctx, state) {
  state.replyKb = false;
  try {
    const m = await ctx.api.sendMessage(ctx.chat.id, "✅", { reply_markup: { remove_keyboard: true } });
    await ctx.api.deleteMessage(ctx.chat.id, m.message_id).catch(() => {});
  } catch {
    /* не критично */
  }
}

async function ask(ctx, state) {
  await clearKb(ctx, [state.lastMsgId, state.photoMsgId]);
  state.lastMsgId = null;
  state.photoMsgId = null;
  clearTimeout(state.photoTimer);

  if (state.i >= state.steps.length) return showSummary(ctx, state);

  const step = state.steps[state.i];
  if (state.replyKb && step.kind !== "contact") await dropReplyKb(ctx, state);

  const { n, total } = progress(state);
  const text = `<i>Крок ${n} з ${total}</i>\n\n${esc(qText(step, state.d))}`;
  const hasBack = findPrev(state, state.i) >= 0;

  if (step.kind === "contact") {
    const rk = new Keyboard().requestContact("📱 Поділитися моїм номером").row();
    if (ctx.from.username) rk.text(`✉️ Використати @${ctx.from.username}`).row();
    if (hasBack) rk.text(BTN_BACK);
    rk.text(BTN_CANCEL).resized();
    const m = await ctx.reply(text, { parse_mode: "HTML", reply_markup: rk });
    state.replyKb = true;
    state.lastMsgId = m.message_id;
    return;
  }

  const kb = new InlineKeyboard();
  if (step.kind === "choice") {
    let c = 0;
    for (const [val, label] of Object.entries(step.options)) {
      kb.text(label, `c:${step.key}:${val}`);
      if (++c % step.perRow === 0) kb.row();
    }
    if (c % step.perRow !== 0) kb.row();
  }
  if (step.skippable) kb.text("➡️ Пропустити", "nav:skip").row();
  if (hasBack) kb.text(BTN_BACK, "nav:back");
  kb.text(BTN_CANCEL, "nav:cancel");

  const m = await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  state.lastMsgId = m.message_id;
}

async function showSummary(ctx, state) {
  state.i = state.steps.length;
  const text =
    state.mode === "search"
      ? `<b>Перевірте ваш запит на пошук:</b>\n\n${formatCriteria(buildData(state))}\n\nВсе вірно?`
      : `<b>Перевірте ваше оголошення:</b>\n\n${formatListing(buildData(state), state.photos.length)}\n\nВсе вірно?`;
  const kb = new InlineKeyboard()
    .text("✅ Надіслати", "submit")
    .row()
    .text(BTN_BACK, "nav:back")
    .text("🔄 Заповнити заново", "restart")
    .row()
    .text(BTN_CANCEL, "nav:cancel");
  const m = await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
  state.lastMsgId = m.message_id;
}

async function startFlow(ctx, mode = "post") {
  const old = sessions.get(ctx.from.id);
  if (old) clearTimeout(old.photoTimer);
  const state = {
    mode, // "post" — подача оголошення, "search" — пошук житла
    steps: mode === "search" ? SEARCH_STEPS : STEPS,
    i: 0,
    d: {},
    photos: [],
    lastMsgId: null,
    photoMsgId: null,
    photoTimer: null,
    replyKb: false,
    busy: false,
    touched: Date.now(),
  };
  sessions.set(ctx.from.id, state);
  await ask(ctx, state);
}

async function cancelFlow(ctx, state) {
  await clearKb(ctx, [state.lastMsgId, state.photoMsgId]);
  clearTimeout(state.photoTimer);
  if (state.replyKb) await dropReplyKb(ctx, state);
  sessions.delete(ctx.from.id);
  await ctx.reply("❌ Заповнення скасовано. Щоб почати знову — натисніть кнопку нижче.", {
    reply_markup: menuKb(),
  });
}

async function advance(ctx, state, key, value) {
  if (value === undefined) delete state.d[key];
  else state.d[key] = value;
  state.i = findNext(state, state.i);
  await ask(ctx, state);
}

async function handleNav(ctx, state, action) {
  if (action === "cancel") return cancelFlow(ctx, state);
  if (action === "back") {
    const p = findPrev(state, state.i);
    if (p < 0) return;
    state.i = p;
    return ask(ctx, state);
  }
  const step = state.steps[state.i];
  if (!step) return;
  if (action === "skip" && step.skippable) return advance(ctx, state, step.key, undefined);
  if (action === "photos" && step.kind === "photos") return advance(ctx, state, step.key, undefined);
}

/* ============ Команди ============ */
const priv = bot.chatType("private");

bot.command("chatid", (ctx) =>
  ctx.reply(`ID цього чату: <code>${ctx.chat.id}</code>`, { parse_mode: "HTML" })
);

priv.command("start", async (ctx) => {
  const old = getState(ctx);
  if (old) {
    clearTimeout(old.photoTimer);
    sessions.delete(ctx.from.id);
  }
  await ctx.reply(
    "👋 Вітаю! Це бот для оренди та продажу нерухомості.\n\n" +
      `📝 Подати оголошення — ${fmtNum(POST_PRICE)} грн. Поставлю кілька простих запитань, це займе 2–3 хвилини.\n` +
      `🔎 Шукати житло — ${fmtNum(SEARCH_PRICE)} грн. Оберете параметри, а я підберу оголошення.\n\n` +
      "Після перевірки адміністратором ми зв’яжемося з вами.\n\nЩо робимо?",
    { reply_markup: menuKb() }
  );
});

priv.command("new", async (ctx) => startFlow(ctx, "post"));
priv.command("search", async (ctx) => startFlow(ctx, "search"));
priv.command("stories", async (ctx) => showSuccessStories(ctx.api, ctx.chat.id));

priv.command("cancel", async (ctx) => {
  const state = getState(ctx);
  if (!state) return ctx.reply("Немає активної анкети. Щоб подати оголошення — /start");
  await cancelFlow(ctx, state);
});

bot.callbackQuery(["begin", "restart"], async (ctx) => {
  await safeAnswerCallback(ctx);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  // «Заповнити заново» лишає той самий режим (оголошення / пошук)
  const mode = ctx.callbackQuery.data === "restart" ? getState(ctx)?.mode || "post" : "post";
  await startFlow(ctx, mode);
});

bot.callbackQuery("search", async (ctx) => {
  await safeAnswerCallback(ctx);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  await startFlow(ctx, "search");
});

async function safeAnswerCallback(ctx, options) {
  try { await ctx.answerCallbackQuery(options); }
  catch (e) {
    const message = e?.description || e?.message || String(e);
    if (!/query is too old|response timeout expired|query ID is invalid/i.test(message)) console.error("answerCallbackQuery:", message);
  }
}

/* ============ Кнопки анкети ============ */
const STALE = { text: "Сесія застаріла. Натисніть /start", show_alert: true };

bot.callbackQuery(/^c:(\w+):(\w+)$/, async (ctx) => {
  const state = getState(ctx);
  if (!state) return safeAnswerCallback(ctx, STALE);
  const [, key, val] = ctx.match;
  const step = state.steps[state.i];
  if (!step || step.key !== key || step.kind !== "choice" || !(val in step.options)) {
    return safeAnswerCallback(ctx);
  }
  await safeAnswerCallback(ctx);
  await withLock(state, async () => {
    const label = step.options[val];
    const msg = ctx.callbackQuery.message;
    await ctx
      .editMessageText(`${msg.text}\n\n✅ ${label}`, { entities: msg.entities })
      .catch(() => {});
    state.lastMsgId = null;
    await advance(ctx, state, key, val);
  }, ctx);
});

bot.callbackQuery(/^nav:(back|skip|cancel|photos)$/, async (ctx) => {
  const state = getState(ctx);
  if (!state) return safeAnswerCallback(ctx, STALE);
  await safeAnswerCallback(ctx);
  await withLock(state, () => handleNav(ctx, state, ctx.match[1]), ctx);
});

/* ============ Текстові відповіді користувача ============ */
function parseNumber(text) {
  const t = text.replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const v = Number(t);
  return v > 0 ? v : null;
}

function parseContact(text) {
  const t = text.trim();
  if (/^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(t)) return "@" + t.replace(/^@/, "");
  const digits = t.replace(/\D/g, "");
  if (/^\+?[\d\s\-().]{9,20}$/.test(t) && digits.length >= 9 && digits.length <= 15) {
    return (t.startsWith("+") || digits.startsWith("380") ? "+" : "") + digits;
  }
  return null;
}

async function relayToAdmin(ctx, text) {
  if (!ADMIN_CHAT_ID) return ctx.reply("Щоб подати оголошення, натисніть /start");
  const u = ctx.from;
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Користувач";
  const userLine = `👤 <a href="tg://user?id=${u.id}">${esc(name)}</a>${u.username ? ` (@${esc(u.username)})` : ""} · ID <code>${u.id}</code>`;
  try {
    await ctx.api.sendMessage(
      ADMIN_CHAT_ID,
      `💬 <b>Повідомлення від користувача</b>\n${userLine}\n\n${esc(text.slice(0, 1000))}`,
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("💬 Відповісти", `a:re:0:${u.id}`),
      }
    );
    await ctx.reply("✅ Ваше повідомлення передано адміністратору.\nЩоб подати оголошення — натисніть /start");
  } catch (e) {
    console.error("relayToAdmin:", e.message);
    await ctx.reply("Щоб подати оголошення, натисніть /start");
  }
}

async function onUserText(ctx) {
  const text = ctx.msg.text.trim();
  const successState = successSessions.get(ctx.from.id);
  if (successState) {
    successState.touched = Date.now();
    if (text === "/cancel" || text === "❌ Скасувати") {
      successSessions.delete(ctx.from.id);
      saveDb();
      return ctx.reply("Форму скасовано.", { reply_markup: menuKb() });
    }
    if (successState.step === "details") {
      if (text.length < 4 || text.length > 300) return ctx.reply("Опишіть коротко: місто та яку квартиру знайшли (до 300 символів).");
      successState.details = text;
      successState.step = "review";
      saveDb();
      return ctx.reply("💬 Тепер напишіть короткий відгук: як усе пройшло? (до 500 символів)");
    }
    if (successState.step === "review") {
      if (text.length < 3 || text.length > 500) return ctx.reply("Відгук має бути від 3 до 500 символів.");
      successState.review = text;
      successState.step = "photo";
      saveDb();
      return ctx.reply("📷 Можете додати фото ключів або житла. Або пропустіть цей крок.", {
        reply_markup: new InlineKeyboard().text("➡️ Пропустити фото", "success:skipphoto").row().text("❌ Скасувати", "success:cancel")
      });
    }
    if (successState.step === "photo") return ctx.reply("Надішліть фото або натисніть «Пропустити фото».");
  }
  const state = getState(ctx);
  if (!state) return relayToAdmin(ctx, text);

  if (text === BTN_CANCEL) return withLock(state, () => handleNav(ctx, state, "cancel"));
  if (text === BTN_BACK) return withLock(state, () => handleNav(ctx, state, "back"));

  if (state.i >= state.steps.length) {
    return ctx.reply("Скористайтеся кнопками під підсумком 👆");
  }
  const step = state.steps[state.i];

  return withLock(state, async () => {
    switch (step.kind) {
      case "choice":
        return ctx.reply("Оберіть варіант за допомогою кнопок вище 👆");
      case "photos":
        return ctx.reply("Надішліть фото або натисніть кнопку «Пропустити» / «Готово» 👆");
      case "text": {
        if (text.length < (step.min || 1)) return ctx.reply("Занадто коротка відповідь. Спробуйте ще раз.");
        if (text.length > step.max) return ctx.reply(`Занадто довго — максимум ${step.max} символів.`);
        return advance(ctx, state, step.key, text);
      }
      case "number": {
        const v = parseNumber(text);
        if (v === null || v > step.max) {
          return ctx.reply("Введіть, будь ласка, число, наприклад: 45000 або 54.5");
        }
        return advance(ctx, state, step.key, v);
      }
      case "contact": {
        let value = null;
        if (text.startsWith("✉️ Використати") && ctx.from.username) value = "@" + ctx.from.username;
        else value = parseContact(text);
        if (!value) {
          return ctx.reply(
            "Не вдалося розпізнати контакт. Введіть номер телефону (наприклад +380501234567) або @username, чи скористайтеся кнопками."
          );
        }
        return advance(ctx, state, step.key, value);
      }
    }
  });
}

priv.on("message:contact", async (ctx) => {
  const state = getState(ctx);
  if (!state) return ctx.reply("Щоб подати оголошення, натисніть /start");
  const step = state.steps[state.i];
  if (!step || step.kind !== "contact") return;
  const c = ctx.msg.contact;
  if (c.user_id && c.user_id !== ctx.from.id) {
    return ctx.reply("Будь ласка, поділіться саме своїм номером або напишіть його вручну.");
  }
  const phone = "+" + c.phone_number.replace(/\D/g, "");
  await withLock(state, () => advance(ctx, state, step.key, phone));
});

/* ============ Скрін оплати ============ */
const kindLabel = (kind) => (kind === "search" ? "пошук" : "оголошення");

async function forwardReceipt(ctx, kind, fileId) {
  if (!ADMIN_CHAT_ID) return ctx.reply("Щоб почати, натисніть /start");
  const u = ctx.from;
  const req = awaitingPayment(u.id); // заявка, за яку чекаємо оплату (з бази, тож переживає перезапуск)
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Користувач";
  const caption =
    `🧾 <b>Скрін оплати${req ? ` · ${kindLabel(req.kind)} #${esc(req.id)}` : ""}</b>\n` +
    `👤 <a href="tg://user?id=${u.id}">${esc(name)}</a>${u.username ? ` (@${esc(u.username)})` : ""} · ID <code>${u.id}</code>` +
    (req ? `\n💳 Очікується ${fmtNum(priceOf(req.kind))} грн` : "\n⚠️ Активної заявки, що чекає оплати, не знайдено");
  const kb = new InlineKeyboard();
  if (req) kb.text("✅ Оплату підтверджено", `a:pd:${req.id}:${u.id}`).row();
  kb.text("💬 Відповісти", `a:re:${req ? req.id : "0"}:${u.id}`);
  const opts = { caption, parse_mode: "HTML", reply_markup: kb };
  try {
    if (kind === "photo") await ctx.api.sendPhoto(ADMIN_CHAT_ID, fileId, opts);
    else await ctx.api.sendDocument(ADMIN_CHAT_ID, fileId, opts);
    if (req) {
      req.receiptAt = Date.now();
      saveDb();
    }
    await ctx.reply("✅ Скрін отримано. Адміністратор перевірить оплату — і я одразу напишу вам.");
  } catch (e) {
    console.error("forwardReceipt:", e.message);
    await ctx.reply("Не вдалося надіслати скрін. Спробуйте ще раз трохи пізніше.");
  }
}

priv.on("message:document", async (ctx) => {
  if (getState(ctx)) return ctx.reply("Спочатку завершіть заповнення анкети або натисніть /cancel.");
  const doc = ctx.msg.document;
  const okType = doc.mime_type === "application/pdf" || (doc.mime_type || "").startsWith("image/");
  if (!okType) return ctx.reply("Надішліть скріншот переказу (фото) або PDF-файл.");
  return forwardReceipt(ctx, "document", doc.file_id);
});

priv.on("message:photo", async (ctx) => {
  const successState = successSessions.get(ctx.from.id);
  if (successState && successState.step === "photo") {
    successState.photoId = ctx.msg.photo[ctx.msg.photo.length - 1].file_id;
    await submitSuccessStory(ctx.api, ctx.from.id, successState);
    return;
  }
  const state = getState(ctx);
  if (!state) {
    const sizes = ctx.msg.photo;
    return forwardReceipt(ctx, "photo", sizes[sizes.length - 1].file_id);
  }
  const step = state.steps[state.i];
  if (!step || step.kind !== "photos") {
    return ctx.reply("Фото знадобляться на кроці «Фото». Поки що дайте відповідь на поточне питання 🙂");
  }
  if (state.photos.length >= MAX_PHOTOS) {
    if (!state.photoLimitShown) {
      state.photoLimitShown = true;
      await ctx.reply(`Максимум ${MAX_PHOTOS} фото. Натисніть «Готово», щоб продовжити.`);
    }
    return;
  }
  const sizes = ctx.msg.photo;
  state.photos.push(sizes[sizes.length - 1].file_id);

  clearTimeout(state.photoTimer);
  state.photoTimer = setTimeout(async () => {
    const text = `📷 Додано фото: <b>${state.photos.length}</b> з ${MAX_PHOTOS}`;
    const kb = new InlineKeyboard().text("✅ Готово", "nav:photos");
    try {
      if (state.photoMsgId) {
        await ctx.api
          .editMessageText(ctx.chat.id, state.photoMsgId, text, { parse_mode: "HTML", reply_markup: kb })
          .catch(() => {});
      } else {
        const m = await ctx.api.sendMessage(ctx.chat.id, text, { parse_mode: "HTML", reply_markup: kb });
        state.photoMsgId = m.message_id;
      }
    } catch (e) {
      console.error("photo status:", e.message);
    }
  }, 600);
});

/* ============ Надсилання заявки адміну ============ */
async function sendToAdmin(api, user, id, d, photos, mode = "post") {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Користувач";
  const userLine = `👤 Від: <a href="tg://user?id=${user.id}">${esc(name)}</a>${user.username ? ` (@${esc(user.username)})` : ""} · ID <code>${user.id}</code>`;
  const cap = `📎 Фото до заявки #${id}`;

  if (photos.length === 1) {
    await api.sendPhoto(ADMIN_CHAT_ID, photos[0], { caption: cap });
  } else if (photos.length > 1) {
    await api.sendMediaGroup(
      ADMIN_CHAT_ID,
      photos.map((f, i) => ({ type: "photo", media: f, ...(i === 0 ? { caption: cap } : {}) }))
    );
  }

  const kb = new InlineKeyboard()
    .text("✅ Прийняти", `a:ok:${id}:${user.id}`)
    .text("❌ Відхилити", `a:no:${id}:${user.id}`)
    .row()
    .text("💬 Відповісти", `a:re:${id}:${user.id}`);

  const body =
    mode === "search"
      ? `🔎 <b>Запит на пошук #${id}</b> (${fmtNum(SEARCH_PRICE)} грн)\n\n${formatCriteria(d)}`
      : `🆕 <b>Нова заявка #${id}</b> (${fmtNum(POST_PRICE)} грн)\n\n${formatListing(d, photos.length)}`;
  await api.sendMessage(ADMIN_CHAT_ID, `${body}\n\n${userLine}`, { parse_mode: "HTML", reply_markup: kb });
}

bot.callbackQuery("submit", async (ctx) => {
  const state = getState(ctx);
  if (!state || state.i < state.steps.length) return safeAnswerCallback(ctx, STALE);
  if (state.submitting) return safeAnswerCallback(ctx);
  if (!ADMIN_CHAT_ID) {
    return safeAnswerCallback(ctx, { text: "Бот ще не налаштований. Спробуйте пізніше.", show_alert: true });
  }
  const last = lastSubmit.get(ctx.from.id) || 0;
  if (Date.now() - last < COOLDOWN_MS) {
    return safeAnswerCallback(ctx, {
      text: "Зачекайте хвилину перед наступною заявкою.",
      show_alert: true,
    });
  }

  state.submitting = true;
  const id = genId();
  const data = buildData(state);
  try {
    await sendToAdmin(ctx.api, ctx.from, id, data, state.photos, state.mode);
  } catch (e) {
    console.error("sendToAdmin:", e.message);
    state.submitting = false;
    return safeAnswerCallback(ctx, { text: "Не вдалося надіслати. Спробуйте ще раз трохи пізніше.", show_alert: true });
  }

  db.requests[id] = {
    id,
    kind: state.mode,
    userId: ctx.from.id,
    username: ctx.from.username || null,
    d: data,
    photos: state.photos,
    status: "new",
    createdAt: Date.now(),
  };
  saveDb();

  lastSubmit.set(ctx.from.id, Date.now());
  await safeAnswerCallback(ctx);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  clearTimeout(state.photoTimer);
  sessions.delete(ctx.from.id);
  await ctx.reply(
    state.mode === "search"
      ? `✅ Дякуємо! Ваш запит №${id} надіслано на розгляд.\nМи зв’яжемося з вами найближчим часом.`
      : `✅ Дякуємо! Ваше оголошення №${id} надіслано на розгляд.\nМи зв’яжемося з вами найближчим часом.`,
    { reply_markup: menuKb() }
  );
});

/* ============ Пошук по опублікованих оголошеннях ============ */
const norm = (s) => String(s).toLowerCase().replace(/[’`ʼ]/g, "'").trim();

function matches(l, c) {
  if (l.kind !== "post" || l.status !== "paid" || !l.d) return false;
  const d = l.d;
  if (d.dealType !== c.dealType) return false;
  if (c.propType !== "any" && d.propType !== c.propType) return false;
  const a = norm(d.city);
  const b = norm(c.city);
  if (!a.includes(b) && !b.includes(a)) return false;
  if (c.rooms && d.rooms !== c.rooms) return false;
  if (c.priceMax && (d.currency !== c.currency || d.price > c.priceMax)) return false;
  return true;
}

// Шукає оголошення за критеріями і надсилає користувачу (викликається після підтвердження оплати)
async function runSearch(api, userId, c) {
  const ids = Object.values(db.requests)
    .filter((l) => matches(l, c))
    .sort((x, y) => (y.paidAt || 0) - (x.paidAt || 0))
    .map((l) => l.id);
  searchCache.set(userId, { ids, shown: 0, touched: Date.now() });

  if (!ids.length) {
    await api.sendMessage(
      userId,
      `😕 За вашим запитом поки немає оголошень:\n\n${formatCriteria({ ...c, contact: undefined })}\n\n` +
        "Щойно з’являться підходящі — зв’яжіться з нами, і ми підкажемо.",
      { parse_mode: "HTML", reply_markup: menuKb() }
    );
    return;
  }
  await api.sendMessage(userId, `🔎 Знайдено оголошень: <b>${ids.length}</b>`, { parse_mode: "HTML" });
  await showResults(api, userId);
}

async function showResults(api, userId) {
  const r = searchCache.get(userId);
  if (!r) {
    return api.sendMessage(userId, "Результати застаріли. Щоб почати новий пошук — натисніть /start");
  }
  r.touched = Date.now();
  const batch = r.ids
    .slice(r.shown, r.shown + SEARCH_PAGE)
    .map((id) => db.requests[id])
    .filter(Boolean);
  r.shown += SEARCH_PAGE;

  for (const l of batch) {
    const photos = (l.photos || []).slice(0, 4);
    try {
      if (photos.length === 1) await api.sendPhoto(userId, photos[0]);
      else if (photos.length > 1) {
        await api.sendMediaGroup(userId, photos.map((f) => ({ type: "photo", media: f })));
      }
    } catch (e) {
      console.error("search photos:", e.message);
    }
    await api.sendMessage(userId, `🏷 <b>№${l.id}</b>\n${formatListing(l.d, 0, { showPhotos: false })}`, {
      parse_mode: "HTML",
    });
  }

  const left = r.ids.length - r.shown;
  const kb = new InlineKeyboard();
  if (left > 0) kb.text(`➡️ Показати ще (${left})`, "s:more").row();
  kb.text("🔎 Новий пошук", "search");
  await api.sendMessage(userId, left > 0 ? "Це ще не все 👇" : "Це всі оголошення за вашим запитом.", {
    reply_markup: kb,
  });
}

bot.callbackQuery("s:more", async (ctx) => {
  await safeAnswerCallback(ctx);
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  await showResults(ctx.api, ctx.from.id);
});


/* ============ Успішні угоди ============ */
function successId() {
  let id;
  do id = crypto.randomBytes(3).toString("hex").toUpperCase();
  while (db.successStories[id]);
  return id;
}

async function startSuccessFlow(ctx) {
  successSessions.set(ctx.from.id, {
    step: "details", details: "", review: "", photoId: null,
    name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "Користувач",
    username: ctx.from.username || null, createdAt: Date.now(), touched: Date.now(),
  });
  saveDb();
  await ctx.reply(
    "🎉 <b>Поділіться успішною угодою!</b>\n\nНапишіть місто та яку квартиру/оголошення ви знайшли через наш канал. Не вказуйте особисті телефони чи точну адресу.",
    { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Скасувати", "success:cancel") }
  );
}

async function submitSuccessStory(api, userId, state) {
  if (!ADMIN_CHAT_ID) {
    await api.sendMessage(userId, "Зараз форма недоступна. Спробуйте пізніше.");
    successSessions.delete(userId);
    saveDb();
    return;
  }
  const id = successId();
  const story = {
    id, userId, name: state.name, username: state.username,
    details: state.details, review: state.review, photoId: state.photoId,
    status: "pending", createdAt: Date.now(),
  };
  db.successStories[id] = story;
  try {
    if (story.photoId) await api.sendPhoto(ADMIN_CHAT_ID, story.photoId, { caption: `📷 Фото до історії #${id}` });
    const who = `👤 ${esc(story.name)}${story.username ? ` (@${esc(story.username)})` : ""} · ID <code>${userId}</code>`;
    const body = `🎉 <b>Нова історія успішної угоди #${id}</b>\n\n🏠 ${esc(story.details)}\n\n💬 ${esc(story.review)}\n\n${who}`;
    const kb = new InlineKeyboard()
      .text("✅ Опублікувати в боті", `success:approve:${id}`)
      .text("❌ Відхилити", `success:reject:${id}`);
    await api.sendMessage(ADMIN_CHAT_ID, body, { parse_mode: "HTML", reply_markup: kb });
    successSessions.delete(userId);
    saveDb();
    await api.sendMessage(userId, "✅ Дякуємо! Історію передано адміністратору на перевірку. Після підтвердження вона з’явиться в розділі «Успішні угоди».", { reply_markup: menuKb() });
  } catch (e) {
    delete db.successStories[id];
    console.error("submitSuccessStory:", e.message);
    await api.sendMessage(userId, "Не вдалося надіслати історію. Спробуйте ще раз пізніше.");
  }
}

async function showSuccessStories(api, chatId) {
  const stories = Object.values(db.successStories || {})
    .filter((x) => x.status === "approved")
    .sort((a, b) => (b.approvedAt || 0) - (a.approvedAt || 0))
    .slice(0, 10);
  if (!stories.length) {
    await api.sendMessage(chatId, "🎉 Поки що немає опублікованих історій. Будьте першими — натисніть «🏡 Я знайшов житло»!", { reply_markup: menuKb() });
    return;
  }
  await api.sendMessage(chatId, "🎉 <b>Успішні угоди</b>\n\nРеальні історії людей, які знайшли житло через наші оголошення:", { parse_mode: "HTML" });
  for (const story of stories) {
    if (story.photoId) await api.sendPhoto(chatId, story.photoId).catch((e) => console.error("story photo:", e.message));
    const who = story.username ? `@${esc(story.username)}` : esc(story.name || "Клієнт");
    await api.sendMessage(chatId, `🏡 <b>${esc(story.details)}</b>\n\n💬 «${esc(story.review)}»\n\n— ${who}`, { parse_mode: "HTML" });
  }
  await api.sendMessage(chatId, "Хочете поділитися своєю історією?", {
    reply_markup: new InlineKeyboard().text("🏡 Я знайшов житло", "success:new").row().text("⬅️ Головне меню", "success:home")
  });
}

bot.callbackQuery("success:new", async (ctx) => {
  await safeAnswerCallback(ctx);
  if (ctx.chat.type !== "private") return;
  await startSuccessFlow(ctx);
});
bot.callbackQuery("success:list", async (ctx) => {
  await safeAnswerCallback(ctx);
  await showSuccessStories(ctx.api, ctx.chat.id);
});
bot.callbackQuery("success:home", async (ctx) => {
  await safeAnswerCallback(ctx);
  await ctx.reply("Головне меню 👇", { reply_markup: menuKb() });
});
bot.callbackQuery("success:cancel", async (ctx) => {
  await safeAnswerCallback(ctx);
  successSessions.delete(ctx.from.id);
  saveDb();
  await ctx.reply("Форму скасовано.", { reply_markup: menuKb() });
});
bot.callbackQuery("success:skipphoto", async (ctx) => {
  await safeAnswerCallback(ctx);
  const state = successSessions.get(ctx.from.id);
  if (!state || state.step !== "photo") return;
  await submitSuccessStory(ctx.api, ctx.from.id, state);
});
bot.callbackQuery(/^success:(approve|reject):([A-F0-9]+)$/, async (ctx) => {
  if (!ADMIN_CHAT_ID || ctx.chat?.id !== ADMIN_CHAT_ID) return safeAnswerCallback(ctx);
  const [, action, id] = ctx.match;
  const story = db.successStories[id];
  if (!story || story.status !== "pending") return safeAnswerCallback(ctx, { text: "Цю історію вже опрацьовано.", show_alert: true });
  if (action === "approve") {
    story.status = "approved";
    story.approvedAt = Date.now();
    await safeAnswerCallback(ctx, { text: "Історію опубліковано в боті!" });
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard().text("✅ Опубліковано", "noop") });
    await safeSend(ctx.api, story.userId, "🎉 Вашу історію підтверджено! Вона вже доступна в розділі «Успішні угоди».");
  } else {
    story.status = "rejected";
    await safeAnswerCallback(ctx, { text: "Історію відхилено." });
    await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard().text("❌ Відхилено", "noop") });
    await safeSend(ctx.api, story.userId, "Дякуємо за історію! На жаль, цього разу її не вдалося опублікувати.");
  }
  saveDb();
});

/* ============ Адмін-чат ============ */
async function safeSend(api, userId, text) {
  try {
    await api.sendMessage(userId, text, { parse_mode: "HTML" });
    return true;
  } catch (e) {
    console.error("safeSend:", e.message);
    return false;
  }
}

const adminName = (u) => short([u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || "адмін");

function statusKb(label, name, id, uid) {
  return new InlineKeyboard()
    .text(`${label} · ${name}`, "noop")
    .row()
    .text("💬 Відповісти", `a:re:${id}:${uid}`);
}

bot.callbackQuery("noop", (ctx) => safeAnswerCallback(ctx));

bot.callbackQuery(/^a:(ok|no|re|pd):(\w+):(\d+)$/, async (ctx) => {
  if (!ADMIN_CHAT_ID || ctx.chat?.id !== ADMIN_CHAT_ID) return safeAnswerCallback(ctx);
  const [, act, id, uid] = ctx.match;
  const userId = Number(uid);
  const msg = ctx.callbackQuery.message;

  if (act === "re") {
    await safeAnswerCallback(ctx);
    const title = id === "0" ? "Відповідь користувачу" : `Відповідь щодо заявки #${id}`;
    await ctx.api.sendMessage(
      ADMIN_CHAT_ID,
      `💬 <b>${title}</b>\nНапишіть текст у відповідь на це повідомлення — бот передасть його користувачу.\n\n<code>ref:re:${id}:${userId}:${msg.message_id}</code>`,
      {
        parse_mode: "HTML",
        reply_parameters: { message_id: msg.message_id },
        reply_markup: { force_reply: true, input_field_placeholder: "Текст відповіді" },
      }
    );
    return;
  }

  // pd: адмін підтвердив, що гроші надійшли
  if (act === "pd") {
    const firstPd = msg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || "";
    const req = db.requests[id];
    if (!firstPd.startsWith("a:pd:") || !req || req.status !== "accepted") {
      return safeAnswerCallback(ctx, { text: "Цю оплату вже опрацьовано", show_alert: true });
    }
    req.status = "paid";
    req.paidAt = Date.now();
    saveDb();
    await safeAnswerCallback(ctx, { text: "Оплату підтверджено" });
    await ctx.editMessageReplyMarkup({ reply_markup: statusKb("✅ Оплачено", adminName(ctx.from), id, userId) });
    if (req.kind === "search") {
      await safeSend(ctx.api, userId, `✅ Оплату підтверджено, дякуємо! Ось що я знайшов за вашим запитом №${esc(id)}:`);
      try {
        await runSearch(ctx.api, userId, req.d);
      } catch (e) {
        console.error("runSearch:", e.message);
        await ctx.api.sendMessage(ADMIN_CHAT_ID, `⚠️ Не вдалося надіслати результати пошуку #${id} (можливо, користувач заблокував бота).`);
      }
    } else {
      const ok = await safeSend(
        ctx.api,
        userId,
        `✅ Оплату підтверджено, дякуємо! Ваше оголошення №${esc(id)} опубліковано й тепер доступне в пошуку.`
      );
      if (!ok) {
        await ctx.api.sendMessage(ADMIN_CHAT_ID, "⚠️ Не вдалося повідомити користувача (можливо, він заблокував бота).", {
          reply_parameters: { message_id: msg.message_id },
        });
      }
    }
    return;
  }

  // ok / no: перевіряємо, що заявку ще ніхто не опрацював
  const firstBtn = msg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || "";
  if (!firstBtn.startsWith("a:ok:")) {
    return safeAnswerCallback(ctx, { text: "Цю заявку вже опрацьовано", show_alert: true });
  }

  if (act === "ok") {
    await safeAnswerCallback(ctx, { text: "Прийнято" });
    await ctx.editMessageReplyMarkup({ reply_markup: statusKb("✅ Прийнято", adminName(ctx.from), id, userId) });
    // запам'ятовуємо, що заявка прийнята й чекає оплати (заявки, створені до цього оновлення, теж підхоплюються)
    let req = db.requests[id];
    if (!req) req = db.requests[id] = { id, kind: "post", userId, d: null, photos: [], createdAt: Date.now() };
    req.status = "accepted";
    req.acceptedAt = Date.now();
    saveDb();
    const price = priceOf(req.kind);
    const isSearch = req.kind === "search";
    const payText = PAY_CARD
      ? `\n\n💳 ${isSearch ? "Вартість пошуку" : "Для публікації оплатіть"}: <b>${fmtNum(price)} грн</b>.\n` +
        `Переведіть на картку:\n<code>${esc(PAY_CARD)}</code>` +
        (PAY_RECIPIENT ? `\nОтримувач: ${esc(PAY_RECIPIENT)}` : "") +
        `\nУ призначенні платежу вкажіть: <code>${esc(id)}</code>` +
        `\n\n📸 Після оплати надішліть сюди <b>скріншот переказу</b> — і все.`
      : "\n\nМи зв’яжемося з вами найближчим часом.";
    const ok = await safeSend(
      ctx.api,
      userId,
      `✅ ${isSearch ? `Ваш запит на пошук №${esc(id)} прийнято.` : `Ваше оголошення №${esc(id)} прийнято.`}${payText}`
    );
    if (!ok) {
      await ctx.api.sendMessage(ADMIN_CHAT_ID, "⚠️ Не вдалося повідомити користувача (можливо, він заблокував бота).", {
        reply_parameters: { message_id: msg.message_id },
      });
    }
    return;
  }

  // no: питаємо причину
  await safeAnswerCallback(ctx);
  await ctx.api.sendMessage(
    ADMIN_CHAT_ID,
    `❌ <b>Відхилення заявки #${id}</b>\nНапишіть причину у відповідь на це повідомлення (або «-», щоб відхилити без причини).\n\n<code>ref:no:${id}:${userId}:${msg.message_id}</code>`,
    {
      parse_mode: "HTML",
      reply_parameters: { message_id: msg.message_id },
      reply_markup: { force_reply: true, input_field_placeholder: "Причина відхилення" },
    }
  );
});

// Повертає true, якщо повідомлення оброблено як відповідь адміна
async function onAdminText(ctx) {
  const rep = ctx.msg.reply_to_message;
  if (!rep || rep.from?.id !== ctx.me.id || !rep.text) return false;
  const m = rep.text.match(/ref:(re|no):(\w+):(\d+):(\d+)/);
  if (!m) return false;
  const [, kind, id, uid, cardId] = m;
  const userId = Number(uid);
  const text = ctx.msg.text.trim();
  const replyTo = { reply_parameters: { message_id: ctx.msg.message_id } };

  if (kind === "re") {
    const head = id === "0" ? "💬 <b>Повідомлення від адміністратора:</b>" : `💬 <b>Відповідь щодо заявки №${esc(id)}:</b>`;
    const ok = await safeSend(ctx.api, userId, `${head}\n\n${esc(text)}`);
    await ctx.reply(ok ? "✅ Надіслано користувачу" : "⚠️ Не вдалося доставити (користувач міг заблокувати бота)", replyTo);
    return true;
  }

  // кінд "no" — відхилення з причиною
  const reason = text === "-" ? "" : `\nПричина: ${esc(text)}`;
  if (db.requests[id] && db.requests[id].status !== "paid") {
    db.requests[id].status = "rejected";
    saveDb();
  }
  const ok = await safeSend(ctx.api, userId, `❌ На жаль, ваше оголошення №${esc(id)} не прийнято.${reason}`);
  await ctx.api
    .editMessageReplyMarkup(ADMIN_CHAT_ID, Number(cardId), {
      reply_markup: statusKb("❌ Відхилено", adminName(ctx.from), id, userId),
    })
    .catch(() => {});
  await ctx.reply(ok ? "✅ Відхилення надіслано користувачу" : "⚠️ Заявку відхилено, але користувачу доставити не вдалося", replyTo);
  return true;
}

/* ============ Диспетчер текстових повідомлень ============ */
bot.on("message:text", async (ctx) => {
  if (ADMIN_CHAT_ID && ctx.chat.id === ADMIN_CHAT_ID) {
    if (await onAdminText(ctx)) return;
  }
  if (ctx.chat.type !== "private") return;
  return onUserText(ctx);
});

bot.catch((err) => {
  console.error("Помилка бота:", err.error?.message || err.message || err);
});

/* ============ Запуск ============ */
async function main() {
  await loadDb();
  await bot.init();
  await bot.api.setMyCommands([
    { command: "start", description: "Почати" },
    { command: "new", description: "Подати оголошення" },
    { command: "search", description: "Шукати житло" },
    { command: "cancel", description: "Скасувати заповнення" },
  ]);

  if (PUBLIC_URL) {
    const app = express();
    app.use(express.json());
    app.get("/", (_req, res) => res.send("OK"));
    app.post("/webhook", webhookCallback(bot, "express", { secretToken: SECRET }));
    await new Promise((resolve) => app.listen(PORT, "0.0.0.0", resolve));
    await bot.api.setWebhook(`${PUBLIC_URL}/webhook`, {
      secret_token: SECRET,
      allowed_updates: ["message", "callback_query"],
    });
    console.log(`✅ Вебхук встановлено: ${PUBLIC_URL}/webhook (порт ${PORT})`);
  } else {
    await bot.api.deleteWebhook();
    console.log("✅ Запущено в режимі long polling (локально)");
    bot.start({ allowed_updates: ["message", "callback_query"] });
  }
}

main().catch((e) => {
  console.error("Не вдалося запустити бота:", e);
  process.exit(1);
});
