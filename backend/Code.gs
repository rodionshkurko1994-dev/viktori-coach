/**
 * Запис на тренування: бекенд для сайту Вікторії (Google Apps Script).
 *
 * Що робить:
 *  - приймає заявки з сайту і кладе їх у Google Таблицю та в Google Calendar «Тренування»;
 *  - віддає сайту зайняті години (із таблиці та з усіх календарів Вікторії);
 *  - дає адмінці сайту керувати записами, закривати час і змінювати графік.
 *
 * Налаштування: див. README.md поруч. Єдине, що треба змінити в коді, це ADMIN_PASSWORD.
 */

const ADMIN_PASSWORD = 'ЗМІНИ-МЕНЕ-НА-ДОВГИЙ-ПАРОЛЬ'; // 12+ символів; це пароль для сторінки /admin/
const TZ = 'Europe/Kyiv';
const CAL_NAME = 'Тренування';       // окремий календар для записів
const SHEET_NAME = 'Записи';
const DURATION_MIN = 60;             // тривалість тренування
const HORIZON_DAYS = 120;            // на скільки днів уперед можна записатись
const MAX_PENDING_PER_CONTACT = 2;   // скільки непідтверджених заявок може мати одна людина
// Подія на весь день у будь-якому календарі Вікторії закриває день, якщо в назві є одне зі слів:
const DAY_OFF_WORDS = /вихідн|відпустк|не працю|зайнят|відпочин/i;

const COLS = ['id', 'created', 'date', 'time', 'status', 'type', 'name', 'contact', 'age', 'exp', 'goal', 'health', 'note', 'eventId'];
const ACTIVE = ['pending', 'confirmed', 'blocked'];
const T = ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00'];
const DEFAULT_SCHEDULE = { 0: T, 1: T, 2: T, 3: T, 4: T, 5: T, 6: T };

/* ---------- вхідні точки ---------- */

function doGet(e) {
  const p = (e && e.parameter) || {};
  return out_(p.action === 'state' ? state_() : { ok: true, hello: 'viktori-coach api' });
}

function doPost(e) {
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (x) { return out_(err_('bad', 'Некоректний запит.')); }
  try {
    return out_(b.action === 'book' ? book_(b) : admin_(b));
  } catch (x) {
    return out_(err_('server', 'Помилка на сервері: ' + x.message));
  }
}

/** Запусти один раз вручну: створить таблицю та календар і попросить дозволи. */
function setup() {
  const sh = sheet_();
  calendar_();
  schedule_();
  Logger.log('Готово. Таблиця із записами: ' + sh.getParent().getUrl());
}

/* ---------- публічне: стан і заявка ---------- */

function state_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('state');
  if (hit) return JSON.parse(hit);
  const sch = schedule_();
  const data = { ok: true, schedule: sch, busy: busy_(rows_(), sch), duration: DURATION_MIN };
  cache.put('state', JSON.stringify(data), 30);
  return data;
}

function book_(b) {
  if (b.website) return { ok: true };                       // пастка для ботів
  const name = clean_(b.name, 80), contact = clean_(b.contact, 80);
  if (!name) return err_('name', 'Напиши, як тебе звати.');
  if (!contact) return err_('contact', 'Залиш телефон або нік в Instagram.');
  const r = {
    type: b.mode === 'old' ? 'old' : 'new', name: name, contact: contact,
    age: clean_(b.age, 10), exp: clean_(b.exp, 40), goal: clean_(b.goal, 60),
    health: clean_(b.health, 400), note: clean_(b.note, 400)
  };
  return withLock_(function () {
    const slot = checkSlot_(b.date, b.time);
    if (slot.error) return slot.error;
    const rows = rows_();
    const mine = rows.filter(function (x) { return x.status === 'pending' && x.contact.toLowerCase() === contact.toLowerCase(); }).length;
    if (mine >= MAX_PENDING_PER_CONTACT) return err_('limit', 'У тебе вже є заявки, які Вікторія ще не підтвердила. Дочекайся відповіді.');
    if ((busy_(rows, slot.sch)[b.date] || []).indexOf(b.time) >= 0) return err_('taken', 'Цей час щойно зайняли. Обери інший.');
    r.date = b.date; r.time = b.time; r.status = 'pending';
    createRecord_(r);
    notify_(r);
    return { ok: true };
  });
}

