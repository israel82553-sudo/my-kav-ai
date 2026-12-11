const SPORTS = 'sport5-newsroom';
const STALE_MS = 5 * 60_000;
const CALL_MS = 30 * 60_000;
const time = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const safeText = value => value.replace(/(?<=\d)\.(?=\d)/g, ' נקודה ')
  .replace(/(?<=\d)-(?=\d)/g, '–').replace(/[.\-&|=]/g, ' ').replace(/\s+/g, ' ').trim();
const say = value => 'id_list_message=t-' + safeText(value);
function read(text, name, keys, wait) {
  const parts = [];
  let remaining = safeText(text);
  while (remaining.length > 900) {
    const boundary = remaining.lastIndexOf(' ', 900);
    const end = boundary > 0 ? boundary : 900;
    parts.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  parts.push(remaining);
  return 'read=t-' + parts.join('.t-') + '=' + name + ',no,1,1,' + wait + ',No,no,no,,' + keys + ',1,Ok,None';
}
const ivr = (text, status = 200) => new Response(text, {
  status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
});

function enabled(env) {
  return env.SPORT5_REUSE_AUTHORIZED === 'yes' && Boolean(env.SPORT5_FEED_URL);
}

export function validatePage(page, cursor) {
  if (page?.source !== SPORTS || typeof page.nextCursor !== 'string' || page.nextCursor.length > 500 ||
      !Array.isArray(page.items) || page.items.length > 40 || typeof page.hasMore !== 'boolean' ||
      ((page.items.length || page.hasMore) && (!page.nextCursor || page.nextCursor === cursor))) {
    throw new Error('Invalid newsroom feed page');
  }
  const items = page.items.map(item => {
    const published = Date.parse(item?.publishedAt);
    const deleted = item?.deleted === true;
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(item?.id || '') || typeof item.id !== 'string' ||
        !Number.isSafeInteger(item.version) || item.version < 1 ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(item.publishedAt) ||
        !Number.isFinite(published) ||
        (item.author != null && (typeof item.author !== 'string' || item.author.length > 200)) ||
        (!deleted && (typeof item.text !== 'string' || !safeText(item.text) || item.text.length > 8000))) {
      throw new Error('Invalid newsroom update');
    }
    // The same exact spoken content is one revision, even when its source version advances.
    return { id: item.id, published, version: item.version, author: deleted ? '' : (item.author || '').trim(),
      body: deleted ? '' : item.text.trim(), deleted: Number(deleted) };
  });
  return { items, nextCursor: page.nextCursor, hasMore: page.hasMore };
}

async function fetchPage(env, cursor, request) {
  const url = new URL(env.SPORT5_FEED_URL);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid newsroom feed URL');
  if (cursor) url.searchParams.set('cursor', cursor);
  const headers = { accept: 'application/json' };
  if (env.SPORT5_FEED_TOKEN) headers.authorization = 'Bearer ' + env.SPORT5_FEED_TOKEN;
  const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!response.ok || !response.body) throw new Error('Newsroom feed HTTP ' + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.byteLength;
    if (bytes > 1_000_000) {
      await reader.cancel();
      throw new Error('Newsroom feed response too large');
    }
    body += decoder.decode(part.value, { stream: true });
  }
  return validatePage(JSON.parse(body + decoder.decode()), cursor);
}

const APPLY_PAGE = `
  INSERT INTO updates (source, id, published, version, revision, author, body, deleted)
  SELECT ?1, entry->>'id', entry->>'published', entry->>'version', entry->>'version',
    entry->>'author', entry->>'body', entry->>'deleted'
  FROM (SELECT value AS entry FROM json_each(?2))
  WHERE EXISTS (SELECT 1 FROM feed_state WHERE source = ?1 AND cursor = ?3)
  ON CONFLICT (source, id) DO UPDATE SET
    revision = CASE WHEN updates.body <> excluded.body OR updates.author <> excluded.author
      OR updates.published <> excluded.published OR updates.deleted <> excluded.deleted
      THEN excluded.version ELSE updates.revision END,
    published = excluded.published, version = excluded.version,
    author = excluded.author, body = excluded.body, deleted = excluded.deleted
  WHERE excluded.version > updates.version`;

