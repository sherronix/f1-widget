// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: red; icon-glyph: flag-checkered;

/*
 * ======================================================================
 *  F1 WIDGET — расписание Formula 1 для iPhone (Scriptable, Medium 2×1)
 * ======================================================================
 *  Один файл, внутри — логические модули:
 *    0. CONFIG          — настройки и сезон
 *    1. Utils           — даты, склонения, часовые пояса
 *    2. Store / Meta    — кэш на FileManager
 *    3. Prefs           — настройки пользователя (уведомления)
 *    4. Circuits        — локальная база трасс + календарь FIA/F1 (резерв)
 *    5. Sched           — получение расписания (API) и расчёт состояния
 *    6. TrackDb         — схемы трасс: загрузка, упрощение, кэш, отрисовка
 *    7. Notifier        — локальные уведомления
 *    8. Ui              — сборка виджета Medium
 *    9. Menu            — меню при запуске внутри Scriptable
 *   10. main
 *
 *  Источники данных:
 *    • расписание и время сессий  — Jolpica F1 API (преемник Ergast), UTC-время;
 *    • длительность сессий (необязательно) — OpenF1 API;
 *    • геометрия трасс            — открытый набор bacinger/f1-circuits (MIT),
 *                                   скачивается один раз и хранится локально;
 *    • даты уикендов (резерв)     — календарь, опубликованный F1/FIA 16.09.2026.
 *
 *  Сменить сезон: измените SEASON ниже (или передайте год параметром виджета).
 */

// =====================================================================
// 0. CONFIG
// =====================================================================

const SEASON = 2027;

const CONFIG = {
  version: "1.0.0",
  scheduleDbVersion: 1,          // версия формата кэша расписания
  trackDbVersion: 1,             // версия формата базы трасс

  scheduleApi: "https://api.jolpi.ca/ergast/f1/",
  openF1Api: "https://api.openf1.org/v1/sessions",
  trackSourceBase: "https://raw.githubusercontent.com/bacinger/f1-circuits/master/circuits/",

  requestTimeoutSec: 12,
  scheduleTtlMin: 720,           // как часто обновлять расписание (12 ч)
  scheduleTtlNoSessionsMin: 360, // пока API не отдаёт время сессий (6 ч)
  scheduleTtlWeekendMin: 120,    // за 3 дня до уикенда и во время него (2 ч)
  retryAfterFailMin: 20,         // пауза после неудачного запроса

  autoNextSeason: true,          // когда сезон закончен — пробовать SEASON + 1
  useOpenF1EndTimes: true,       // уточнять длительность сессий через OpenF1
  showStartMarker: true,         // отметка старта/финиша на схеме
  nextCount: 3,                  // сколько следующих Гран-при показывать

  maxNotifications: 60,          // лимит iOS — 64 на приложение
  defaultOffsetsMin: [60, 5, 0]  // за 1 час, за 5 минут, в момент старта
};

const COLORS = {
  bg1: "#0D0D10",
  bg2: "#050506",
  red: "#E10600",
  white: "#FFFFFF",
  text: "#F2F2F4",
  dim: "#9B9BA5",
  faint: "#5E5E68",
  line: "#2B2B32"
};

// Типы сессий. Номинальная длительность нужна, только если источник
// не сообщил время окончания (используется для статуса LIVE).
const SESSION_DEFS = [
  { key: "FP1", api: ["FirstPractice"],  name: "Практика 1",          short: "Практика 1",   minutes: 60 },
  { key: "FP2", api: ["SecondPractice"], name: "Практика 2",          short: "Практика 2",   minutes: 60 },
  { key: "FP3", api: ["ThirdPractice"],  name: "Практика 3",          short: "Практика 3",   minutes: 60 },
  { key: "SQ",  api: ["SprintQualifying", "SprintShootout"], name: "Спринт-квалификация", short: "Спринт-квал.", minutes: 50 },
  { key: "SPR", api: ["Sprint"],         name: "Спринт",              short: "Спринт",       minutes: 35 },
  { key: "Q",   api: ["Qualifying"],     name: "Квалификация",        short: "Квалификация", minutes: 60 },
  { key: "R",   api: [],                 name: "Гонка",               short: "Гонка",        minutes: 120 }
];

function sessionDef(key) {
  for (let i = 0; i < SESSION_DEFS.length; i++) {
    if (SESSION_DEFS[i].key === key) return SESSION_DEFS[i];
  }
  return { key: key, name: key, short: key, minutes: 60 };
}

// =====================================================================
// 1. UTILS
// =====================================================================

const MS = { min: 60000, hour: 3600000, day: 86400000 };
const MONTHS_GEN = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const WEEKDAYS_EN = { Sun: "вс", Mon: "пн", Tue: "вт", Wed: "ср", Thu: "чт", Fri: "пт", Sat: "сб" };

function nowMs() { return Date.now(); }
function pad2(n) { return n < 10 ? "0" + n : String(n); }
function errText(e) { return e && e.message ? e.message : String(e); }

// Склонение: plural(5, "час", "часа", "часов") → "часов"
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || "");
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}
function ymdToUtcMs(p) { return Date.UTC(p.y, p.m - 1, p.d); }
function ymdShift(ymd, days) {
  const p = parseYmd(ymd);
  const d = new Date(ymdToUtcMs(p) + days * MS.day);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

// "2–4 апр" или "30 апр – 2 мая"
function fmtRange(startYmd, endYmd) {
  const a = parseYmd(startYmd), b = parseYmd(endYmd);
  if (!a || !b) return "";
  if (a.m === b.m) return (a.d === b.d ? String(a.d) : a.d + "–" + b.d) + " " + MONTHS_GEN[b.m - 1];
  return a.d + " " + MONTHS_GEN[a.m - 1] + " – " + b.d + " " + MONTHS_GEN[b.m - 1];
}

// Время в часовом поясе iPhone
function fmtTime(d) { return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
function fmtWeekdayTime(d) { return WEEKDAYS[d.getDay()] + " " + fmtTime(d); }
function fmtDateTime(d) { return pad2(d.getDate()) + "." + pad2(d.getMonth() + 1) + " " + fmtTime(d); }

// Время в часовом поясе трассы (IANA). Если Intl недоступен — null.
function fmtInZone(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(ms));
    const o = {};
    parts.forEach(function (p) { o[p.type] = p.value; });
    return (WEEKDAYS_EN[o.weekday] || o.weekday) + " " + o.hour + ":" + o.minute;
  } catch (e) {
    return null;
  }
}

// Локальная дата в часовом поясе трассы → "YYYY-MM-DD"
function localYmd(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date(ms));
    const o = {};
    parts.forEach(function (p) { o[p.type] = p.value; });
    return o.year + "-" + o.month + "-" + o.day;
  } catch (e) {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

// Дней от сегодняшней локальной даты (iPhone) до даты YYYY-MM-DD
function daysUntilYmd(ymd, nowDate) {
  const p = parseYmd(ymd);
  const today = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
  return Math.round((ymdToUtcMs(p) - today) / MS.day);
}

// "2 часа 15 минут", "12 дней 4 часа", "менее минуты"
function fmtCountdown(ms) {
  ms = Math.max(0, ms);
  const totalMin = Math.floor(ms / MS.min);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) {
    return d + " " + plural(d, "день", "дня", "дней") +
      (h > 0 ? " " + h + " " + plural(h, "час", "часа", "часов") : "");
  }
  if (h > 0) {
    return h + " " + plural(h, "час", "часа", "часов") +
      (m > 0 ? " " + m + " " + plural(m, "минута", "минуты", "минут") : "");
  }
  if (m > 0) return m + " " + plural(m, "минута", "минуты", "минут");
  return "менее минуты";
}

function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return String(h >>> 0);
}

