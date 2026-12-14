// Сборщик: работает внутри GitHub Actions, смотрит профиль/статус через ваш Telegram-аккаунт
// и отправляет изменения в ваш Cloudflare Worker. Больше он никуда ничего не отправляет.
//
// ВАЖНО: логи GitHub Actions в публичном репозитории видны всем, поэтому здесь
// НИКОГДА не выводим имена, username и статусы — только служебные сообщения.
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
  runMs: Number(ENV.RUN_MINUTES || 55) * 60000,
  pollMs: Number(ENV.POLL_SECONDS || 30) * 1000,
  bioEvery: Number(ENV.BIO_EVERY_SEC || 600),
  storiesEvery: Number(ENV.STORIES_EVERY_SEC || 300),
  giftsEvery: Number(ENV.GIFTS_EVERY_SEC || 900),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const FATAL = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'AUTH_KEY_DUPLICATED']);

// ---------- связь с воркером ----------
async function api(path, body) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(CONFIG.worker + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + CONFIG.token, 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      if (r.ok) return await r.json();
      lastErr = new Error('worker http ' + r.status);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { lastErr = e; }
    await sleep(2000 * (i + 1));
  }
  throw lastErr;
}

// ---------- обёртка для вызовов Telegram ----------
async function call(fn, label) {
  try {
    return await fn();
  } catch (e) {
    const m = (e && (e.errorMessage || e.message)) || String(e);
    if (FATAL.has(m)) throw Object.assign(new Error(m), { fatal: true });
    if (e && e.seconds) {
      const s = Math.min(Number(e.seconds), 120);
      console.log(`flood wait ${s}s (${label})`);
      await sleep((s + 1) * 1000);
      return undefined;
    }
    console.log(`${label}: ${m}`);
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
  const resolved = new Map();      // ref -> { input, peer }
  const errState = new Map();      // ref -> последняя отправленная ошибка
  const timers = new Map();        // target_id -> { bio, stories, gifts }
  const sentStories = new Set();
  let pendingResolve = {};
  const deadline = Date.now() + (opts.runMs ?? CONFIG.runMs);
  const pollMs = opts.pollMs ?? CONFIG.pollMs;

  async function resolve(ref) {
    if (resolved.has(ref)) return resolved.get(ref);
    const ent = await client.getEntity(/^\d+$/.test(ref) ? bigInt(ref) : ref);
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
      const buf = await call(() => client.downloadMedia(p), 'download');
      if (buf && buf.length && buf.length < 1_000_000) items.push({ id: String(p.id), date: Number(p.date), mime: 'image/jpeg', b64: Buffer.from(buf).toString('base64') });
      await sleep(300);
    }
    return { ok: items.length > 0 || photos.length === 0, items };
  }

  async function fetchStories(e) {
    const r = await call(() => client.invoke(new Api.stories.GetPeerStories({ peer: e.peer })), 'stories');
    if (!r) return undefined;
    const out = [];
    for (const s of (r.stories && r.stories.stories) || []) {
      if (s.className !== 'StoryItem' || sentStories.has(String(s.id))) continue;
      const isPhoto = s.media && s.media.className === 'MessageMediaPhoto';
      const item = {
        id: String(s.id), date: Number(s.date), expires: Number(s.expireDate) || null,
        kind: isPhoto ? 'photo' : 'video', caption: s.caption || '',
      };
      if (isPhoto) {
        const buf = await call(() => client.downloadMedia(s.media), 'story-download');
        if (buf && buf.length && buf.length < 1_000_000) { item.b64 = Buffer.from(buf).toString('base64'); item.mime = 'image/jpeg'; }
      }
      out.push(item);
      await sleep(300);
    }
    return out;
  }

  async function fetchGifts(e) {
    const r = await call(() => client.invoke(new Api.payments.GetSavedStarGifts({ peer: e.peer, offset: '', limit: 100 })), 'gifts');
    if (!r) return undefined;
    return (r.gifts || []).map(giftOf);
  }

  async function cycle() {
    const sync = await api('/api/sync', { resolve: pendingResolve });
    pendingResolve = {};
    const entries = [];
    for (const row of sync.targets) {
      try {
        const e = await resolve(row.ref);
        if (errState.has(row.ref)) { pendingResolve[row.ref] = null; errState.delete(row.ref); }
        entries.push({ row, e });
      } catch (err) {
        const msg = String((err && (err.errorMessage || err.message)) || err).slice(0, 80);
        if (errState.get(row.ref) !== msg) { pendingResolve[row.ref] = msg; errState.set(row.ref, msg); }
      }
    }
    if (!entries.length) return;

    const users = await call(() => client.invoke(new Api.users.GetUsers({ id: entries.map((x) => x.e.input) })), 'users');
    if (!users) return;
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
      let send = needsSend(row, obs);

      const tm = timers.get(row.id) || { bio: 0, stories: 0, gifts: 0 };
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
      if (now >= tm.stories) {
        tm.stories = now + CONFIG.storiesEvery;
        const st = await fetchStories(e);
        if (st && st.length) { payload.stories = st; send = true; }
      }
      if (now >= tm.gifts) {
        tm.gifts = now + CONFIG.giftsEvery;
        const g = await fetchGifts(e);
        if (g) { payload.gifts = g; send = true; }
      }

      if (send) {
        payload.user = obs;
        await api('/api/observe', payload);
        for (const s of payload.stories || []) sentStories.add(s.id);
      }
    }
  }

  while (Date.now() < deadline) {
    const t0 = Date.now();
    try {
      await cycle();
    } catch (e) {
      if (e && e.fatal) throw e;
      console.log('cycle error:', (e && e.message) || String(e));
    }
    const wait = Math.min(pollMs - (Date.now() - t0), deadline - Date.now());
    if (wait > 0) await sleep(wait);
  }
}

// ---------- запуск ----------
async function main() {
  const client = new TelegramClient(new StringSession(CONFIG.session), CONFIG.apiId, CONFIG.apiHash, { connectionRetries: 5 });
  client.setLogLevel('error');
  await client.connect();
  try {
    if (!(await client.checkAuthorization())) throw Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { fatal: true });
    await run(client);
  } catch (e) {
    if (e && e.fatal) {
      console.error('Сессия Telegram больше не действует:', e.message);
      await api('/api/alert', { key: 'session', text: '⚠️ Сессия Telegram недействительна (' + e.message + '). Сборщик остановлен — нужно заново выполнить setup.bat.' }).catch(() => {});
      await client.disconnect().catch(() => {});
      process.exit(2);
    }
    throw e;
  }
  await client.disconnect().catch(() => {});
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('poller/index.js')) {
  main().catch((e) => { console.error('Ошибка:', (e && e.message) || e); process.exit(1); });
}