export async function syncSports(env, request = fetch, now = Date.now()) {
  if (!enabled(env)) return;
  const db = env.CONTENT_DB;
  await db.prepare('INSERT OR IGNORE INTO feed_state (source) VALUES (?)').bind(SPORTS).run();
  await db.prepare('DELETE FROM playback WHERE expires <= ?').bind(now).run();
  let { cursor } = await db.prepare('SELECT cursor FROM feed_state WHERE source = ?').bind(SPORTS).first();
  // Drain backlogs in bounded batches and save the cursor atomically with each page.
  for (let page = 0; page < 4; page++) {
    const next = await fetchPage(env, cursor, request);
    const result = await db.batch([
      db.prepare(APPLY_PAGE).bind(SPORTS, JSON.stringify(next.items), cursor),
      db.prepare(`UPDATE feed_state SET cursor = ?, checked_at = CASE WHEN ? THEN checked_at ELSE MAX(checked_at, ?) END
        WHERE source = ? AND cursor = ?`).bind(next.nextCursor, Number(next.hasMore), now, SPORTS, cursor)
    ]);
    if (!result[1].meta.changes || !next.hasMore) return;
    cursor = next.nextCursor;
  }
}

async function identity(env, phone, callId) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.SPORT5_CALLER_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hash = async value => hex(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
  return Promise.all([phone ? hash('phone:' + phone) : '', hash('call:' + callId + ':' + phone)]);
}

function timeLabel(published) {
  const parts = Object.fromEntries(time.formatToParts(published).map(part => [part.type, part.value]));
  return parts.day + ' ' + parts.month + ' ' + parts.year + ' בשעה ' + parts.hour + ':' + parts.minute;
}

