// Сборщик: работает внутри GitHub Actions, смотрит профиль/статус через ваш Telegram-аккаунт
// и отправляет изменения в ваш Cloudflare Worker. Больше он никуда ничего не отправляет.
//
// ВАЖНО: логи GitHub Actions в публичном репозитории видны всем, поэтому здесь
// НИКОГДА не выводим имена, username и статусы — только служебные сообщения.
//
// Коды выхода: 0 — отработал свой срок; 2 — сессия Telegram мертва (цепочка запусков
// останавливается); 3 — зависание/потеря связи (workflow сам запустит свежий запуск).
import pkg from 'telegram';
import sessions from 'telegram/sessions/index.js';
import bigInt from 'big-integer';

const { TelegramClient, Api } = pkg;
const { StringSession } = sessions;
const ENV = process.env;

const need = (k) => {
  if (!ENV[k]) { console.error('Не задана переменная ' + k); process.exit(1); }
  return ENV[k];
};

export const CONFIG = {
  apiId: Number(need('TG_API_ID')),
  apiHash: need('TG_API_HASH'),
  session: need('TG_SESSION'),
  worker: need('WORKER_URL').replace(/\/+$/, ''),
  token: need('INGEST_TOKEN'),
  runMs: Number(ENV.RUN_MINUTES || 45) * 60000,
  pollMs: Number(ENV.POLL_SECONDS || 20) * 1000,
  bioEvery: Number(ENV.BIO_EVERY_SEC || 600),
  giftsEvery: Number(ENV.GIFTS_EVERY_SEC || 900),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
// Сессия действительно мертва. AUTH_KEY_DUPLICATED сюда НЕ входит: это временная ошибка,
// когда Telegram ещё не закрыл прошлое подключение предыдущего запуска.
const FATAL = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN']);

const errMsg = (e) => String((e && (e.errorMessage || e.message)) || e).slice(0, 100);

// диагностика: уходит воркеру и видна в боте на экране «Состояние системы»
const diag = { started: nowSec(), restarts: 0, err: '', errAt: 0 };
const note = (label, e) => { diag.err = `${label}: ${errMsg(e)}`; diag.errAt = nowSec(); };

let TIMEOUT_MS = 30000;
const withTimeout = (p, ms, label) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(Object.assign(new Error('timeout ' + label), { timeout: true })), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

// ---------- связь с воркером ----------
async function api(path, body) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(CONFIG.worker + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + CONFIG.token, 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(20000),
      });
      if (r.ok) return await r.json();
      lastErr = new Error('worker http ' + r.status);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { lastErr = e; }
    await sleep(2000 * (i + 1));
  }
  throw lastErr;
}

// ---------- обёртка для вызовов Telegram: таймаут, flood-wait, фатальные ошибки ----------
async function call(fn, label, ms = TIMEOUT_MS) {
  try {
    return await withTimeout(fn(), ms, label);
  } catch (e) {
    const m = errMsg(e);
    if (FATAL.has(m)) throw Object.assign(new Error(m), { fatal: true });
    if (e && e.seconds) {
      const s = Math.min(Number(e.seconds), 120);
      console.log(`flood wait ${s}s (${label})`);
      note(label, 'FLOOD_WAIT ' + s);
      await sleep((s + 1) * 1000);
      return undefined;
    }
    if (m === 'AUTH_KEY_DUPLICATED') {
      console.log('AUTH_KEY_DUPLICATED, жду 60 с');
      note(label, m);
      await sleep(60000);
      return undefined;
    }
    console.log(`${label}: ${m}`);
    note(label, e);
    return undefined;
  }
}

// ---------- преобразование данных Telegram ----------
export function statusOf(user, now) {
  const s = user.status;
  const c = s && s.className;
  if (c === 'UserStatusOnline') {
    const exp = Number(s.expires);
    return exp > now ? { kind: 'online' } : { kind: 'offline', was_online: exp };
  }
  if (c === 'UserStatusOffline') return { kind: 'offline', was_online: Number(s.wasOnline) };
  if (c === 'UserStatusRecently') return { kind: 'recently' };
  if (c === 'UserStatusLastWeek') return { kind: 'lastweek' };
  if (c === 'UserStatusLastMonth') return { kind: 'lastmonth' };
  return { kind: 'empty' };
}

export function usernameOf(u) {
  if (u.username) return u.username;
  const a = (u.usernames || []).find((x) => x.active);
  return a ? a.username : '';
}

export function observationOf(u, now) {
  const st = statusOf(u, now);
  return {
    id: String(u.id),
    username: usernameOf(u),
    name: [u.firstName, u.lastName].filter(Boolean).join(' '),
    kind: st.kind,
    was_online: st.was_online || null,
    photo_id: u.photo && u.photo.className === 'UserProfilePhoto' ? String(u.photo.photoId) : '',
  };
}

