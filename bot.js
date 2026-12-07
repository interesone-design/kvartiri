import crypto from "node:crypto";
import express from "express";
import { Bot, InlineKeyboard, Keyboard, webhookCallback } from "grammy";

/* ============ Налаштування ============ */
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? Number(process.env.ADMIN_CHAT_ID) : null;
const PORT = Number(process.env.PORT) || 3000;
// Оплата після прийняття оголошення адміном
const AD_PRICE = Number(process.env.AD_PRICE) || 300; // грн
const PAY_CARD = (process.env.PAY_CARD || "").trim();
const PAY_RECIPIENT = (process.env.PAY_RECIPIENT || "").trim();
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

const SECRET =
  process.env.WEBHOOK_SECRET ||
  crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 32);

const bot = new Bot(BOT_TOKEN);

/* ============ Допоміжні функції ============ */
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmtNum = (n) => Number(n).toLocaleString("uk-UA", { maximumFractionDigits: 2 });
const short = (s, n = 24) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const genId = () => crypto.randomBytes(3).toString("hex").toUpperCase();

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

const active = (step, d) => !step.when || step.when(d);
const qText = (step, d) => (typeof step.q === "function" ? step.q(d) : step.q);

function findNext(state, from) {
  for (let i = from + 1; i < STEPS.length; i++) if (active(STEPS[i], state.d)) return i;
  return STEPS.length;
}
function findPrev(state, from) {
  for (let i = from - 1; i >= 0; i--) if (active(STEPS[i], state.d)) return i;
  return -1;
}
function progress(state) {
  let n = 0;
  let total = 0;
  for (let i = 0; i < STEPS.length; i++) {
    if (!active(STEPS[i], state.d)) continue;
    total++;
    if (i <= state.i) n++;
  }
  return { n, total };
}
function buildData(state) {
  const out = {};
  for (const step of STEPS) {
    if (step.kind === "photos") continue;
    if (active(step, state.d) && state.d[step.key] !== undefined) out[step.key] = state.d[step.key];
  }
  return out;
}

/* ============ Сесії ============ */
const sessions = new Map();
const lastSubmit = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [uid, s] of sessions) {
    if (now - s.touched > SESSION_TTL_MS) {
      clearTimeout(s.photoTimer);
      sessions.delete(uid);
    }
  }
}, 30 * 60 * 1000).unref();

function getState(ctx) {
  const s = ctx.from ? sessions.get(ctx.from.id) : null;
  if (s) s.touched = Date.now();
  return s || null;
}
async function withLock(state, fn) {
  if (state.busy) return;
  state.busy = true;
  try {
    await fn();
  } finally {
    state.busy = false;
  }
}

/* ============ Форматування оголошення ============ */
function formatListing(d, photosCount) {
  const lines = [];
  lines.push(`${L.dealType[d.dealType]} · ${L.propType[d.propType]}`);
  lines.push(`📍 <b>${esc(d.city)}</b>, ${esc(d.address)}`);
  if (d.rooms) lines.push(`🛏 Кімнат: ${L.rooms[d.rooms]}`);
  lines.push(`📐 Площа: ${fmtNum(d.area)} м²`);
  if (d.floor) lines.push(`🏢 Поверх: ${esc(d.floor)}`);
  lines.push(`💵 Ціна: <b>${fmtNum(d.price)} ${SYM[d.currency]}${d.dealType === "rent" ? " / міс" : ""}</b>`);
  if (d.description) lines.push(`\n📝 ${esc(d.description)}`);
  lines.push(`\n📞 Контакт: ${esc(d.contact)}`);
  lines.push(`📷 Фото: ${photosCount || "немає"}`);
  return lines.join("\n");
}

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

  if (state.i >= STEPS.length) return showSummary(ctx, state);

  const step = STEPS[state.i];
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
  state.i = STEPS.length;
  const text =
    `<b>Перевірте ваше оголошення:</b>\n\n${formatListing(buildData(state), state.photos.length)}\n\nВсе вірно?`;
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