function normText(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

async function httpJson(url) {
  const req = new Request(url);
  req.timeoutInterval = CONFIG.requestTimeoutSec;
  req.headers = { "Accept": "application/json", "User-Agent": "ScriptableF1Widget/" + CONFIG.version };
  let data;
  try {
    data = await req.loadJSON();
  } catch (e) {
    throw new Error("сеть/JSON: " + errText(e));
  }
  const code = req.response ? req.response.statusCode : 0;
  if (code && (code < 200 || code >= 300)) throw new Error("HTTP " + code);
  return data;
}

async function httpText(url) {
  const req = new Request(url);
  req.timeoutInterval = CONFIG.requestTimeoutSec;
  req.headers = { "User-Agent": "ScriptableF1Widget/" + CONFIG.version };
  let text;
  try {
    text = await req.loadString();
  } catch (e) {
    throw new Error("сеть: " + errText(e));
  }
  const code = req.response ? req.response.statusCode : 0;
  if (code && (code < 200 || code >= 300)) throw new Error("HTTP " + code);
  return text;
}

// Сезон: константа SEASON, либо год в параметре виджета (например, 2028)
function resolveSeason() {
  try {
    const p = (typeof args !== "undefined" && args.widgetParameter) ? String(args.widgetParameter).trim() : "";
    if (/^20\d{2}$/.test(p)) return parseInt(p, 10);
  } catch (e) { /* игнорируем */ }
  return SEASON;
}

// =====================================================================
// 2. STORE / META — кэш на FileManager
// =====================================================================

const Store = {
  fm: FileManager.local(),
  dir: null,
  init() {
    if (this.dir) return;
    this.dir = this.fm.joinPath(this.fm.documentsDirectory(), "F1Widget");
  },
  ensure() {
    this.init();
    if (!this.fm.fileExists(this.dir)) this.fm.createDirectory(this.dir, true);
  },
  path(name) { this.init(); return this.fm.joinPath(this.dir, name); },
  exists(name) { return this.fm.fileExists(this.path(name)); },
  readJson(name, fallback) {
    try {
      const p = this.path(name);
      if (!this.fm.fileExists(p)) return fallback;
      return JSON.parse(this.fm.readString(p));
    } catch (e) {
      return fallback; // повреждённый файл = нет файла
    }
  },
  writeJson(name, obj) {
    try {
      this.ensure();
      this.fm.writeString(this.path(name), JSON.stringify(obj));
      return true;
    } catch (e) {
      return false;
    }
  },
  remove(name) {
    try { if (this.exists(name)) this.fm.remove(this.path(name)); } catch (e) { /* ignore */ }
  },
  clearAll() {
    this.init();
    try { if (this.fm.fileExists(this.dir)) this.fm.remove(this.dir); } catch (e) { /* ignore */ }
    TrackDb._db = null;
  }
};

// Служебные данные: время обновлений, ошибки, состояние уведомлений
const Meta = {
  read() {
    const m = Store.readJson("meta.json", {});
    m.lastOk = m.lastOk || {};
    m.lastFail = m.lastFail || {};
    m.lastError = m.lastError || {};
    return m;
  },
  update(fn) {
    const m = this.read();
    fn(m);
    m.dbVersion = CONFIG.scheduleDbVersion;
    m.trackDbVersion = CONFIG.trackDbVersion;
    m.scriptVersion = CONFIG.version;
    Store.writeJson("meta.json", m);
    return m;
  }
};

// =====================================================================
// 3. PREFS — настройки (в основном уведомления)
// =====================================================================

const Prefs = {
  defaults() {
    return { v: 1, notificationsEnabled: false, offsetsMin: CONFIG.defaultOffsetsMin.slice() };
  },
  load() {
    const s = Object.assign(this.defaults(), Store.readJson("settings.json", {}));
    if (!Array.isArray(s.offsetsMin) || !s.offsetsMin.length) s.offsetsMin = CONFIG.defaultOffsetsMin.slice();
    return s;
  },
  save(s) { Store.writeJson("settings.json", s); },
  reset() { Store.remove("settings.json"); return this.defaults(); }
};

// =====================================================================
// 4. CIRCUITS — локальная база трасс и резервный календарь
// =====================================================================
// geo     — идентификатор файла в наборе bacinger/f1-circuits (схема трассы)
// ergast  — circuitId в Jolpica/Ergast (для сопоставления с ответом API)
// loc     — ключевые слова для сопоставления по городу/названию трассы
// tz      — часовой пояс трассы (IANA)
// Геометрию трасс здесь НЕ храним «из головы»: она скачивается из набора
// реальных координат и кэшируется в tracks.json (см. модуль TrackDb).

const CIRCUITS = [
  { key: "bahrain",   geo: "bh-2002", tz: "Asia/Bahrain",        circuit: "Bahrain International Circuit",   city: "Сахир",       country: "Бахрейн",           gp: "Гран-при Бахрейна",           gpShort: "Бахрейна",        short: "Бахрейн",        ergast: ["bahrain"],       loc: ["sakhir", "bahrain"] },
  { key: "saudi",     geo: "sa-2021", tz: "Asia/Riyadh",         circuit: "Jeddah Corniche Circuit",         city: "Джидда",      country: "Саудовская Аравия", gp: "Гран-при Саудовской Аравии",  gpShort: "Сауд. Аравии",    short: "Сауд. Аравия",   ergast: ["jeddah"],        loc: ["jeddah", "jedda"] },
  { key: "australia", geo: "au-1953", tz: "Australia/Melbourne", circuit: "Albert Park Circuit",             city: "Мельбурн",    country: "Австралия",         gp: "Гран-при Австралии",          gpShort: "Австралии",       short: "Австралия",      ergast: ["albert_park"],   loc: ["melbourne", "albert park"] },
  { key: "japan",     geo: "jp-1962", tz: "Asia/Tokyo",          circuit: "Suzuka International Racing Course", city: "Судзука", country: "Япония",            gp: "Гран-при Японии",             gpShort: "Японии",          short: "Япония",         ergast: ["suzuka"],        loc: ["suzuka"] },
  { key: "china",     geo: "cn-2004", tz: "Asia/Shanghai",       circuit: "Shanghai International Circuit",  city: "Шанхай",      country: "Китай",             gp: "Гран-при Китая",              gpShort: "Китая",           short: "Китай",          ergast: ["shanghai"],      loc: ["shanghai"] },
  { key: "miami",     geo: "us-2022", tz: "America/New_York",    circuit: "Miami International Autodrome",   city: "Майами",      country: "США",               gp: "Гран-при Майами",             gpShort: "Майами",          short: "Майами",         ergast: ["miami"],         loc: ["miami"] },
  { key: "canada",    geo: "ca-1978", tz: "America/Toronto",     circuit: "Circuit Gilles-Villeneuve",       city: "Монреаль",    country: "Канада",            gp: "Гран-при Канады",             gpShort: "Канады",          short: "Канада",         ergast: ["villeneuve"],    loc: ["montreal", "villeneuve"] },
  { key: "monaco",    geo: "mc-1929", tz: "Europe/Monaco",       circuit: "Circuit de Monaco",               city: "Монте-Карло", country: "Монако",            gp: "Гран-при Монако",             gpShort: "Монако",          short: "Монако",         ergast: ["monaco"],        loc: ["monte-carlo", "monte carlo", "monaco"] },
  { key: "portugal",  geo: "pt-2008", tz: "Europe/Lisbon",       circuit: "Autódromo Internacional do Algarve", city: "Портимау", country: "Португалия",        gp: "Гран-при Португалии",         gpShort: "Португалии",      short: "Португалия",     ergast: ["portimao"],      loc: ["portimao", "algarve"] },
  { key: "britain",   geo: "gb-1948", tz: "Europe/London",       circuit: "Silverstone Circuit",             city: "Сильверстоун", country: "Великобритания",   gp: "Гран-при Великобритании",     gpShort: "Великобритании",  short: "Великобритания", ergast: ["silverstone"],   loc: ["silverstone"] },
  { key: "austria",   geo: "at-1969", tz: "Europe/Vienna",       circuit: "Red Bull Ring",                   city: "Шпильберг",   country: "Австрия",           gp: "Гран-при Австрии",            gpShort: "Австрии",         short: "Австрия",        ergast: ["red_bull_ring"], loc: ["spielberg", "red bull ring"] },
  { key: "belgium",   geo: "be-1925", tz: "Europe/Brussels",     circuit: "Circuit de Spa-Francorchamps",    city: "Спа",         country: "Бельгия",           gp: "Гран-при Бельгии",            gpShort: "Бельгии",         short: "Бельгия",        ergast: ["spa"],           loc: ["spa", "stavelot", "francorchamps"] },
  { key: "hungary",   geo: "hu-1986", tz: "Europe/Budapest",     circuit: "Hungaroring",                     city: "Будапешт",    country: "Венгрия",           gp: "Гран-при Венгрии",            gpShort: "Венгрии",         short: "Венгрия",        ergast: ["hungaroring"],   loc: ["budapest", "mogyorod", "hungaroring"] },
  { key: "italy",     geo: "it-1922", tz: "Europe/Rome",         circuit: "Autodromo Nazionale Monza",       city: "Монца",       country: "Италия",            gp: "Гран-при Италии",             gpShort: "Италии",          short: "Италия",         ergast: ["monza"],         loc: ["monza"] },
  { key: "spain",     geo: "es-2026", tz: "Europe/Madrid",       circuit: "Madring",                         city: "Мадрид",      country: "Испания",           gp: "Гран-при Испании",            gpShort: "Испании",         short: "Испания",        ergast: ["madring"],       loc: ["madrid", "madring"] },
  { key: "azerbaijan", geo: "az-2016", tz: "Asia/Baku",          circuit: "Baku City Circuit",               city: "Баку",        country: "Азербайджан",       gp: "Гран-при Азербайджана",       gpShort: "Азербайджана",    short: "Азербайджан",    ergast: ["baku"],          loc: ["baku"] },
  { key: "turkey",    geo: "tr-2005", tz: "Europe/Istanbul",     circuit: "Istanbul Park",                   city: "Стамбул",     country: "Турция",            gp: "Гран-при Турции",             gpShort: "Турции",          short: "Турция",         ergast: ["istanbul"],      loc: ["istanbul"] },
  { key: "singapore", geo: "sg-2008", tz: "Asia/Singapore",      circuit: "Marina Bay Street Circuit",       city: "Сингапур",    country: "Сингапур",          gp: "Гран-при Сингапура",          gpShort: "Сингапура",       short: "Сингапур",       ergast: ["marina_bay"],    loc: ["singapore", "marina bay"] },
  { key: "usa",       geo: "us-2012", tz: "America/Chicago",     circuit: "Circuit of the Americas",         city: "Остин",       country: "США",               gp: "Гран-при США",                gpShort: "США",             short: "США",            ergast: ["americas"],      loc: ["austin", "americas"] },
  { key: "mexico",    geo: "mx-1962", tz: "America/Mexico_City", circuit: "Autódromo Hermanos Rodríguez",    city: "Мехико",      country: "Мексика",           gp: "Гран-при Мексики",            gpShort: "Мексики",         short: "Мексика",        ergast: ["rodriguez"],     loc: ["mexico city", "hermanos rodriguez"] },
  { key: "brazil",    geo: "br-1940", tz: "America/Sao_Paulo",   circuit: "Autódromo José Carlos Pace (Interlagos)", city: "Сан-Паулу", country: "Бразилия",    gp: "Гран-при Сан-Паулу",          gpShort: "Сан-Паулу",       short: "Бразилия",       ergast: ["interlagos"],    loc: ["sao paulo", "interlagos"] },
  { key: "vegas",     geo: "us-2023", tz: "America/Los_Angeles", circuit: "Las Vegas Strip Circuit",         city: "Лас-Вегас",   country: "США",               gp: "Гран-при Лас-Вегаса",         gpShort: "Лас-Вегаса",      short: "Лас-Вегас",      ergast: ["vegas"],         loc: ["las vegas", "vegas"] },
  { key: "qatar",     geo: "qa-2004", tz: "Asia/Qatar",          circuit: "Lusail International Circuit",    city: "Лусаил",      country: "Катар",             gp: "Гран-при Катара",             gpShort: "Катара",          short: "Катар",          ergast: ["losail"],        loc: ["lusail", "losail", "al daayen"] },
  { key: "abudhabi",  geo: "ae-2009", tz: "Asia/Dubai",          circuit: "Yas Marina Circuit",              city: "Абу-Даби",    country: "ОАЭ",               gp: "Гран-при Абу-Даби",           gpShort: "Абу-Даби",        short: "Абу-Даби",       ergast: ["yas_marina"],    loc: ["abu dhabi", "yas marina", "yas island"] },
  // Запасные площадки (замены/переносы этапов): в календаре 2027 их нет.
  { key: "barcelona", geo: "es-1991", tz: "Europe/Madrid",       circuit: "Circuit de Barcelona-Catalunya",  city: "Барселона",   country: "Испания",           gp: "Гран-при Каталонии",          gpShort: "Каталонии",       short: "Каталония",      ergast: ["catalunya"],     loc: ["barcelona", "montmelo"] },
  { key: "sepang",    geo: "my-1999", tz: "Asia/Kuala_Lumpur",   circuit: "Sepang International Circuit",    city: "Сепанг",      country: "Малайзия",          gp: "Гран-при Малайзии",           gpShort: "Малайзии",        short: "Малайзия",       ergast: ["sepang"],        loc: ["sepang"] }
];

const CIRCUIT_BY_KEY = {};
CIRCUITS.forEach(function (c) { CIRCUIT_BY_KEY[c.key] = c; });

// Резервный календарь: даты уикендов из официального календаря F1/FIA
// (объявлен 16.09.2026). Время сессий здесь НЕ хранится — его берём только
// из API. Поле race — день гонки по местному времени (в Лас-Вегасе — суббота).
// Включение этапов Ближнего Востока (Бахрейн, Саудовская Аравия, Катар,
// Абу-Даби) в календарь сопровождалось оговоркой о неопределённости — если
// этап отменят или перенесут, ответ API его заменит.
const BASELINE = {
  2027: {
    label: "Календарь F1/FIA от 16.09.2026",
    rounds: [
      { round: 1,  circuit: "bahrain",    start: "2027-03-12", end: "2027-03-14", race: "2027-03-14", sprint: true },
      { round: 2,  circuit: "saudi",      start: "2027-03-19", end: "2027-03-21", race: "2027-03-21", sprint: false },
      { round: 3,  circuit: "australia",  start: "2027-04-02", end: "2027-04-04", race: "2027-04-04", sprint: true },
      { round: 4,  circuit: "japan",      start: "2027-04-09", end: "2027-04-11", race: "2027-04-11", sprint: true },
      { round: 5,  circuit: "china",      start: "2027-04-16", end: "2027-04-18", race: "2027-04-18", sprint: false },
      { round: 6,  circuit: "miami",      start: "2027-04-30", end: "2027-05-02", race: "2027-05-02", sprint: false },
      { round: 7,  circuit: "canada",     start: "2027-05-21", end: "2027-05-23", race: "2027-05-23", sprint: true },
      { round: 8,  circuit: "monaco",     start: "2027-06-04", end: "2027-06-06", race: "2027-06-06", sprint: true },
      { round: 9,  circuit: "portugal",   start: "2027-06-18", end: "2027-06-20", race: "2027-06-20", sprint: false },
      { round: 10, circuit: "britain",    start: "2027-07-02", end: "2027-07-04", race: "2027-07-04", sprint: true },
      { round: 11, circuit: "austria",    start: "2027-07-09", end: "2027-07-11", race: "2027-07-11", sprint: false },
      { round: 12, circuit: "belgium",    start: "2027-07-23", end: "2027-07-25", race: "2027-07-25", sprint: false },
      { round: 13, circuit: "hungary",    start: "2027-07-30", end: "2027-08-01", race: "2027-08-01", sprint: false },
      { round: 14, circuit: "italy",      start: "2027-09-03", end: "2027-09-05", race: "2027-09-05", sprint: true },
      { round: 15, circuit: "spain",      start: "2027-09-10", end: "2027-09-12", race: "2027-09-12", sprint: false },
      { round: 16, circuit: "azerbaijan", start: "2027-09-24", end: "2027-09-26", race: "2027-09-26", sprint: false },
      { round: 17, circuit: "turkey",     start: "2027-10-01", end: "2027-10-03", race: "2027-10-03", sprint: false },
      { round: 18, circuit: "singapore",  start: "2027-10-08", end: "2027-10-10", race: "2027-10-10", sprint: false },
      { round: 19, circuit: "usa",        start: "2027-10-22", end: "2027-10-24", race: "2027-10-24", sprint: false },
      { round: 20, circuit: "mexico",     start: "2027-10-29", end: "2027-10-31", race: "2027-10-31", sprint: false },
      { round: 21, circuit: "brazil",     start: "2027-11-05", end: "2027-11-07", race: "2027-11-07", sprint: true },
      { round: 22, circuit: "vegas",      start: "2027-11-19", end: "2027-11-21", race: "2027-11-20", sprint: false },
      { round: 23, circuit: "qatar",      start: "2027-12-03", end: "2027-12-05", race: "2027-12-05", sprint: true },
      { round: 24, circuit: "abudhabi",   start: "2027-12-10", end: "2027-12-12", race: "2027-12-12", sprint: true }
    ]
  }
};

const Circuits = {
  // Сопоставление гонки из API с трассой из локальной базы:
  // 1) по circuitId; 2) по городу/названию; 3) по дате резервного календаря.
  match(apiRace, baselineRounds, raceYmd) {
    const c = apiRace && apiRace.Circuit ? apiRace.Circuit : {};
    const id = String(c.circuitId || "").toLowerCase();
    for (let i = 0; i < CIRCUITS.length; i++) {
      if (CIRCUITS[i].ergast.indexOf(id) !== -1) return CIRCUITS[i];
    }
    const loc = c.Location || {};
    const hay = normText([loc.locality, loc.country, c.circuitName, apiRace && apiRace.raceName].join(" | "));
    for (let i = 0; i < CIRCUITS.length; i++) {
      const kws = CIRCUITS[i].loc;
      for (let j = 0; j < kws.length; j++) {
        if (new RegExp("(^|[^a-z])" + kws[j].replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&") + "([^a-z]|$)").test(hay)) {
          return CIRCUITS[i];
        }
      }
    }
    const raceP = parseYmd(raceYmd);
    if (baselineRounds && raceP) {
      const t = ymdToUtcMs(raceP);
      for (let i = 0; i < baselineRounds.length; i++) {
        const b = baselineRounds[i];
        if (Math.abs(ymdToUtcMs(parseYmd(b.race)) - t) <= MS.day) return CIRCUIT_BY_KEY[b.circuit] || null;
      }
    }
    return null;
  }
};

// =====================================================================
// 5. SCHED — расписание: API, нормализация, кэш, состояние
// =====================================================================

function sessionEnd(s) { return s.end || (s.start + sessionDef(s.key).minutes * MS.min); }

// Момент, после которого этап считается завершённым
function roundEnd(r) {
  if (r.sessions && r.sessions.length) {
    let last = 0;
    r.sessions.forEach(function (s) { last = Math.max(last, sessionEnd(s)); });
    return last;
  }
  // Время сессий неизвестно: этап длится до конца дня гонки + запас на часовые пояса
  return ymdToUtcMs(parseYmd(r.end)) + 36 * MS.hour;
}

const Sched = {
  async fetchApi(season) {
    const json = await httpJson(CONFIG.scheduleApi + season + ".json?limit=100");
    const races = json && json.MRData && json.MRData.RaceTable && json.MRData.RaceTable.Races;
    if (!Array.isArray(races)) throw new Error("некорректный ответ API расписания");
    return races;
  },

  apiTime(obj) {
    if (!obj || !obj.date || !obj.time) return null;
    let t = String(obj.time);
    if (!/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) t += "Z"; // время в API — UTC
    const ms = Date.parse(obj.date + "T" + t);
    return isNaN(ms) ? null : ms;
  },

  findBaseline(baseline, circuitKey, raceYmd) {
    if (!baseline) return null;
    for (let i = 0; i < baseline.rounds.length; i++) {
      if (circuitKey && baseline.rounds[i].circuit === circuitKey) return baseline.rounds[i];
    }
    const raceP = parseYmd(raceYmd);
    if (raceP) {
      const t = ymdToUtcMs(raceP);
      for (let i = 0; i < baseline.rounds.length; i++) {
        if (Math.abs(ymdToUtcMs(parseYmd(baseline.rounds[i].race)) - t) <= MS.day) return baseline.rounds[i];
      }
    }
    return null;
  },

  normalizeApiRace(season, race, baseline) {
    const baseRounds = baseline ? baseline.rounds : null;
    const sessions = [];
    SESSION_DEFS.forEach(function (def) {
      let src = null;
      for (let i = 0; i < def.api.length; i++) { if (race[def.api[i]]) { src = race[def.api[i]]; break; } }
      if (def.key === "R") src = race;
      const t = Sched.apiTime(src);
      if (t != null) sessions.push({ key: def.key, start: t, end: t + def.minutes * MS.min, endSrc: "nominal" });
    });
    sessions.sort(function (a, b) { return a.start - b.start; });

    const raceYmdApi = race.date || "";
    if (!sessions.length && !parseYmd(raceYmdApi)) return null; // нет ни времени, ни даты — этап не используем
    const circuit = Circuits.match(race, baseRounds, raceYmdApi);
    const tz = circuit ? circuit.tz : null;
    const loc = race.Circuit && race.Circuit.Location ? race.Circuit.Location : {};
    const base = Sched.findBaseline(baseline, circuit ? circuit.key : null, raceYmdApi);

    let start, end, raceDate;
    if (sessions.length) {
      start = localYmd(sessions[0].start, tz);
      raceDate = localYmd(sessions[sessions.length - 1].start, tz);
      end = raceDate;
    } else if (base) {
      start = base.start; end = base.end; raceDate = base.race;
    } else {
      raceDate = raceYmdApi;
      start = ymdShift(raceYmdApi, -2); end = raceYmdApi;
    }
    const sprint = sessions.length
      ? sessions.some(function (s) { return s.key === "SPR"; })
      : !!(base && base.sprint);

    return {
      season: season,
      round: parseInt(race.round, 10) || 0,
      circuitKey: circuit ? circuit.key : null,
      gp: circuit ? circuit.gp : (race.raceName || "Гран-при"),
      gpShort: circuit ? circuit.gpShort : (race.raceName || "Гран-при"),
      short: circuit ? circuit.short : (loc.country || race.raceName || "—"),
      country: circuit ? circuit.country : (loc.country || ""),
      city: circuit ? circuit.city : (loc.locality || ""),
      circuit: circuit ? circuit.circuit : ((race.Circuit && race.Circuit.circuitName) || ""),
      tz: tz,
      start: start, end: end, race: raceDate,
      sprint: sprint,
      sessions: sessions,
      src: "api"
    };
  },

  normalizeBaseline(season, b) {
    const c = CIRCUIT_BY_KEY[b.circuit];
    return {
      season: season, round: b.round, circuitKey: c.key,
      gp: c.gp, gpShort: c.gpShort, short: c.short, country: c.country, city: c.city,
      circuit: c.circuit, tz: c.tz,
      start: b.start, end: b.end, race: b.race, sprint: b.sprint,
      sessions: [], src: "baseline"
    };
  },

  // Собираем список этапов: API — главный источник; резервный календарь
  // подставляется только если API ещё не отдаёт этапы сезона.
  build(season, apiRaces, baseline) {
    let rounds;
    if (apiRaces && apiRaces.length) {
      rounds = apiRaces.map(function (r) { return Sched.normalizeApiRace(season, r, baseline); })
        .filter(function (r) { return !!r; });
    } else if (baseline) {
      rounds = baseline.rounds.map(function (b) { return Sched.normalizeBaseline(season, b); });
    } else {
      rounds = [];
    }
    rounds.sort(function (a, b) {
      return a.start < b.start ? -1 : a.start > b.start ? 1 : a.round - b.round;
    });
    return rounds;
  },

  // Необязательное уточнение времени окончания сессий (OpenF1)
  async refineWithOpenF1(season, rounds) {
    const now = nowMs();
    const cur = rounds.find(function (r) { return r.sessions.length && roundEnd(r) > now; });
    if (!cur || cur.sessions[0].start - now > 7 * MS.day) return false;
    try {
      const list = await httpJson(CONFIG.openF1Api + "?year=" + season);
      if (!Array.isArray(list)) return false;
      let changed = false;
      cur.sessions.forEach(function (s) {
        const hit = list.find(function (x) {
          return x && x.date_start && x.date_end && Math.abs(Date.parse(x.date_start) - s.start) < 20 * MS.min;
        });
        if (!hit) return;
        const end = Date.parse(hit.date_end);
        const dur = end - s.start;
        if (!isNaN(end) && dur >= 15 * MS.min && dur <= 240 * MS.min) {
          s.end = end; s.endSrc = "openf1"; changed = true;
        }
      });
      return changed;
    } catch (e) {
      return false; // источник необязательный
    }
  },

  ttlFor(cache, now) {
    if (!cache) return 0;
    const known = cache.rounds.some(function (r) { return r.sessions.length > 0; });
    let ttl = known ? CONFIG.scheduleTtlMin : CONFIG.scheduleTtlNoSessionsMin;
    const cur = cache.rounds.find(function (r) { return roundEnd(r) > now; });
    if (cur) {
      const startMs = cur.sessions.length ? cur.sessions[0].start : ymdToUtcMs(parseYmd(cur.start));
      if (startMs - now < 3 * MS.day) ttl = Math.min(ttl, CONFIG.scheduleTtlWeekendMin);
    }
    return ttl * MS.min;
  },

  // Загрузка: кэш → (при необходимости) сеть → резервный календарь
  async load(season, opts) {
    opts = opts || {};
    const file = "schedule_" + season + ".json";
    const baseline = BASELINE[season] || null;
    let cache = Store.readJson(file, null);
    if (cache && (cache.v !== CONFIG.scheduleDbVersion || !Array.isArray(cache.rounds))) cache = null;

    const now = nowMs();
    const meta = Meta.read();
    const age = cache && cache.fetchedAt ? now - cache.fetchedAt : Infinity;
    const mustTry = !!opts.force || !cache || age > Sched.ttlFor(cache, now);
    const failAge = now - (meta.lastFail[season] || 0);
    const allowTry = !!opts.force || failAge > CONFIG.retryAfterFailMin * MS.min;

    const result = { season: season, rounds: [], source: "none", fetchedAt: 0, error: null, offline: false, networkOk: false };

    if (mustTry && allowTry && !opts.noNetwork) {
      try {
        const races = await Sched.fetchApi(season);
        const rounds = Sched.build(season, races, baseline);
        if (CONFIG.useOpenF1EndTimes && races.length) await Sched.refineWithOpenF1(season, rounds);
        cache = {
          v: CONFIG.scheduleDbVersion, season: season, fetchedAt: now,
          source: races.length ? "api" : (baseline ? "baseline" : "none"),
          rounds: rounds
        };
        Store.writeJson(file, cache);
        Meta.update(function (m) { m.lastOk[season] = now; delete m.lastFail[season]; m.lastError[season] = null; });
        result.networkOk = true;
      } catch (e) {
        result.error = errText(e);
        Meta.update(function (m) { m.lastFail[season] = now; m.lastError[season] = result.error; });
      }
    } else if (mustTry && !allowTry) {
      result.error = meta.lastError[season] || null;
    }

    const metaNow = Meta.read();
    result.offline = !!(metaNow.lastFail[season] && metaNow.lastFail[season] > (metaNow.lastOk[season] || 0));
    if (!result.error && result.offline) result.error = metaNow.lastError[season] || null;

    if (cache) {
      result.rounds = cache.rounds;
      result.source = cache.source;
      result.fetchedAt = cache.fetchedAt || 0;
    } else if (baseline) {
      result.rounds = Sched.build(season, [], baseline);
      result.source = "baseline";
    }
    result.lastOk = metaNow.lastOk[season] || 0;
    return result;
  },

  // Определение текущего состояния виджета
  computeState(rounds, now) {
    const upcoming = rounds.filter(function (r) { return roundEnd(r) > now; });
    if (!upcoming.length) return { kind: "season_over" };
    const cur = upcoming[0];
    const next = upcoming.slice(1);
    const base = { round: cur, next: next, index: rounds.indexOf(cur) };

    if (!cur.sessions.length) {
      const days = daysUntilYmd(cur.start, new Date(now));
      return Object.assign(base, { kind: "date_only", daysToStart: days, inWeekend: days <= 0 });
    }

    const live = cur.sessions.find(function (s) { return s.start <= now && now < sessionEnd(s); });
    if (live) return Object.assign(base, { kind: "live", session: live });

    const nextSession = cur.sessions.find(function (s) { return s.start > now; });
    if (nextSession) {
      return Object.assign(base, {
        kind: "countdown",
        phase: now < cur.sessions[0].start ? "pre" : "weekend",
        session: nextSession,
        target: nextSession.start
      });
    }
    return { kind: "season_over" }; // недостижимо: roundEnd уже учёл все сессии
  },

  // Хэш будущих сессий — чтобы не пересчитывать уведомления зря
  hash(rounds, now) {
    const parts = [];
    rounds.forEach(function (r) {
      r.sessions.forEach(function (s) { if (s.start > now) parts.push(r.season + ":" + r.round + ":" + s.key + ":" + s.start); });
    });
    return djb2(parts.join("|"));
  }
};

// =====================================================================
// 6. TRACKDB — схемы трасс
// =====================================================================
// Геометрия берётся из реальных GPS-координат (bacinger/f1-circuits, MIT),
// проецируется (равнопромежуточная проекция с поправкой на широту — пропорции
// сохраняются), упрощается алгоритмом Дугласа–Пекера и сохраняется в
// tracks.json. Дальше виджет работает с локальной копией и без интернета.
// Для трасс без данных рисуется честная заглушка, а не выдуманный контур.

function distToSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a[0] + t * dx, cy = a[1] + t * dy;
  return Math.sqrt((p[0] - cx) * (p[0] - cx) + (p[1] - cy) * (p[1] - cy));
}

function douglasPeucker(pts, tol) {
  const n = pts.length;
  if (n < 3) return pts.slice();
  const keep = new Array(n).fill(false);
  keep[0] = true; keep[n - 1] = true;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const seg = stack.pop();
    const a = seg[0], b = seg[1];
    let maxD = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSeg(pts[i], pts[a], pts[b]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx !== -1 && maxD > tol) {
      keep[idx] = true;
      stack.push([a, idx]); stack.push([idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

const TrackDb = {
  _db: null,

  db() {
    if (!this._db) {
      const d = Store.readJson("tracks.json", null);
      this._db = (d && d.v === CONFIG.trackDbVersion && d.tracks) ? d : { v: CONFIG.trackDbVersion, tracks: {} };
    }
    return this._db;
  },
  save() { Store.writeJson("tracks.json", this.db()); },
  count() { return Object.keys(this.db().tracks).length; },
  has(geoId) { return !!this.db().tracks[geoId]; },

  // GeoJSON (Feature / FeatureCollection / Geometry) → список [lon, lat]
  extractCoords(geo) {
    let geom = geo;
    if (geo && geo.type === "FeatureCollection") {
      geom = geo.features && geo.features[0] ? geo.features[0].geometry : null;
    } else if (geo && geo.type === "Feature") {
      geom = geo.geometry;
    }
    if (!geom || !geom.coordinates) return null;
    if (geom.type === "LineString") return geom.coordinates;
    if (geom.type === "MultiLineString") return [].concat.apply([], geom.coordinates);
    if (geom.type === "Polygon") return geom.coordinates[0];
    return null;
  },

  // Проекция + нормализация (длинная сторона = 1000) + упрощение
  process(coords) {
    const raw = [];
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      if (Array.isArray(c) && isFinite(c[0]) && isFinite(c[1]) && Math.abs(c[1]) <= 90 && Math.abs(c[0]) <= 180) {
        raw.push([Number(c[0]), Number(c[1])]);
      }
    }
    if (raw.length < 20) return null;

    let lat0 = 0;
    raw.forEach(function (c) { lat0 += c[1]; });
    lat0 /= raw.length;
    const k = Math.cos(lat0 * Math.PI / 180);

    // x — на восток, y — на юг (ось экрана вниз), единый масштаб по обеим осям
    let pts = raw.map(function (c) { return [c[0] * k, -c[1]]; });
    const dedup = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const p = dedup[dedup.length - 1];
      if (pts[i][0] !== p[0] || pts[i][1] !== p[1]) dedup.push(pts[i]);
    }
    pts = dedup;
    if (pts.length < 20) return null;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    pts.forEach(function (p) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    });
    const span = Math.max(maxX - minX, maxY - minY);
    if (!(span > 0)) return null;
    const scale = 1000 / span;
    pts = pts.map(function (p) { return [(p[0] - minX) * scale, (p[1] - minY) * scale]; });

    // Направление у первой точки набора (для отметки старта/финиша)
    let dir = [1, 0];
    for (let j = 1; j < pts.length; j++) {
      const dx = pts[j][0] - pts[0][0], dy = pts[j][1] - pts[0][1];
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d >= 12) { dir = [dx / d, dy / d]; break; }
    }

    let tol = 0.8;
    let simp = douglasPeucker(pts, tol);
    while (simp.length > 260 && tol < 40) { tol *= 1.4; simp = douglasPeucker(pts, tol); }

    const r1 = function (v) { return Math.round(v * 10) / 10; };
    return {
      w: r1((maxX - minX) * scale),
      h: r1((maxY - minY) * scale),
      pts: simp.map(function (p) { return [r1(p[0]), r1(p[1])]; }),
      sf: [r1(pts[0][0]), r1(pts[0][1]), r1(dir[0] * 1000) / 1000, r1(dir[1] * 1000) / 1000],
      n: raw.length
    };
  },

  // Берём схему из локальной базы; при отсутствии — скачиваем (один раз)
  async get(geoId, opts) {
    opts = opts || {};
    if (!geoId) return { status: "missing", track: null, error: "для этой трассы нет идентификатора схемы" };
    const db = this.db();
    if (db.tracks[geoId] && !opts.force) return { status: "cache", track: db.tracks[geoId] };
    if (opts.noNetwork) return { status: "missing", track: null, error: "нет сохранённой схемы" };
    // не долбим источник при каждом обновлении виджета, если загрузка уже не удалась
    const failedAt = (Meta.read().trackFail || {})[geoId];
    if (failedAt && !opts.force && nowMs() - failedAt < 6 * MS.hour) {
      return { status: "error", track: null, error: "схема не загрузилась, повтор позже" };
    }
    try {
      const text = await httpText(CONFIG.trackSourceBase + geoId + ".geojson");
      const coords = this.extractCoords(JSON.parse(text));
      const t = coords ? this.process(coords) : null;
      if (!t) throw new Error("в файле нет пригодной геометрии");
      t.fetchedAt = nowMs();
      t.src = "bacinger/f1-circuits";
      db.tracks[geoId] = t;
      this.save();
      Meta.update(function (m) { if (m.trackFail) delete m.trackFail[geoId]; });
      return { status: "fresh", track: t };
    } catch (e) {
      Meta.update(function (m) { m.trackFail = m.trackFail || {}; m.trackFail[geoId] = nowMs(); });
      if (db.tracks[geoId]) return { status: "cache", track: db.tracks[geoId], error: errText(e) };
      return { status: "error", track: null, error: errText(e) };
    }
  },

  async downloadAll(circuitKeys, force) {
    const report = { ok: 0, failed: [] };
    for (let i = 0; i < circuitKeys.length; i++) {
      const c = CIRCUIT_BY_KEY[circuitKeys[i]];
      if (!c) continue;
      const r = await this.get(c.geo, { force: !!force });
      if (r.track && (!r.error || r.status === "fresh")) report.ok++;
      else report.failed.push(c.circuit + ": " + (r.error || "нет данных"));
    }
    return report;
  },

  // Отрисовка одной непрерывной линии средствами DrawContext
  draw(track, w, h) {
    const dc = new DrawContext();
    dc.size = new Size(w, h);
    dc.opaque = false;
    dc.respectScreenScale = true;

    const lw = Math.max(2.2, Math.min(3.4, w / 40));
    const pad = lw * 2 + 3;
    const sc = Math.min((w - 2 * pad) / track.w, (h - 2 * pad) / track.h);
    const ox = (w - track.w * sc) / 2;
    const oy = (h - track.h * sc) / 2;
    const P = function (p) { return new Point(ox + p[0] * sc, oy + p[1] * sc); };

    const pts = track.pts;
    const path = new Path();
    path.move(P(pts[0]));
    for (let i = 1; i < pts.length; i++) path.addLine(P(pts[i]));
    const gap = Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
    if (gap < 40) path.closeSubpath(); // замкнутая трасса

    dc.setStrokeColor(new Color(COLORS.white));
    dc.setLineWidth(lw);
    dc.addPath(path);
    dc.strokePath();

    // Скруглённые стыки сегментов
    dc.setFillColor(new Color(COLORS.white));
    for (let i = 0; i < pts.length; i++) {
      const q = P(pts[i]);
      dc.fillEllipse(new Rect(q.x - lw / 2, q.y - lw / 2, lw, lw));
    }

    // Отметка старта/финиша — короткая красная черта поперёк трассы
    if (CONFIG.showStartMarker && track.sf) {
      const s = P([track.sf[0], track.sf[1]]);
      const nx = -track.sf[3], ny = track.sf[2]; // перпендикуляр к направлению
      const half = lw * 2.4;
      const mark = new Path();
      mark.move(new Point(s.x - nx * half, s.y - ny * half));
      mark.addLine(new Point(s.x + nx * half, s.y + ny * half));
      dc.setStrokeColor(new Color(COLORS.red));
      dc.setLineWidth(lw * 1.25);
      dc.addPath(mark);
      dc.strokePath();
    }
    return dc.getImage();
  }
};

// =====================================================================
// 7. NOTIFIER — локальные уведомления
// =====================================================================
// Идентификатор: f1w_<сезон>_<этап>_<сессия>_<за сколько минут>_<старт, мин от эпохи>.
// Время старта внутри идентификатора: если расписание изменилось, старое
// уведомление получает «чужой» id и удаляется при следующей синхронизации,
// а новое планируется заново. Дубликаты невозможны: уже запланированные
// идентификаторы пропускаются.

const Notifier = {
  PREFIX: "f1w_",
  RESYNC_ID: "f1w_resync",

  offsetText(min) {
    if (min <= 0) return "Сессия начинается сейчас";
    if (min % 60 === 0) {
      const h = min / 60;
      return "Старт через " + h + " " + plural(h, "час", "часа", "часов");
    }
    return "Старт через " + min + " " + plural(min, "минуту", "минуты", "минут");
  },

  buildDesired(rounds, settings, now) {
    const out = [];
    rounds.forEach(function (r) {
      r.sessions.forEach(function (s) {
        if (sessionEnd(s) <= now) return; // завершённые сессии пропускаем
        settings.offsetsMin.forEach(function (off) {
          const trigger = s.start - off * MS.min;
          if (trigger <= now + 10000) return; // моменты в прошлом не планируем
          const def = sessionDef(s.key);
          const startDate = new Date(s.start);
          out.push({
            id: Notifier.PREFIX + r.season + "_" + r.round + "_" + s.key + "_" + off + "_" + Math.floor(s.start / MS.min),
            date: new Date(trigger),
            title: r.gp + " — " + def.name,
            subtitle: r.country,
            body: Notifier.offsetText(off) + " · " + fmtWeekdayTime(startDate) + " (время iPhone)",
            round: r
          });
        });
      });
    });
    out.sort(function (a, b) { return a.date - b.date; });
    return out;
  },

  async ours() {
    const all = await Notification.allPending();
    return all.filter(function (n) { return n.identifier && n.identifier.indexOf(Notifier.PREFIX) === 0; });
  },

  async removeAllOurs() {
    const mine = await this.ours();
    if (mine.length) await Notification.removePending(mine.map(function (n) { return n.identifier; }));
    return mine.length;
  },

  // Приводит набор запланированных уведомлений к расписанию
  async sync(rounds, settings, now) {
    now = now || nowMs();
    const report = { enabled: !!settings.notificationsEnabled, removed: 0, added: 0, total: 0, truncated: false, errors: [] };
    if (!settings.notificationsEnabled) {
      report.removed = await this.removeAllOurs();
      return report;
    }

    let desired = this.buildDesired(rounds, settings, now);
    const cap = CONFIG.maxNotifications - 1; // один слот — под напоминание «обновить»
    if (desired.length > cap) { desired = desired.slice(0, cap); report.truncated = true; }

    // Напоминание открыть скрипт: iOS не позволяет обновлять уведомления в фоне
    let resync = null;
    if (report.truncated && desired.length) {
      const lastRound = desired[desired.length - 1].round;
      const firstStart = lastRound.sessions[0].start;
      const when = firstStart - 24 * MS.hour;
      if (when > now + 5 * MS.min) {
        resync = {
          id: this.RESYNC_ID, date: new Date(when),
          title: "F1: обновите уведомления",
          subtitle: "Запланировано до: " + lastRound.gp,
          body: "Откройте скрипт F1 Widget в Scriptable — уведомления будут продлены на следующие этапы."
        };
      }
    }
    const wanted = desired.concat(resync ? [resync] : []);

    const mine = await this.ours();
    const wantedIds = {};
    wanted.forEach(function (d) { wantedIds[d.id] = true; });
    const pendingIds = {};
    const toRemove = [];
    mine.forEach(function (n) {
      if (wantedIds[n.identifier] && !pendingIds[n.identifier]) pendingIds[n.identifier] = true;
      else toRemove.push(n.identifier); // устаревшее или дубль
    });
    if (toRemove.length) { await Notification.removePending(toRemove); report.removed = toRemove.length; }

    for (let i = 0; i < wanted.length; i++) {
      const d = wanted[i];
      if (pendingIds[d.id]) continue;
      try {
        const n = new Notification();
        n.identifier = d.id;
        n.title = d.title;
        n.subtitle = d.subtitle;
        n.body = d.body;
        n.sound = "default";
        n.threadIdentifier = "f1w";
        n.openURL = URLScheme.forRunningScript();
        n.setTriggerDate(d.date);
        await n.schedule();
        report.added++;
      } catch (e) {
        report.errors.push(errText(e));
        break; // например, нет разрешения — дальше нет смысла
      }
    }
    report.total = Object.keys(pendingIds).length + report.added;
    return report;
  }
};

// =====================================================================
// 8. UI — виджет Medium
// =====================================================================

const MEDIUM_BY_SCREEN = {
  "440x956": [364, 170], "430x932": [364, 170], "428x926": [364, 170], "414x896": [360, 169],
  "414x736": [348, 159], "402x874": [338, 158], "393x852": [338, 158], "390x844": [338, 158],
  "375x812": [329, 155], "375x667": [321, 148]
};

// Размер Medium-виджета в пунктах. Вёрстка пропорциональна, поэтому небольшая
// неточность таблицы для новых моделей только слегка меняет масштаб.
function mediumSize() {
  let w = 360, h = 169;
  try {
    const s = Device.screenSize();
    const sw = Math.min(s.width, s.height), sh = Math.max(s.width, s.height);
    const known = MEDIUM_BY_SCREEN[Math.round(sw) + "x" + Math.round(sh)];
    if (known) { w = known[0]; h = known[1]; }
    else if (sw >= 430) { w = 364; h = 170; }
    else if (sw >= 410) { w = 360; h = 169; }
    else if (sw >= 385) { w = 338; h = 158; }
    else { w = 321; h = 148; }
  } catch (e) { /* значения по умолчанию */ }
  return { w: w, h: h };
}

function uiFont(size, weight) {
  switch (weight) {
    case "heavy": return Font.heavySystemFont(size);
    case "bold": return Font.boldSystemFont(size);
    case "semibold": return Font.semiboldSystemFont(size);
    case "medium": return Font.mediumSystemFont(size);
    case "mono": return Font.boldMonospacedSystemFont(size);
    default: return Font.systemFont(size);
  }
}

function uiText(stack, text, size, weight, color, o) {
  o = o || {};
  const t = stack.addText(text);
  t.font = uiFont(size, weight);
  t.textColor = new Color(color);
  t.lineLimit = o.lines || 1;
  t.minimumScaleFactor = o.scale || 0.7;
  return t;
}

function newBaseWidget() {
  const w = new ListWidget();
  const g = new LinearGradient();
  g.colors = [new Color(COLORS.bg1), new Color(COLORS.bg2)];
  g.locations = [0, 1];
  w.backgroundGradient = g;
  w.url = URLScheme.forRunningScript(); // тап по виджету открывает меню скрипта
  return w;
}

// Сообщение вместо данных (нет сети и кэша, сезон закончен, не тот размер)
function buildMessageWidget(title, line1, line2) {
  const w = newBaseWidget();
  w.setPadding(12, 14, 10, 14);
  const head = w.addStack();
  head.centerAlignContent();
  head.spacing = 5;
  const bar = head.addStack(); bar.size = new Size(3, 12); bar.backgroundColor = new Color(COLORS.red); bar.cornerRadius = 1;
  uiText(head, title, 12, "heavy", COLORS.white);
  w.addSpacer(8);
  uiText(w, line1, 13, "bold", COLORS.text, { lines: 3, scale: 0.8 });
  if (line2) { w.addSpacer(4); uiText(w, line2, 10, "regular", COLORS.dim, { lines: 4, scale: 0.8 }); }
  w.addSpacer();
  w.refreshAfterDate = new Date(nowMs() + 30 * MS.min);
  return w;
}

// Когда в следующий раз попросить iOS обновить виджет (iOS решает сам: это пожелание)
function nextRefreshDate(state, now) {
  let interval = 60 * MS.min;
  let cap = Infinity;
  if (state.kind === "live") {
    interval = 5 * MS.min;
    cap = sessionEnd(state.session) + MS.min;
  } else if (state.kind === "countdown") {
    const left = state.target - now;
    interval = left <= 2 * MS.hour ? 5 * MS.min : left <= MS.day ? 15 * MS.min : 60 * MS.min;
    cap = state.target + 20000;
  } else if (state.kind === "date_only") {
    interval = 3 * 60 * MS.min;
  }
  return new Date(Math.min(now + interval, cap > now ? cap : now + MS.min));
}

function buildLeftColumn(left, ctx) {
  const st = ctx.state, r = st.round, now = ctx.now;

  const head = left.addStack();
  head.centerAlignContent();
  head.spacing = 4;
  const bar = head.addStack(); bar.size = new Size(3, 11); bar.backgroundColor = new Color(COLORS.red); bar.cornerRadius = 1;
  uiText(head, "F1 " + ctx.season, 10, "heavy", COLORS.white);
  uiText(head, "этап " + (r.round || st.index + 1) + "/" + ctx.rounds.length, 8, "medium", COLORS.dim);

  left.addSpacer(3);
  uiText(left, r.gp, 14, "heavy", COLORS.white, { lines: 2, scale: 0.75 });

  left.addSpacer(2);
  const place = [r.city, r.country].filter(function (x) { return x; }).join(", ");
  uiText(left, place, 8.5, "medium", COLORS.dim, { scale: 0.7 });
  if (r.circuit) uiText(left, r.circuit, 8.5, "regular", COLORS.faint, { scale: 0.7 });

  left.addSpacer(2);
  const dates = left.addStack();
  dates.centerAlignContent();
  dates.spacing = 5;
  uiText(dates, fmtRange(r.start, r.end), 10.5, "bold", COLORS.white);
  if (r.sprint) uiText(dates, "СПРИНТ", 7, "heavy", COLORS.red);

  left.addSpacer();

  const rule = left.addStack();
  rule.size = new Size(ctx.dim.leftW, 1);
  rule.backgroundColor = new Color(COLORS.line);
  left.addSpacer(3);

  if (st.kind === "live") {
    const pillRow = left.addStack();
    pillRow.centerAlignContent();
    pillRow.spacing = 5;
    const pill = pillRow.addStack();
    pill.backgroundColor = new Color(COLORS.red);
    pill.cornerRadius = 3;
    pill.setPadding(1.5, 5, 1.5, 5);
    uiText(pill, "● LIVE", 9, "heavy", COLORS.white);
    uiText(pillRow, "с " + fmtTime(new Date(st.session.start)), 8, "medium", COLORS.dim);
    left.addSpacer(2);
    uiText(left, sessionDef(st.session.key).name.toUpperCase(), 14, "heavy", COLORS.white, { lines: 2, scale: 0.6 });
  } else if (st.kind === "countdown") {
    const def = sessionDef(st.session.key);
    uiText(left, def.short + " · " + fmtWeekdayTime(new Date(st.session.start)), 9, "semibold", COLORS.text, { scale: 0.7 });
    left.addSpacer(2);
    uiText(left, st.phase === "pre" ? "ДО ГРАН-ПРИ" : "ДО СТАРТА", 7, "heavy", COLORS.red);
    const remaining = st.target - now;
    if (remaining < MS.hour) {
      const row = left.addStack();
      const timer = row.addDate(new Date(st.target));
      timer.applyTimerStyle();
      timer.font = uiFont(17, "mono");
      timer.textColor = new Color(COLORS.white);
      timer.lineLimit = 1;
    } else {
      uiText(left, fmtCountdown(remaining).toUpperCase(), 15, "heavy", COLORS.white, { scale: 0.55 });
    }
  } else { // date_only: время сессий ещё не опубликовано
    uiText(left, "Время сессий пока не опубликовано", 8.5, "medium", COLORS.dim, { lines: 2, scale: 0.8 });
    left.addSpacer(2);
    if (st.inWeekend) {
      uiText(left, "УИКЕНД ИДЁТ", 14, "heavy", COLORS.white, { scale: 0.6 });
    } else {
      uiText(left, "ДО УИКЕНДА", 7, "heavy", COLORS.red);
      const d = st.daysToStart;
      uiText(left, (d + " " + plural(d, "день", "дня", "дней")).toUpperCase(), 15, "heavy", COLORS.white, { scale: 0.6 });
    }
  }
}

function buildCenterColumn(center, ctx) {
  const r = ctx.state.round;
  const w = ctx.dim.centerW, h = ctx.dim.innerH;
  if (ctx.track) {
    const img = center.addImage(TrackDb.draw(ctx.track, w, h));
    img.imageSize = new Size(w, h);
    img.centerAlignImage();
  } else {
    // Честная заглушка: достоверной схемы нет — ничего не выдумываем
    center.centerAlignContent();
    const box = center.addStack();
    box.layoutVertically();
    box.size = new Size(w - 6, h - 20);
    box.borderColor = new Color(COLORS.line);
    box.borderWidth = 1;
    box.cornerRadius = 8;
    box.setPadding(8, 6, 8, 6);
    box.centerAlignContent();
    uiText(box, r.circuit || r.city || "Трасса", 9.5, "bold", COLORS.text, { lines: 3, scale: 0.7 });
    box.addSpacer(4);
    uiText(box, "Достоверная схема трассы пока недоступна", 7.5, "regular", COLORS.dim, { lines: 4, scale: 0.8 });
  }
}

function buildRightColumn(right, ctx) {
  uiText(right, "ДАЛЕЕ", 7.5, "heavy", COLORS.red);
  right.addSpacer(4);
  const list = ctx.state.next.slice(0, CONFIG.nextCount);
  if (!list.length) {
    uiText(right, "Больше этапов в календаре нет", 8.5, "regular", COLORS.dim, { lines: 3, scale: 0.8 });
  }
  list.forEach(function (n, i) {
    const item = right.addStack();
    item.layoutVertically();
    item.spacing = 1;
    uiText(item, n.short, 11, "bold", COLORS.white, { scale: 0.65 });
    const sub = item.addStack();
    sub.spacing = 4;
    sub.centerAlignContent();
    uiText(sub, fmtRange(n.start, n.end), 8.5, "regular", COLORS.dim);
    if (n.sprint) uiText(sub, "S", 7.5, "heavy", COLORS.red);
    if (i < list.length - 1) right.addSpacer(5);
  });
  right.addSpacer();

  const stamp = ctx.lastOk ? fmtDateTime(new Date(ctx.lastOk)) : "—";
  let status = "обн. " + stamp;
  if (ctx.source === "baseline") status = "календарь без времени сессий · " + status;
  if (ctx.offline) status = "офлайн · " + status;
  uiText(right, status, 6.5, "regular", COLORS.faint, { lines: 3, scale: 0.7 });
}

function buildMediumWidget(ctx) {
  const size = mediumSize();
  const w = newBaseWidget();
  w.setPadding(9, 12, 8, 12);
  w.spacing = 0;

  const innerW = size.w - 24, innerH = size.h - 17;
  const gap = 6;
  const avail = innerW - 3 * gap - 1;
  const leftW = Math.round(avail * 0.41);
  const centerW = Math.round(avail * 0.34);
  const rightW = avail - leftW - centerW;
  ctx.dim = { innerW: innerW, innerH: innerH, leftW: leftW, centerW: centerW, rightW: rightW };

  const root = w.addStack();
  root.layoutHorizontally();
  root.size = new Size(innerW, innerH);
  root.spacing = gap;

  const left = root.addStack(); left.layoutVertically(); left.size = new Size(leftW, innerH);
  const center = root.addStack(); center.layoutVertically(); center.size = new Size(centerW, innerH); center.centerAlignContent();
  const sep = root.addStack(); sep.size = new Size(1, innerH); sep.backgroundColor = new Color(COLORS.line);
  const right = root.addStack(); right.layoutVertically(); right.size = new Size(rightW, innerH);

  buildLeftColumn(left, ctx);
  buildCenterColumn(center, ctx);
  buildRightColumn(right, ctx);

  w.refreshAfterDate = nextRefreshDate(ctx.state, ctx.now);
  return w;
}

// =====================================================================
// 9. Загрузка контекста (общая для виджета и меню)
// =====================================================================

async function loadContext(season, opts) {
  opts = opts || {};
  const now = nowMs();
  const prefs = Prefs.load();
  let effectiveSeason = season;
  let sched = await Sched.load(season, opts);
  let state = Sched.computeState(sched.rounds, now);

  // Сезон закончился — пробуем следующий (например, 2028), если его календарь уже опубликован
  if (state.kind === "season_over" && CONFIG.autoNextSeason) {
    const s2 = await Sched.load(season + 1, opts);
    const st2 = Sched.computeState(s2.rounds, now);
    if (st2.kind !== "season_over") { sched = s2; state = st2; effectiveSeason = season + 1; }
  }

  let track = null, trackInfo = null;
  if (state.round && state.round.circuitKey) {
    const geo = CIRCUIT_BY_KEY[state.round.circuitKey].geo;
    trackInfo = await TrackDb.get(geo, { noNetwork: !!opts.noNetwork });
    track = trackInfo.track;
  }

  return {
    now: now, season: effectiveSeason, requestedSeason: season, prefs: prefs,
    rounds: sched.rounds, state: state, source: sched.source,
    lastOk: sched.lastOk, offline: sched.offline, error: sched.error,
    track: track, trackInfo: trackInfo
  };
}

// Синхронизация уведомлений, если нужна (по хэшу расписания). Best-effort.
async function maybeSyncNotifications(ctx, force) {
  try {
    if (!ctx.prefs.notificationsEnabled && !force) return null;
    const hash = Sched.hash(ctx.rounds, ctx.now) + ":" + ctx.prefs.offsetsMin.join(",") + ":" + (ctx.prefs.notificationsEnabled ? 1 : 0);
    const meta = Meta.read();
    const fresh = meta.notifHash === hash && meta.notifAt && ctx.now - meta.notifAt < 12 * MS.hour;
    if (fresh && !force) return null;
    const report = await Notifier.sync(ctx.rounds, ctx.prefs, ctx.now);
    if (!report.errors.length) Meta.update(function (m) { m.notifHash = hash; m.notifAt = ctx.now; });
    return report;
  } catch (e) {
    return { enabled: !!ctx.prefs.notificationsEnabled, removed: 0, added: 0, total: 0, truncated: false, errors: [errText(e)] };
  }
}

function widgetFromContext(ctx) {
  if (!ctx.rounds.length) {
    return buildMessageWidget("F1 " + ctx.requestedSeason, "Нет данных расписания",
      "Подключитесь к интернету и откройте скрипт в Scriptable — расписание сохранится в кэш." +
      (ctx.error ? " Причина: " + ctx.error : ""));
  }
  if (ctx.state.kind === "season_over") {
    return buildMessageWidget("F1 " + ctx.requestedSeason, "Сезон завершён",
      "Календарь следующего сезона пока не опубликован в источнике данных.");
  }
  return buildMediumWidget(ctx);
}

// =====================================================================
// 10. MENU — запуск внутри Scriptable
// =====================================================================

function statusLines(ctx) {
  const lines = [];
  lines.push("Источник расписания: " + (ctx.source === "api" ? "Jolpica F1 API" :
    ctx.source === "baseline" ? "календарь F1/FIA (время сессий ещё не опубликовано)" : "нет данных"));
  lines.push("Последнее успешное обновление: " + (ctx.lastOk ? fmtDateTime(new Date(ctx.lastOk)) : "никогда"));
  if (ctx.offline) lines.push("Сейчас источник недоступен, используется кэш" + (ctx.error ? " (" + ctx.error + ")" : ""));
  lines.push("Схем трасс в локальной базе: " + TrackDb.count());
  lines.push("Уведомления: " + (ctx.prefs.notificationsEnabled ? "включены" : "выключены"));
  return lines.join("\n");
}

async function showAlert(title, message) {
  const a = new Alert();
  a.title = title;
  a.message = message;
  a.addAction("OK");
  await a.presentAlert();
}

function scheduleDescription(ctx) {
  const r = ctx.state.round;
  if (!r) return "Нет ближайшего этапа.";
  const lines = [r.gp + " (" + fmtRange(r.start, r.end) + ")"];
  if (!r.sessions.length) {
    lines.push("Время сессий пока не опубликовано в источнике данных.");
  } else {
    r.sessions.forEach(function (s) {
      const d = new Date(s.start);
      const local = r.tz ? fmtInZone(s.start, r.tz) : null;
      lines.push(sessionDef(s.key).name + ": " + fmtWeekdayTime(d) + " (ваше время)" + (local ? " · на трассе " + local : ""));
    });
  }
  return lines.join("\n");
}

async function showPending() {
  const mine = await Notifier.ours();
  if (!mine.length) { await showAlert("Запланированные уведомления", "Нет запланированных уведомлений F1."); return; }
  const rows = mine.map(function (n) { return { id: n.identifier, t: n.nextTriggerDate ? n.nextTriggerDate.getTime() : 0, title: n.title, body: n.body }; });
  rows.sort(function (a, b) { return a.t - b.t; });
  const head = "Всего: " + mine.length + " (лимит iOS — 64 на приложение)\n";
  const list = rows.slice(0, 10).map(function (x) {
    return (x.t ? fmtDateTime(new Date(x.t)) : "—") + " · " + x.title;
  }).join("\n");
  await showAlert("Запланированные уведомления", head + "\nБлижайшие:\n" + list + (rows.length > 10 ? "\n…" : ""));
}

async function runMenu(season) {
  let ctx = await loadContext(season, {});
  await maybeSyncNotifications(ctx, false); // при ручном запуске подтягиваем расписание уведомлений

  while (true) {
    const a = new Alert();
    a.title = "F1 Widget · сезон " + ctx.season;
    a.message = statusLines(ctx);
    const items = [
      "Предпросмотр виджета (Medium)",
      "Расписание ближайшего этапа",
      "Обновить расписание и схему трассы",
      "Включить уведомления",
      "Отключить уведомления",
      "Обновить расписание уведомлений",
      "Проверить запланированные уведомления",
      "Сбросить настройки уведомлений",
      "Скачать схемы всех трасс сезона",
      "О программе и диагностика",
      "Очистить кэш"
    ];
    items.forEach(function (t) { a.addAction(t); });
    a.addCancelAction("Закрыть");
    const i = await a.presentSheet();
    if (i < 0) break;

    try {
      if (i === 0) {
        const w = widgetFromContext(ctx);
        await w.presentMedium();
      } else if (i === 1) {
        await showAlert("Ближайший этап", scheduleDescription(ctx));
      } else if (i === 2) {
        ctx = await loadContext(season, { force: true });
        await maybeSyncNotifications(ctx, false);
        await showAlert("Обновление", ctx.offline
          ? "Источник недоступен, показан сохранённый кэш.\n" + (ctx.error || "")
          : "Готово.\n\n" + statusLines(ctx));
      } else if (i === 3) {
        ctx.prefs.notificationsEnabled = true;
        Prefs.save(ctx.prefs);
        const rep = await maybeSyncNotifications(ctx, true);
        await showAlert("Уведомления включены", reportText(rep));
      } else if (i === 4) {
        ctx.prefs.notificationsEnabled = false;
        Prefs.save(ctx.prefs);
        const rep = await maybeSyncNotifications(ctx, true);
        await showAlert("Уведомления отключены", "Удалено запланированных: " + (rep ? rep.removed : 0));
      } else if (i === 5) {
        ctx = await loadContext(season, { force: true });
        const rep = await maybeSyncNotifications(ctx, true);
        await showAlert("Расписание уведомлений", ctx.prefs.notificationsEnabled ? reportText(rep) : "Уведомления выключены — сначала включите их.");
      } else if (i === 6) {
        await showPending();
      } else if (i === 7) {
        const removed = await Notifier.removeAllOurs();
        ctx.prefs = Prefs.reset();
        Meta.update(function (m) { delete m.notifHash; delete m.notifAt; });
        await showAlert("Настройки уведомлений сброшены", "Удалено запланированных: " + removed + ". Уведомления выключены.");
      } else if (i === 8) {
        const keys = [];
        ctx.rounds.forEach(function (r) { if (r.circuitKey && keys.indexOf(r.circuitKey) === -1) keys.push(r.circuitKey); });
        const rep = await TrackDb.downloadAll(keys, false);
        ctx = await loadContext(season, {});
        await showAlert("Схемы трасс", "Готово: " + rep.ok + " из " + keys.length +
          (rep.failed.length ? "\n\nНе удалось:\n" + rep.failed.join("\n") : ""));
      } else if (i === 9) {
        const meta = Meta.read();
        await showAlert("О программе", "F1 Widget " + CONFIG.version +
          "\nФормат БД расписания: v" + CONFIG.scheduleDbVersion + ", БД трасс: v" + CONFIG.trackDbVersion +
          "\nЭтапов в календаре: " + ctx.rounds.length +
          "\nРезервный календарь: " + (BASELINE[ctx.season] ? BASELINE[ctx.season].label : "нет для этого сезона") +
          "\nСинхронизация уведомлений: " + (meta.notifAt ? fmtDateTime(new Date(meta.notifAt)) : "ещё не было") +
          "\nПапка данных: " + Store.dir +
          "\n\nСхемы трасс: открытый набор bacinger/f1-circuits (MIT), неофициальный.");
      } else if (i === 10) {
        Store.clearAll();
        ctx = await loadContext(season, {});
        await showAlert("Кэш очищен", "Настройки и кэш удалены; расписание загружено заново.");
      }
    } catch (e) {
      await showAlert("Ошибка", errText(e));
    }
  }
}

function reportText(rep) {
  if (!rep) return "Расписание уведомлений уже актуально.";
  if (rep.errors && rep.errors.length) return "Не удалось запланировать: " + rep.errors[0] + "\nПроверьте, что iOS разрешил уведомления для Scriptable.";
  return "Запланировано новых: " + rep.added + ", удалено устаревших: " + rep.removed + ", всего: " + rep.total +
    (rep.truncated ? "\n\nЛимит iOS не позволяет охватить весь сезон. Откройте скрипт позже — уведомления продлятся." : "");
}

// =====================================================================
// 11. MAIN
// =====================================================================

async function main() {
  const season = resolveSeason();
  if (config.runsInWidget) {
    const family = config.widgetFamily;
    let widget;
    if (family && family !== "medium") {
      widget = buildMessageWidget("F1 " + season, "Нужен размер Medium (2×1)",
        "Этот виджет рассчитан только на средний размер. Удалите его и добавьте Scriptable ещё раз, выбрав средний виджет.");
    } else {
      const ctx = await loadContext(season, {});
      await maybeSyncNotifications(ctx, false); // best-effort: iOS может не дать выполнить это в фоне
      widget = widgetFromContext(ctx);
    }
    Script.setWidget(widget);
  } else {
    await runMenu(season);
  }
  Script.complete();
}

await main();
