/**
 * Запис на тренування: бекенд для сайту Вікторії (Cloudflare Worker + база D1).
 *
 * Що робить:
 *  - приймає заявки з сайту і зберігає їх у базі;
 *  - віддає сайту зайняті години;
 *  - дає адмінці керувати записами, закривати час і змінювати графік;
 *  - (необовʼязково) пише власниці в Telegram про нову заявку.
 *
 * Налаштування: див. README.md поруч. У коді нічого міняти не треба.
 * Змінні в Cloudflare: ADMIN_PASSWORD (Secret), TG_TOKEN і TG_CHAT (необовʼязково).
 * База: D1, привʼязана до воркера під іменем DB. Таблиці створюються самі.
 */

const TZ = 'Europe/Kyiv';
const DURATION_MIN = 60;            // тривалість тренування
const HORIZON_DAYS = 120;           // на скільки днів уперед можна записатись
const MAX_PENDING_PER_CONTACT = 2;  // скільки непідтверджених заявок може мати одна людина
const T = ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00'];
const DEFAULT_SCHEDULE = { 0: T, 1: T, 2: T, 3: T, 4: T, 5: T, 6: T };
const COLS = ['id', 'created', 'date', 'time', 'status', 'type', 'name', 'contact', 'age', 'exp', 'goal', 'health', 'note'];

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };

let ready = false;

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      await init(env);
      if (req.method === 'GET') {
        const a = new URL(req.url).searchParams.get('action');
        return json(a === 'state' ? await state(env) : { ok: true, hello: 'viktori-coach api' });
      }
      if (req.method !== 'POST') return json(err('bad', 'Некоректний запит.'), 405);
      let b;
      try { b = JSON.parse(await req.text()); } catch (x) { return json(err('bad', 'Некоректний запит.')); }
      if (!b || typeof b !== 'object') return json(err('bad', 'Некоректний запит.'));
      return json(b.action === 'book' ? await book(env, ctx, b) : await admin(env, b));
    } catch (x) {
      return json(err('server', 'Помилка на сервері: ' + (x && x.message)));
    }
  }
};

/* ---------- база ---------- */

async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, created TEXT, date TEXT, time TEXT, status TEXT, type TEXT, name TEXT, contact TEXT, age TEXT, exp TEXT, goal TEXT, health TEXT, note TEXT)'),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS slot_once ON bookings(date, time) WHERE status IN ('pending','confirmed','blocked')"),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)')
  ]);
  ready = true;
}

async function insert(env, r) {
  r.id = crypto.randomUUID().slice(0, 8);
  r.created = nowStr();
  const vals = COLS.map(c => r[c] == null ? '' : String(r[c]));
  try {
    await env.DB.prepare('INSERT INTO bookings (' + COLS.join(',') + ') VALUES (' + COLS.map(() => '?').join(',') + ')').bind(...vals).run();
  } catch (x) {
    if (/UNIQUE|constraint/i.test(String(x && x.message))) return false;  // хтось встиг раніше
    throw x;
  }
  return true;
}

const allRows = async (env, from) =>
  (await env.DB.prepare('SELECT ' + COLS.join(',') + ' FROM bookings WHERE date >= ? ORDER BY date, time').bind(from || '0000-00-00').all()).results || [];

async function schedule(env) {
  const row = await env.DB.prepare("SELECT v FROM settings WHERE k = 'schedule'").first();
  if (row) { try { return JSON.parse(row.v); } catch (x) { /* беремо типовий */ } }
  return DEFAULT_SCHEDULE;
}

/* ---------- публічне: стан і заявка ---------- */

async function state(env) {
  const rows = await allRows(env, today());
  return { ok: true, schedule: await schedule(env), busy: busyOf(rows), duration: DURATION_MIN };
}

function busyOf(rows) {
  const out = {};
  rows.forEach(r => { if (r.status !== 'cancelled') (out[r.date] = out[r.date] || []).push(r.time); });
  return out;
}

async function book(env, ctx, b) {
  if (b.website) return { ok: true };                       // пастка для ботів
  const name = clean(b.name, 80), contact = clean(b.contact, 80);
  if (!name) return err('name', 'Напиши, як тебе звати.');
  if (!contact) return err('contact', 'Залиш телефон або нік в Instagram.');
  const slot = await checkSlot(env, b.date, b.time);
  if (slot.error) return slot.error;
  const mine = await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE status = 'pending' AND date >= ? AND lower(contact) = lower(?)").bind(today(), contact).first();
  if (mine && mine.n >= MAX_PENDING_PER_CONTACT) return err('limit', 'У тебе вже є заявки, які Вікторія ще не підтвердила. Дочекайся відповіді.');
  const r = {
    type: b.mode === 'old' ? 'old' : 'new', name, contact,
    age: clean(b.age, 10), exp: clean(b.exp, 40), goal: clean(b.goal, 60),
    health: clean(b.health, 400), note: clean(b.note, 400),
    date: b.date, time: b.time, status: 'pending'
  };
  if (!(await insert(env, r))) return err('taken', 'Цей час щойно зайняли. Обери інший.');
  ctx.waitUntil(notify(env, r));
  return { ok: true };
}

/* ---------- адмінка ---------- */