async function startFlow(ctx) {
  const old = sessions.get(ctx.from.id);
  if (old) clearTimeout(old.photoTimer);
  const state = {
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
    reply_markup: new InlineKeyboard().text("📝 Подати оголошення", "begin"),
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
  const step = STEPS[state.i];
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
    "👋 Вітаю! Це бот для подання оголошень про оренду та продаж нерухомості.\n\n" +
      "Я поставлю кілька простих запитань — це займе 2–3 хвилини. " +
      "Після перевірки адміністратором ми зв’яжемося з вами.\n\nГотові почати?",
    { reply_markup: new InlineKeyboard().text("📝 Подати оголошення", "begin") }
  );
});

priv.command("new", async (ctx) => startFlow(ctx));

priv.command("cancel", async (ctx) => {
  const state = getState(ctx);
  if (!state) return ctx.reply("Немає активної анкети. Щоб подати оголошення — /start");
  await cancelFlow(ctx, state);
});

bot.callbackQuery(["begin", "restart"], async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  await startFlow(ctx);
});

/* ============ Кнопки анкети ============ */
const STALE = { text: "Сесія застаріла. Натисніть /start", show_alert: true };

bot.callbackQuery(/^c:(\w+):(\w+)$/, async (ctx) => {
  const state = getState(ctx);
  if (!state) return ctx.answerCallbackQuery(STALE);
  const [, key, val] = ctx.match;
  const step = STEPS[state.i];
  if (!step || step.key !== key || step.kind !== "choice" || !(val in step.options)) {
    return ctx.answerCallbackQuery();
  }
  await ctx.answerCallbackQuery();
  await withLock(state, async () => {
    const label = step.options[val];
    const msg = ctx.callbackQuery.message;
    await ctx
      .editMessageText(`${msg.text}\n\n✅ ${label}`, { entities: msg.entities })
      .catch(() => {});
    state.lastMsgId = null;
    await advance(ctx, state, key, val);
  });
});

bot.callbackQuery(/^nav:(back|skip|cancel|photos)$/, async (ctx) => {
  const state = getState(ctx);
  if (!state) return ctx.answerCallbackQuery(STALE);
  await ctx.answerCallbackQuery();
  await withLock(state, () => handleNav(ctx, state, ctx.match[1]));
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
  const state = getState(ctx);
  if (!state) return relayToAdmin(ctx, text);

  if (text === BTN_CANCEL) return withLock(state, () => handleNav(ctx, state, "cancel"));
  if (text === BTN_BACK) return withLock(state, () => handleNav(ctx, state, "back"));

  if (state.i >= STEPS.length) {
    return ctx.reply("Скористайтеся кнопками під підсумком оголошення 👆");
  }
  const step = STEPS[state.i];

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
  const step = STEPS[state.i];
  if (!step || step.kind !== "contact") return;
  const c = ctx.msg.contact;
  if (c.user_id && c.user_id !== ctx.from.id) {
    return ctx.reply("Будь ласка, поділіться саме своїм номером або напишіть його вручну.");
  }
  const phone = "+" + c.phone_number.replace(/\D/g, "");
  await withLock(state, () => advance(ctx, state, step.key, phone));
});

/* ============ Скрін оплати ============ */
const payAwait = new Map(); // userId -> номер оголошення, за яке чекаємо оплату