export function needsSend(row, obs) {
  return row.kind !== obs.kind
    || (obs.kind === 'offline' && obs.was_online && obs.was_online !== row.last_seen)
    || (row.photo_id ?? null) !== obs.photo_id
    || (row.name ?? null) !== obs.name
    || (row.username ?? null) !== obs.username
    || !row.avatars_seeded;
}

export function giftOf(g) {
  const gift = g.gift || {};
  const stars = gift.stars != null ? String(gift.stars) : '';
  let title;
  if (gift.className === 'StarGiftUnique') title = `${gift.title || 'Уникальный подарок'}${gift.num ? ' #' + gift.num : ''}`;
  else title = `Подарок${stars ? ` (${stars} ⭐)` : ''}`;
  const key = [g.date, gift.id != null ? String(gift.id) : '', g.msgId ?? g.savedId ?? ''].join('-');
  return { id: key, date: Number(g.date) || 0, title };
}

// ---------- основной цикл ----------
export async function run(client, opts = {}) {
  TIMEOUT_MS = opts.timeoutMs ?? 30000;
  const watchdogMs = opts.watchdogMs ?? 300000;
  const exit = opts.exit ?? ((c) => process.exit(c));
  const resolved = new Map();      // ref -> { input, peer }
  const errState = new Map();      // ref -> последняя отправленная ошибка
  const timers = new Map();        // target_id -> { bio, gifts }
  const lastCheck = new Map();     // target_id -> время прошлой успешной проверки
  let pendingResolve = {};
  let lastOk = Date.now();
  let fails = 0;
  const deadline = Date.now() + (opts.runMs ?? CONFIG.runMs);
  const pollMs = opts.pollMs ?? CONFIG.pollMs;

  // сторож: если 5 минут нет ни одной успешной проверки — выходим, workflow запустит свежий запуск
  const wd = setInterval(() => {
    if (Date.now() - lastOk > watchdogMs) {
      console.error('Сторож: нет успешных проверок слишком долго, перезапуск.');
      exit(3);
    }
  }, Math.max(100, Math.min(30000, watchdogMs / 4)));
  if (wd.unref) wd.unref();

  async function reconnect() {
    diag.restarts++;
    console.log('Переподключение к Telegram');
    try { await withTimeout(client.disconnect(), 10000, 'disconnect'); } catch { /* уже оборвано */ }
    try { await withTimeout(client.connect(), 30000, 'connect'); } catch (e) { note('connect', e); }
  }

  async function resolve(ref) {
    if (resolved.has(ref)) return resolved.get(ref);
    const ent = await withTimeout(client.getEntity(/^\d+$/.test(ref) ? bigInt(ref) : ref), TIMEOUT_MS, 'resolve');
    if (!ent || ent.className !== 'User') throw new Error('это не пользователь');
    const e = {
      input: new Api.InputUser({ userId: ent.id, accessHash: ent.accessHash }),
      peer: new Api.InputPeerUser({ userId: ent.id, accessHash: ent.accessHash }),
    };
    resolved.set(ref, e);
    return e;
  }

  async function fetchPhotos(e, limit) {
    const r = await call(() => client.invoke(new Api.photos.GetUserPhotos({ userId: e.input, offset: 0, maxId: bigInt(0), limit })), 'photos');
    if (!r) return { ok: false, items: [] };
    const photos = (r.photos || []).filter((p) => p.className === 'Photo');
    const items = [];
    for (const p of photos) {
      const buf = await call(() => client.downloadMedia(p), 'download', 60000);
      if (buf && buf.length && buf.length < 1_000_000) items.push({ id: String(p.id), date: Number(p.date), mime: 'image/jpeg', b64: Buffer.from(buf).toString('base64') });
      await sleep(300);
    }
    return { ok: items.length > 0 || photos.length === 0, items };
  }

  async function fetchGifts(e) {
    const r = await call(() => client.invoke(new Api.payments.GetSavedStarGifts({ peer: e.peer, offset: '', limit: 100 })), 'gifts');
    if (!r) return undefined;
    return (r.gifts || []).map(giftOf);
  }

  async function cycle() {
    const sync = await api('/api/sync', { resolve: pendingResolve, diag });
    pendingResolve = {};
    const entries = [];
    for (const row of sync.targets) {
      try {
        const e = await resolve(row.ref);
        if (errState.has(row.ref)) { pendingResolve[row.ref] = null; errState.delete(row.ref); }
        entries.push({ row, e });
      } catch (err) {
        const msg = errMsg(err).slice(0, 80);
        if (errState.get(row.ref) !== msg) { pendingResolve[row.ref] = msg; errState.set(row.ref, msg); }
      }
    }
    if (!entries.length) { lastOk = Date.now(); return; }

    const users = await call(() => client.invoke(new Api.users.GetUsers({ id: entries.map((x) => x.e.input) })), 'users');
    if (!users) {
      if (++fails >= 3) { fails = 0; await reconnect(); }
      return;
    }
    fails = 0;
    lastOk = Date.now();
    const now = nowSec();

    for (let i = 0; i < entries.length; i++) {
      const { row, e } = entries[i];
      const u = users[i];
      if (!u || u.className !== 'User' || u.deleted) {
        if (errState.get(row.ref) !== 'аккаунт удалён') { pendingResolve[row.ref] = 'аккаунт удалён'; errState.set(row.ref, 'аккаунт удалён'); }
        continue;
      }
      const obs = observationOf(u, now);
      const payload = { target_id: row.id };
      if (lastCheck.has(row.id)) payload.prev_check = lastCheck.get(row.id);
      let send = needsSend(row, obs);

      const tm = timers.get(row.id) || { bio: 0, gifts: 0 };
      timers.set(row.id, tm);

      // аватарки: только когда изменился photo_id или это первая проверка
      if ((row.photo_id ?? null) !== obs.photo_id || !row.avatars_seeded) {
        if (!obs.photo_id) payload.photos = [];
        else {
          const ph = await fetchPhotos(e, row.avatars_seeded ? 3 : 10);
          if (ph.ok) payload.photos = ph.items;
          else obs.photo_id = row.photo_id ?? ''; // не получилось — повторим в следующем цикле
        }
        send = true;
      }
      if (now >= tm.bio) {
        const full = await call(() => client.invoke(new Api.users.GetFullUser({ id: e.input })), 'full');
        if (full && full.fullUser) { payload.bio = full.fullUser.about || ''; tm.bio = now + CONFIG.bioEvery; send = true; }
      }
      if (now >= tm.gifts) {
        tm.gifts = now + CONFIG.giftsEvery;
        const g = await fetchGifts(e);
        if (g) { payload.gifts = g; send = true; }
      }

      if (send) {
        payload.user = obs;
        await api('/api/observe', payload);
      }
      lastCheck.set(row.id, now);
    }
  }

  try {
    while (Date.now() < deadline) {
      const t0 = Date.now();
      try {
        await cycle();
      } catch (e) {
        if (e && e.fatal) throw e;
        note('cycle', e);
        console.log('cycle error:', errMsg(e));
      }
      const wait = Math.min(pollMs - (Date.now() - t0), deadline - Date.now());
      if (wait > 0) await sleep(wait);
    }
  } finally {
    clearInterval(wd);
  }
}