async function phoneFlow(env, params, now) {
  if (!enabled(env)) return say('צ׳אט הכתבים עדיין אינו זמין בקו');
  const rawPhone = params.get('ApiPhone') || '';
  const phone = /^\+?[0-9]{7,15}$/.test(rawPhone) ? rawPhone.replace(/^\+/, '') : '';
  const callId = params.get('ApiCallId') || '';
  if (!/^[\w.-]{1,128}$/.test(callId)) return say('מזהה השיחה חסר');
  const [caller, call] = await identity(env, phone, callId);
  const db = env.CONTENT_DB;
  if (params.get('hangup') === 'yes') {
    await db.prepare('DELETE FROM playback WHERE call = ?').bind(call).run();
    return 'noop=bye';
  }
  const active = await db.prepare('SELECT * FROM playback WHERE call = ? AND expires > ?').bind(call, now).first();
  const action = active && params.get(active.nonce);
  if ([...params.keys()].some(key => /^S[0-9a-f]{16}$/.test(key)) && !action) {
    return say('ההשמעה הופסקה. אפשר להיכנס מחדש לשלוחה');
  }
  const selection = params.get('SportMode');
  if (!action && !selection) {
    if (active) await db.prepare('DELETE FROM playback WHERE call = ? AND nonce = ?').bind(call, active.nonce).run();
    const state = await db.prepare('SELECT checked_at FROM feed_state WHERE source = ?').bind(SPORTS).first();
    const stale = now - (state?.checked_at || 0) > STALE_MS;
    return read((stale ? 'ייתכן שהמידע הזמין אינו עדכני. ' : '') +
      'לכל העדכונים לפי סדר הפרסום הקישו 1. לעדכונים שטרם שמעתם הקישו 2. בזמן ההקראה מקש 2 מדלג ומקש 0 מסיים', 'SportMode', '12', 8);
  }
  if (!action && !['1', '2'].includes(selection)) return say('לא התקבלה בחירה');
  if (!action && selection === '2' && !caller) return say('נדרש מספר מזוהה לשמיעת עדכונים שטרם שמעתם');
  if (action && !['0', '2', 'None'].includes(action)) return say('לא התקבלה בחירה');
  if (action === '0') {
    await db.prepare('DELETE FROM playback WHERE call = ? AND nonce = ?').bind(call, active.nonce).run();
    return say('סיום השמעת העדכונים');
  }

  const mode = action ? active.mode : selection;
  const next = await db.prepare(`
    SELECT u.id, u.published, u.revision, u.author, u.body
    FROM updates u
    WHERE u.source = ?1 AND u.deleted = 0 AND (u.published, u.id) > (?2, ?3)
      AND (?4 = '1' OR NOT EXISTS (
        SELECT 1 FROM heard h WHERE h.caller = ?5 AND h.source = u.source AND h.id = u.id AND h.revision >= u.revision
      ))
    ORDER BY u.published, u.id LIMIT 1`).bind(SPORTS, action ? active.published : -1, action ? active.id : '', mode, caller).first();

  const nonce = 'S' + hex(crypto.getRandomValues(new Uint8Array(8)));
  const writes = [];
  if (action === 'None' && caller) {
    writes.push(db.prepare(`INSERT INTO heard (caller, source, id, revision)
      SELECT ?, ?, id, revision FROM playback WHERE call = ? AND nonce = ?
      ON CONFLICT (caller, source, id) DO UPDATE SET revision = excluded.revision
      WHERE excluded.revision > heard.revision`).bind(caller, SPORTS, call, active.nonce));
  }
  if (next && action) {
    writes.push(db.prepare(`UPDATE playback SET nonce = ?, id = ?, published = ?, revision = ?, expires = ?
      WHERE call = ? AND nonce = ?`).bind(nonce, next.id, next.published, next.revision, now + CALL_MS, call, active.nonce));
  } else if (next) {
    writes.push(db.prepare(`INSERT INTO playback (call, nonce, mode, id, published, revision, expires) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (call) DO UPDATE SET nonce = excluded.nonce, mode = excluded.mode, id = excluded.id,
        published = excluded.published, revision = excluded.revision, expires = excluded.expires
      WHERE playback.expires <= ?`).bind(call, nonce, mode, next.id, next.published, next.revision, now + CALL_MS, now));
  } else if (action) {
    writes.push(db.prepare('DELETE FROM playback WHERE call = ? AND nonce = ?').bind(call, active.nonce));
  }
  if (writes.length) {
    const result = await db.batch(writes);
    if (!result.at(-1).meta.changes) return say('ההשמעה הופסקה. אפשר להיכנס מחדש לשלוחה');
  }
  if (!next) return say(mode === '2' ? 'אין עוד עדכונים שטרם שמעתם' : 'אין עוד עדכונים זמינים');
  return read('פורסם ב ' + timeLabel(next.published) + (next.author ? ' מאת ' + next.author : '') +
    '. ' + next.body, nonce, '02', 1);
}

export default {
  async scheduled(_event, env) {
    await syncSports(env);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/content/sport5') return ivr('Not found', 404);
    if (!['GET', 'POST'].includes(request.method)) return ivr('Method not allowed', 405);
    if (!env.SPORT5_IVR_KEY || !env.SPORT5_CALLER_KEY || url.searchParams.get('k') !== env.SPORT5_IVR_KEY) return ivr('noop=unauthorized', 403);
    const params = new URLSearchParams(url.searchParams);
    try {
      if (request.method === 'POST') {
        for (const [key, value] of new URLSearchParams(await request.text())) params.set(key, value);
      }
      return ivr(await phoneFlow(env, params, Date.now()));
    } catch {
      return ivr(say('העדכונים אינם זמינים כרגע'));
    }
  }
};