/* ---------- адмінка ---------- */

function admin_(b) {
  if (ADMIN_PASSWORD.indexOf('ЗМІНИ') === 0) return err_('config', 'Спершу зміни ADMIN_PASSWORD у коді скрипта.');
  if (b.password !== ADMIN_PASSWORD) { Utilities.sleep(1000); return err_('auth', 'Невірний пароль.'); }
  switch (b.action) {
    case 'list': return adminList_();
    case 'confirm': return setStatus_(b.id, 'confirmed');
    case 'cancel': return setStatus_(b.id, 'cancelled');
    case 'delete': return removeRecord_(b.id);
    case 'block': return block_(b);
    case 'addClient': return addClient_(b);
    case 'setSchedule': return setSchedule_(b.schedule);
    default: return err_('bad', 'Невідома дія.');
  }
}

function adminList_() {
  const from = addDays_(todayStr_(), -45);
  const list = rows_().filter(function (r) { return r.date >= from; }).map(pub_);
  list.sort(function (a, b) { return (a.date + a.time) < (b.date + b.time) ? -1 : 1; });
  return { ok: true, bookings: list, schedule: schedule_(), duration: DURATION_MIN, today: todayStr_() };
}

function setStatus_(id, status) {
  return withLock_(function () {
    const r = find_(id);
    if (!r) return err_('nf', 'Запис не знайдено.');
    if (status === 'cancelled') {
      dropEvent_(r.eventId);
      update_(r, { status: 'cancelled', eventId: '' });
    } else {
      const ev = getEvent_(r.eventId);
      if (ev) { ev.setTitle(title_(r.name, 'confirmed')); try { ev.setColor(CalendarApp.EventColor.GREEN); } catch (x) { } }
      update_(r, { status: status });
    }
    return { ok: true };
  });
}

function removeRecord_(id) {
  return withLock_(function () {
    const r = find_(id);
    if (!r) return err_('nf', 'Запис не знайдено.');
    dropEvent_(r.eventId);
    sheet_().deleteRow(r._row);
    return { ok: true };
  });
}

function block_(b) {
  return withLock_(function () {
    const date = String(b.date || '');
    const sch = schedule_();
    const slot = checkDate_(date);
    if (slot) return slot;
    const times = b.allDay ? (sch[weekday_(date)] || []) : (b.times || []);
    if (!times.length) return err_('bad', 'Нема що закривати: у цей день немає годин у графіку.');
    const rows = rows_();
    const busy = busy_(rows, sch)[date] || [];
    let n = 0;
    times.forEach(function (t) {
      if (!/^\d{2}:\d{2}$/.test(t) || busy.indexOf(t) >= 0) return;
      createRecord_({ date: date, time: t, status: 'blocked', type: 'block', name: 'Зайнято', contact: '', note: clean_(b.note, 200) });
      n++;
    });
    return { ok: true, added: n };
  });
}

function addClient_(b) {
  return withLock_(function () {
    const name = clean_(b.name, 80);
    if (!name) return err_('name', 'Напиши імʼя клієнта.');
    const slot = checkSlot_(b.date, b.time, true);
    if (slot.error) return slot.error;
    if ((busy_(rows_(), slot.sch)[b.date] || []).indexOf(b.time) >= 0) return err_('taken', 'Цей час уже зайнятий.');
    createRecord_({ date: b.date, time: b.time, status: 'confirmed', type: 'old', name: name, contact: clean_(b.contact, 80), note: clean_(b.note, 400) });
    return { ok: true };
  });
}