// ---------- запуск ----------
async function connectWithRetries(client) {
  for (let i = 0; i < 8; i++) {
    try {
      await withTimeout(client.connect(), 30000, 'connect');
      const ok = await withTimeout(client.checkAuthorization(), 30000, 'auth');
      if (!ok) throw Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { fatal: true });
      return;
    } catch (e) {
      const m = errMsg(e);
      if (e.fatal || FATAL.has(m)) throw Object.assign(new Error(m), { fatal: true });
      note('start', e);
      console.log(`Подключение не удалось (${m}), попытка ${i + 1}/8`);
      try { await withTimeout(client.disconnect(), 10000, 'disconnect'); } catch { /* ок */ }
      await sleep(m === 'AUTH_KEY_DUPLICATED' ? 60000 : 10000);
    }
  }
  throw new Error('не удалось подключиться к Telegram');
}

async function main() {
  process.on('unhandledRejection', (e) => { note('unhandled', e); console.log('unhandledRejection:', errMsg(e)); });
  process.on('uncaughtException', (e) => { note('uncaught', e); console.log('uncaughtException:', errMsg(e)); });

  const client = new TelegramClient(new StringSession(CONFIG.session), CONFIG.apiId, CONFIG.apiHash, { connectionRetries: 5 });
  client.setLogLevel('error');
  const bye = async (code) => {
    try { await withTimeout(client.disconnect(), 5000, 'disconnect'); } catch { /* ок */ }
    process.exit(code);
  };
  // GitHub при отмене присылает SIGTERM: успеваем закрыть соединение, чтобы следующий запуск не получил AUTH_KEY_DUPLICATED
  process.on('SIGTERM', () => bye(3));
  process.on('SIGINT', () => bye(3));

  try {
    await connectWithRetries(client);
    await run(client);
  } catch (e) {
    if (e && e.fatal) {
      console.error('Сессия Telegram больше не действует:', e.message);
      await api('/api/alert', { key: 'session', text: '⚠️ Сессия Telegram недействительна (' + e.message + '). Сборщик остановлен — нужно заново выполнить setup.bat.' }).catch(() => {});
      await bye(2);
    }
    console.error('Ошибка:', errMsg(e));
    await bye(3);
  }
  await bye(0);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('poller/index.js')) {
  main();
}