async function forwardReceipt(ctx, kind, fileId) {
  if (!ADMIN_CHAT_ID) return ctx.reply("Щоб подати оголошення, натисніть /start");
  const u = ctx.from;
  const id = payAwait.get(u.id);
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Користувач";
  const caption =
    `🧾 <b>Скрін оплати${id ? ` · оголошення #${esc(id)}` : ""}</b>\n` +
    `👤 <a href="tg://user?id=${u.id}">${esc(name)}</a>${u.username ? ` (@${esc(u.username)})` : ""} · ID <code>${u.id}</code>` +
    `\n💳 Очікується ${fmtNum(AD_PRICE)} грн`;
  const opts = {
    caption,
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("💬 Відповісти", `a:re:${id || "0"}:${u.id}`),
  };
  try {
    if (kind === "photo") await ctx.api.sendPhoto(ADMIN_CHAT_ID, fileId, opts);
    else await ctx.api.sendDocument(ADMIN_CHAT_ID, fileId, opts);
    await ctx.reply("✅ Скрін отримано. Адміністратор перевірить оплату й напише вам.");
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
  const state = getState(ctx);
  if (!state) {
    const sizes = ctx.msg.photo;
    return forwardReceipt(ctx, "photo", sizes[sizes.length - 1].file_id);
  }
  const step = STEPS[state.i];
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
async function sendToAdmin(api, user, id, d, photos) {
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

  await api.sendMessage(
    ADMIN_CHAT_ID,
    `🆕 <b>Нова заявка #${id}</b>\n\n${formatListing(d, photos.length)}\n\n${userLine}`,
    { parse_mode: "HTML", reply_markup: kb }
  );
}

bot.callbackQuery("submit", async (ctx) => {
  const state = getState(ctx);
  if (!state || state.i < STEPS.length) return ctx.answerCallbackQuery(STALE);
  if (state.submitting) return ctx.answerCallbackQuery();
  if (!ADMIN_CHAT_ID) {
    return ctx.answerCallbackQuery({ text: "Бот ще не налаштований. Спробуйте пізніше.", show_alert: true });
  }
  const last = lastSubmit.get(ctx.from.id) || 0;
  if (Date.now() - last < COOLDOWN_MS) {
    return ctx.answerCallbackQuery({
      text: "Зачекайте хвилину перед наступною заявкою.",
      show_alert: true,
    });
  }

  state.submitting = true;
  const id = genId();
  try {
    await sendToAdmin(ctx.api, ctx.from, id, buildData(state), state.photos);
  } catch (e) {
    console.error("sendToAdmin:", e.message);
    state.submitting = false;
    return ctx.answerCallbackQuery({ text: "Не вдалося надіслати. Спробуйте ще раз трохи пізніше.", show_alert: true });
  }

  lastSubmit.set(ctx.from.id, Date.now());
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
  clearTimeout(state.photoTimer);
  sessions.delete(ctx.from.id);
  await ctx.reply(
    `✅ Дякуємо! Ваше оголошення №${id} надіслано на розгляд.\nМи зв’яжемося з вами найближчим часом.`,
    { reply_markup: new InlineKeyboard().text("📝 Подати ще одне", "begin") }
  );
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

bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery());

bot.callbackQuery(/^a:(ok|no|re):(\w+):(\d+)$/, async (ctx) => {
  if (!ADMIN_CHAT_ID || ctx.chat?.id !== ADMIN_CHAT_ID) return ctx.answerCallbackQuery();
  const [, act, id, uid] = ctx.match;
  const userId = Number(uid);
  const msg = ctx.callbackQuery.message;

  if (act === "re") {
    await ctx.answerCallbackQuery();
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

  // ok / no: перевіряємо, що заявку ще ніхто не опрацював
  const firstBtn = msg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || "";
  if (!firstBtn.startsWith("a:ok:")) {
    return ctx.answerCallbackQuery({ text: "Цю заявку вже опрацьовано", show_alert: true });
  }

  if (act === "ok") {
    await ctx.answerCallbackQuery({ text: "Прийнято" });
    await ctx.editMessageReplyMarkup({ reply_markup: statusKb("✅ Прийнято", adminName(ctx.from), id, userId) });
    const payText = PAY_CARD
      ? `\n\n💳 Для публікації оплатіть <b>${fmtNum(AD_PRICE)} грн</b> на картку:\n<code>${esc(PAY_CARD)}</code>` +
        (PAY_RECIPIENT ? `\nОтримувач: ${esc(PAY_RECIPIENT)}` : "") +
        `\nУ призначенні платежу вкажіть: <code>${esc(id)}</code>` +
        `\n\n📸 Після оплати надішліть сюди <b>скріншот переказу</b> — і все.`
      : "\n\nМи зв’яжемося з вами найближчим часом.";
    const ok = await safeSend(ctx.api, userId, `✅ Ваше оголошення №${esc(id)} прийнято.${payText}`);
    if (ok && PAY_CARD) payAwait.set(userId, id);
    if (!ok) {
      await ctx.api.sendMessage(ADMIN_CHAT_ID, "⚠️ Не вдалося повідомити користувача (можливо, він заблокував бота).", {
        reply_parameters: { message_id: msg.message_id },
      });
    }
    return;
  }

  // no: питаємо причину
  await ctx.answerCallbackQuery();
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
  await bot.init();
  await bot.api.setMyCommands([
    { command: "start", description: "Почати" },
    { command: "new", description: "Подати оголошення" },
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