function setSchedule_(s) {
  const clearTimes = {};
  for (let d = 0; d < 7; d++) {
    const list = ((s || {})[d] || []).map(String);
    for (let i = 0; i < list.length; i++) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(list[i])) return err_('bad', 'Час має бути у форматі 09:30. Помилка: «' + list[i] + '».');
    }
    clearTimes[d] = list.filter(function (t, i) { return list.indexOf(t) === i; }).sort();
  }
  PropertiesService.getScriptProperties().setProperty('SCHEDULE', JSON.stringify(clearTimes));
  CacheService.getScriptCache().remove('state');
  return { ok: true, schedule: clearTimes };
}

/* ---------- таблиця ---------- */

function sheet_() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const id = props.getProperty('SHEET_ID');
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (x) { ss = null; } }
  if (!ss) { ss = SpreadsheetApp.create('Записи на тренування'); props.setProperty('SHEET_ID', ss.getId()); }
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.getSheets()[0];
    sh.setName(SHEET_NAME);
    sh.getRange(1, 1, sh.getMaxRows(), COLS.length).setNumberFormat('@'); // усе як текст: дати й час не псуються
    sh.getRange(1, 1, 1, COLS.length).setValues([COLS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function rows_() {
  const sh = sheet_();
  const n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, COLS.length).getValues().map(function (row, i) {
    const o = { _row: i + 2 };
    COLS.forEach(function (c, j) {
      let x = row[j];
      if (x instanceof Date) x = Utilities.formatDate(x, TZ, c === 'date' ? 'yyyy-MM-dd' : c === 'time' ? 'HH:mm' : 'yyyy-MM-dd HH:mm');
      o[c] = String(x == null ? '' : x);
    });
    return o;
  });
}

function find_(id) {
  const all = rows_();
  for (let i = 0; i < all.length; i++) if (all[i].id === String(id)) return all[i];
  return null;
}

function write_(row, o) {
  const rg = sheet_().getRange(row, 1, 1, COLS.length);
  rg.setNumberFormat('@');
  rg.setValues([COLS.map(function (c) { return o[c] == null ? '' : String(o[c]); })]);
}

function update_(r, patch) {
  const o = {};
  COLS.forEach(function (c) { o[c] = patch[c] != null ? patch[c] : r[c]; });
  write_(r._row, o);
}

function createRecord_(r) {
  r.id = Utilities.getUuid().slice(0, 8);
  r.created = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const start = slotStart_(r.date, r.time);
  const end = new Date(start.getTime() + DURATION_MIN * 60000);
  const status = r.status;
  const ev = calendar_().createEvent(title_(r.name, status), start, end, { description: describe_(r) });
  try { ev.setColor(status === 'pending' ? CalendarApp.EventColor.ORANGE : status === 'blocked' ? CalendarApp.EventColor.GRAY : CalendarApp.EventColor.GREEN); } catch (x) { }
  r.eventId = ev.getId();
  const sh = sheet_();
  write_(sh.getLastRow() + 1, r);
  CacheService.getScriptCache().remove('state');
  return r;
}

function pub_(r) {
  const o = {};
  COLS.forEach(function (c) { if (c !== 'eventId') o[c] = r[c]; });
  return o;
}

/* ---------- календар ---------- */

function calendar_() {
  let c = CalendarApp.getCalendarsByName(CAL_NAME)[0];
  if (!c) c = CalendarApp.createCalendar(CAL_NAME, { timeZone: TZ, color: CalendarApp.Color.ORANGE });
  return c;
}

function getEvent_(id) {
  if (!id) return null;
  try { return calendar_().getEventById(id); } catch (x) { return null; }
}

function dropEvent_(id) {
  const ev = getEvent_(id);
  if (ev) { try { ev.deleteEvent(); } catch (x) { } }
}

function title_(name, status) {
  return status === 'pending' ? '⏳ Заявка: ' + name : status === 'blocked' ? '⛔ Зайнято' : '✅ ' + name;
}

function describe_(r) {
  const L = [];
  if (r.type === 'block') return r.note || '';
  L.push(r.type === 'new' ? 'Новий клієнт' : 'Постійний клієнт');
  if (r.contact) L.push('Звʼязок: ' + r.contact);
  if (r.age) L.push('Вік: ' + r.age);
  if (r.exp) L.push('Досвід: ' + r.exp);
  if (r.goal) L.push('Ціль: ' + r.goal);
  if (r.health) L.push('Травми/обмеження: ' + r.health);
  if (r.note) L.push('Коментар: ' + r.note);
  return L.join('\n');
}

/** Зайняті години: записи з таблиці + події з усіх календарів Вікторії. */
function busy_(rows, sch) {
  const out = {};
  const add = function (d, t) { (out[d] = out[d] || []); if (out[d].indexOf(t) < 0) out[d].push(t); };
  rows.forEach(function (r) { if (ACTIVE.indexOf(r.status) >= 0) add(r.date, r.time); });

  const events = [];
  const from = slotStart_(todayStr_(), '00:00');
  const to = slotStart_(addDays_(todayStr_(), HORIZON_DAYS + 1), '00:00');
  let cals = [];
  try { cals = CalendarApp.getAllCalendars(); } catch (x) { }
  cals.forEach(function (cal) {
    if (cal.getName() === CAL_NAME) return;
    try {
      cal.getEvents(from, to).forEach(function (ev) {
        if (ev.isAllDayEvent() && !DAY_OFF_WORDS.test(ev.getTitle())) return;
        events.push([ev.getStartTime().getTime(), ev.getEndTime().getTime()]);
      });
    } catch (x) { }
  });
  if (!events.length) return out;
  for (let i = 0; i <= HORIZON_DAYS; i++) {
    const d = addDays_(todayStr_(), i);
    (sch[weekday_(d)] || []).forEach(function (t) {
      const s = slotStart_(d, t).getTime(), e = s + DURATION_MIN * 60000;
      for (let k = 0; k < events.length; k++) if (events[k][0] < e && events[k][1] > s) { add(d, t); break; }
    });
  }
  return out;
}

/* ---------- дати, графік, службове ---------- */

function schedule_() {
  const raw = PropertiesService.getScriptProperties().getProperty('SCHEDULE');
  if (raw) { try { return JSON.parse(raw); } catch (x) { } }
  return DEFAULT_SCHEDULE;
}

function slotStart_(date, time) { return Utilities.parseDate(date + ' ' + time, TZ, 'yyyy-MM-dd HH:mm'); }
function todayStr_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }

function addDays_(date, n) {
  const p = date.split('-');
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}

function weekday_(date) {
  const p = date.split('-');
  return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay();
}

function checkDate_(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return err_('bad', 'Некоректна дата.');
  if (date < todayStr_() || date > addDays_(todayStr_(), HORIZON_DAYS)) return err_('bad', 'На цю дату записатись не можна.');
  return null;
}

function checkSlot_(date, time, allowPast) {
  const bad = checkDate_(date);
  if (bad) return { error: bad };
  const sch = schedule_();
  if (!/^\d{2}:\d{2}$/.test(String(time)) || (sch[weekday_(date)] || []).indexOf(time) < 0) return { error: err_('bad', 'Цього часу немає в графіку.') };
  if (!allowPast && slotStart_(date, time).getTime() <= Date.now()) return { error: err_('bad', 'Цей час уже минув.') };
  return { sch: sch };
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    CacheService.getScriptCache().remove('state');
    return fn();
  } finally {
    CacheService.getScriptCache().remove('state');
    lock.releaseLock();
  }
}

function notify_(r) {
  try {
    const to = Session.getEffectiveUser().getEmail();
    if (!to) return;
    MailApp.sendEmail(to, 'Нова заявка на тренування: ' + r.date + ' ' + r.time,
      'Імʼя: ' + r.name + '\nКоли: ' + r.date + ' о ' + r.time + '\n\n' + describe_(r) +
      '\n\nПідтвердити або скасувати можна в адмінці сайту.');
  } catch (x) { }
}

function clean_(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max); }
function err_(code, message) { return { ok: false, error: code, message: message }; }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