async function admin(env, b) {
  const pw = String(env.ADMIN_PASSWORD || '');
  if (pw.length < 8) return err('config', 'Спершу задай ADMIN_PASSWORD у налаштуваннях воркера (мінімум 8 символів).');
  if (!same(String(b.password || ''), pw)) { await new Promise(r => setTimeout(r, 1000)); return err('auth', 'Невірний пароль.'); }
  switch (b.action) {
    case 'list': return adminList(env);
    case 'confirm': return setStatus(env, b.id, 'confirmed');
    case 'cancel': return setStatus(env, b.id, 'cancelled');
    case 'delete': return removeRecord(env, b.id);
    case 'block': return block(env, b);
    case 'addClient': return addClient(env, b);
    case 'setSchedule': return setSchedule(env, b.schedule);
    default: return err('bad', 'Невідома дія.');
  }
}

async function adminList(env) {
  return { ok: true, bookings: await allRows(env, addDays(today(), -45)), schedule: await schedule(env), duration: DURATION_MIN, today: today() };
}

async function setStatus(env, id, status) {
  const r = await env.DB.prepare('SELECT id FROM bookings WHERE id = ?').bind(String(id)).first();
  if (!r) return err('nf', 'Запис не знайдено.');
  await env.DB.prepare('UPDATE bookings SET status = ? WHERE id = ?').bind(status, String(id)).run();
  return { ok: true };
}

async function removeRecord(env, id) {
  const r = await env.DB.prepare('SELECT id FROM bookings WHERE id = ?').bind(String(id)).first();
  if (!r) return err('nf', 'Запис не знайдено.');
  await env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(String(id)).run();
  return { ok: true };
}

async function block(env, b) {
  const date = String(b.date || '');
  const bad = checkDate(date);
  if (bad) return bad;
  const sch = await schedule(env);
  const times = b.allDay ? (sch[weekday(date)] || []) : (Array.isArray(b.times) ? b.times : []);
  if (!times.length) return err('bad', 'Нема що закривати: у цей день немає годин у графіку.');
  let n = 0;
  for (const t of times) {
    if (!/^\d{2}:\d{2}$/.test(String(t))) continue;
    if (await insert(env, { date, time: t, status: 'blocked', type: 'block', name: 'Зайнято', contact: '', note: clean(b.note, 200) })) n++;
  }
  return { ok: true, added: n };
}

async function addClient(env, b) {
  const name = clean(b.name, 80);
  if (!name) return err('name', 'Напиши імʼя клієнта.');
  const slot = await checkSlot(env, b.date, b.time, true);
  if (slot.error) return slot.error;
  const ok = await insert(env, { date: b.date, time: b.time, status: 'confirmed', type: 'old', name, contact: clean(b.contact, 80), note: clean(b.note, 400) });
  return ok ? { ok: true } : err('taken', 'Цей час уже зайнятий.');
}

async function setSchedule(env, s) {
  const out = {};
  for (let d = 0; d < 7; d++) {
    const list = ((s || {})[d] || []).map(String);
    for (const t of list) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return err('bad', 'Час має бути у форматі 09:30. Помилка: «' + t + '».');
    out[d] = list.filter((t, i) => list.indexOf(t) === i).sort();
  }
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES ('schedule', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(out)).run();
  return { ok: true, schedule: out };
}

/* ---------- сповіщення ---------- */

async function notify(env, r) {
  if (!env.TG_TOKEN || !env.TG_CHAT) return;
  const L = ['Нова заявка на тренування', r.date + ' о ' + r.time, '', r.name + (r.contact ? ', ' + r.contact : '')];
  if (r.type === 'new') L.push('Новий клієнт' + (r.age ? ', ' + r.age + ' р.' : ''));
  if (r.exp) L.push('Досвід: ' + r.exp);
  if (r.goal) L.push('Ціль: ' + r.goal);
  if (r.health) L.push('Травми/обмеження: ' + r.health);
  if (r.note) L.push('Коментар: ' + r.note);
  L.push('', 'Підтвердити або скасувати можна в адмінці сайту.');
  try {
    await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT, text: L.join('\n') })
    });
  } catch (x) { /* сповіщення не повинно ламати запис */ }
}

/* ---------- дати й службове ---------- */

function kyiv(d) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(d || new Date()).forEach(x => { p[x.type] = x.value; });
  return p;
}
const today = () => { const p = kyiv(); return p.year + '-' + p.month + '-' + p.day; };
const nowStr = () => { const p = kyiv(); return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute; };

function addDays(date, n) {
  const p = date.split('-');
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
function weekday(date) {
  const p = date.split('-');
  return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
}
function checkDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return err('bad', 'Некоректна дата.');
  const p = String(date).split('-');
  if (addDays(date, 0) !== date || +p[1] > 12) return err('bad', 'Некоректна дата.');
  if (date < today() || date > addDays(today(), HORIZON_DAYS)) return err('bad', 'На цю дату записатись не можна.');
  return null;
}
async function checkSlot(env, date, time, allowPast) {
  const bad = checkDate(date);
  if (bad) return { error: bad };
  const sch = await schedule(env);
  if (!/^\d{2}:\d{2}$/.test(String(time)) || (sch[weekday(date)] || []).indexOf(time) < 0) return { error: err('bad', 'Цього часу немає в графіку.') };
  if (!allowPast && (date + ' ' + time) <= nowStr()) return { error: err('bad', 'Цей час уже минув.') };
  return { sch };
}

function same(a, b) {            // порівняння без витоку за часом
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);
const err = (code, message) => ({ ok: false, error: code, message });
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
