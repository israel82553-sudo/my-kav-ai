const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const NEWSROOM = 'https://www.sport5.co.il/NewsRoom';
const TELEGRAM_CHANNEL = 'israelifootballupdates45';
const REFRESH_MS = 60_000;
const STALE_MS = 5 * REFRESH_MS;
const CALL_MS = 30 * 60_000;
const MAX_ITEMS = 250;
const MAX_FEED_BYTES = 384 * 1024;
const time = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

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

function newsroomUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === new URL(NEWSROOM).origin && !url.username && !url.password) return url;
  } catch {}
  return null;
}

function newsroomPage(page, cursor) {
  if (page?.source !== NEWSROOM || typeof page.nextCursor !== 'string' || page.nextCursor.length > 500 ||
      !Array.isArray(page.items) || page.items.length > 40 || typeof page.hasMore !== 'boolean' ||
      (!page.nextCursor && Boolean(cursor)) ||
      ((page.items.length || page.hasMore) && (!page.nextCursor || page.nextCursor === cursor))) {
    throw new Error('Invalid newsroom page');
  }
  const items = page.items.map(item => {
    const published = Date.parse(item?.publishedAt);
    const deleted = item?.deleted === true;
    if (typeof item?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(item.id) ||
        !Number.isSafeInteger(item.version) || item.version < 1 ||
        !/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(item.publishedAt) ||
        !Number.isFinite(published) || (item.deleted !== undefined && typeof item.deleted !== 'boolean') ||
        (item.author != null && (typeof item.author !== 'string' || item.author.length > 200)) ||
        (!deleted && (typeof item.text !== 'string' || !safeText(item.text) || item.text.length > 8000))) {
      throw new Error('Invalid newsroom update');
    }
    return { id: item.id, published, version: item.version, seq: 0, author: deleted ? '' : (item.author || '').trim(),
      body: deleted ? '' : item.text.trim(), deleted };
  });
  return { ...page, items };
}

function telegramPost(update, channelId) {
  const post = update?.edited_channel_post || update?.channel_post;
  if (post?.chat?.type !== 'channel' || String(post.chat.id) !== channelId ||
      post.chat.username?.toLowerCase() !== TELEGRAM_CHANNEL || !Number.isSafeInteger(post.message_id) || post.message_id <= 0 ||
      !Number.isSafeInteger(update.update_id) || !Number.isSafeInteger(post.date)) return null;
  const version = post.edit_date || post.date;
  if (!Number.isSafeInteger(version) || version < post.date) return null;
  const body = (post.text || post.caption || '').trim();
  // Remove a previous text revision from playback if an edit removes its text.
  const deleted = Boolean(post.has_protected_content || !safeText(body));
  if (deleted && !update.edited_channel_post) return null;
  return { id: String(post.message_id), published: post.date * 1000, version, seq: update.update_id,
    author: deleted ? '' : (post.author_signature || '').trim(), body: deleted ? '' : body, deleted };
}

function compare(a, b) {
  const difference = a.published - b.published;
  if (difference) return difference;
  if (/^\d{1,15}$/.test(a.id) && /^\d{1,15}$/.test(b.id)) {
    const sequence = Number(a.id) - Number(b.id);
    if (sequence) return sequence;
  }
  return a.id < b.id ? -1 : Number(a.id > b.id);
}
const compareVersion = (a, b) => a.version - b.version || a.seq - b.seq;
const revisionOf = item => ({ version: item.version, seq: item.seq });
const emptyFeed = () => ({ cursor: '', checkedAt: 0, items: [] });

function mergeFeed(feed, updates) {
  const byId = new Map(feed.items.map(item => [item.id, item]));
  for (const next of updates) {
    const current = byId.get(next.id);
    if (current && compareVersion(next, current) <= 0) continue;
    const unchanged = current && ['published', 'author', 'body', 'deleted'].every(field => current[field] === next[field]);
    byId.set(next.id, { ...next, revision: unchanged ? current.revision : revisionOf(next) });
  }
  const newest = [...byId.values()].sort(compare).slice(-MAX_ITEMS).reverse();
  let bytes = 0;
  const retained = [];
  for (const item of newest) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > MAX_FEED_BYTES) break;
    retained.push(item);
  }
  return retained.reverse();
}

function matchedSecret(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false;
  const input = Buffer.from(actual), secret = Buffer.from(expected);
  return input.length === secret.length && timingSafeEqual(input, secret);
}

function announcement(item) {
  const parts = Object.fromEntries(time.formatToParts(item.published).map(part => [part.type, part.value]));
  return 'פורסם ב ' + parts.day + ' ' + parts.month + ' ' + parts.year + ' בשעה ' + parts.hour + ':' + parts.minute +
    (item.author ? ' מאת ' + item.author : '') + '. ' + item.body;
}

function installSportsRoutes(app, { env, storage, jsonBody, request = fetch, readBody, now = Date.now }) {
  const feedUrl = newsroomUrl(env.SPORT5_FEED_URL);
  const enabled = {
    sport5: env.SPORT5_REUSE_AUTHORIZED === 'yes' && Boolean(feedUrl),
    telegram: env.TELEGRAM_REUSE_AUTHORIZED === 'yes' && /^-100\d+$/.test(env.TELEGRAM_CHANNEL_ID || '') &&
      Boolean(env.TELEGRAM_WEBHOOK_SECRET)
  };
  const configured = Boolean(env.SPORTS_IVR_KEY && env.SPORTS_CALLER_KEY && storage);
  const labels = { sport5: 'צ׳אט הכתבים של ערוץ הספורט', telegram: 'עדכוני כדורגל ישראלי' };
  const active = new Map();
  const pending = new Map();
  const cachedFeeds = new Map();
  const freshAt = new Map();
  let lastAttempt = -Infinity;
  let refresh;

  // Only one free Render instance writes; serialize each feed, caller file and phone callback within it.
  function serial(key, work) {
    const before = pending.get(key) || Promise.resolve();
    const next = before.catch(() => {}).then(work);
    pending.set(key, next);
    return next.finally(() => { if (pending.get(key) === next) pending.delete(key); });
  }
  const fileFor = source => 'sports-' + source + '-feed';
  async function loadFeed(source) {
    const key = fileFor(source);
    const cached = cachedFeeds.get(source);
    if (cached) return cached;
    const value = (await storage.get(key)) ?? emptyFeed();
    if (!Array.isArray(value.items) || typeof value.cursor !== 'string' || !Number.isFinite(value.checkedAt)) {
      throw new Error('Invalid sports storage');
    }
    // A concurrent write can have finished while the remote read was in progress.
    if (cachedFeeds.has(source)) return cachedFeeds.get(source);
    cachedFeeds.set(source, value);
    return value;
  }
  async function saveFeed(source, value) {
    await storage.put(fileFor(source), value);
    cachedFeeds.set(source, value);
  }

  async function pullNewsroom() {
    let feed = await loadFeed('sport5');
    for (let index = 0; index < 4; index++) {
      const url = new URL(feedUrl);
      if (feed.cursor) url.searchParams.set('cursor', feed.cursor);
      const headers = { accept: 'application/json' };
      if (env.SPORT5_FEED_TOKEN) headers.authorization = 'Bearer ' + env.SPORT5_FEED_TOKEN;
      const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(6000) });
      if (!response.ok) throw new Error('Newsroom feed unavailable');
      const next = newsroomPage(JSON.parse(await readBody(response, 800 * 1024)), feed.cursor);
      const checkedAt = next.hasMore ? feed.checkedAt : now();
      if (next.nextCursor !== feed.cursor || next.items.length || checkedAt - feed.checkedAt >= STALE_MS) {
        feed = { cursor: next.nextCursor, checkedAt, items: mergeFeed(feed, next.items) };
        await saveFeed('sport5', feed);
      }
      if (!next.hasMore) {
        freshAt.set('sport5', checkedAt);
        return;
      }
    }
  }

  function syncNewsroom() {
    if (refresh) return refresh;
    if (!configured || !enabled.sport5 || now() - lastAttempt < REFRESH_MS) return Promise.resolve();
    lastAttempt = now();
    refresh = serial(fileFor('sport5'), pullNewsroom)
      .catch(() => console.warn('Sports newsroom update unavailable'))
      .finally(() => { refresh = null; });
    return refresh;
  }
  function start() {
    if (!configured || !enabled.sport5) return;
    void syncNewsroom();
    setInterval(syncNewsroom, REFRESH_MS).unref();
  }

  app.post('/content/telegram/webhook', (req, res, next) => {
    if (!configured || !enabled.telegram) return res.sendStatus(503);
    if (!matchedSecret(req.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) return res.sendStatus(403);
    if (!req.is('application/json')) return res.sendStatus(415);
    return next();
  }, jsonBody, async (req, res) => {
    try {
      const item = telegramPost(req.body, env.TELEGRAM_CHANNEL_ID);
      if (!item) return res.sendStatus(204);
      await serial(fileFor('telegram'), async () => {
        const feed = await loadFeed('telegram');
        const previous = feed.items.find(post => post.id === item.id);
        if (previous && compareVersion(item, previous) <= 0) return;
        await saveFeed('telegram', { ...feed, checkedAt: now(), items: mergeFeed(feed, [item]) });
      });
      return res.sendStatus(204);
    } catch {
      // Telegram retries delivery when persistence fails or the server is waking.
      return res.sendStatus(503);
    }
  }, (error, _req, res, _next) => res.sendStatus(error.status === 413 ? 413 : 400));

  async function phoneFlow(source, q) {
    const phone = /^\+?\d{7,15}$/.test(q.ApiPhone || '') ? String(q.ApiPhone).replace(/^\+/, '') : '';
    if (!/^[\w.-]{1,128}$/.test(q.ApiCallId || '')) return say('מזהה השיחה חסר');
    const caller = phone ? createHmac('sha256', env.SPORTS_CALLER_KEY).update(source + '/' + phone).digest('hex') : '';
    const key = source + '/' + q.ApiCallId + '/' + caller;
    const historyFile = 'sports-' + source + '-heard-' + caller;
    return serial('call:' + key, async () => {
      const at = now();
      for (const [key, session] of active) if (session.expires <= at) active.delete(key);
      if (q.hangup === 'yes') {
        active.delete(key);
        return 'noop=bye';
      }
      const session = active.get(key);
      const action = session && q[session.nonce];
      if (!action && Object.keys(q).some(name => /^S[0-9a-f]{16}$/.test(name))) {
        return say('ההשמעה הופסקה. אפשר להיכנס מחדש לשלוחה');
      }
      if (!action && !q.SportMode) {
        active.delete(key);
        const feed = await loadFeed(source);
        const stale = source === 'sport5' && at - (freshAt.get(source) || feed.checkedAt) > STALE_MS;
        return read(labels[source] + '. ' + (stale ? 'ייתכן שהמידע הזמין אינו עדכני. ' : '') +
          'לכל העדכונים לפי סדר הפרסום הקישו 1. לעדכונים שטרם שמעתם הקישו 2. בזמן ההקראה מקש 2 מדלג ומקש 0 מסיים',
        'SportMode', '12', 8);
      }
      if (action === '0') {
        active.delete(key);
        return say('סיום השמעת העדכונים');
      }
      if (action && !['2', 'None'].includes(action)) return say('לא התקבלה בחירה');
      if (!action && !['1', '2'].includes(q.SportMode)) return say('לא התקבלה בחירה');
      if (!action && q.SportMode === '2' && !caller) return say('נדרש מספר מזוהה לשמיעת עדכונים שטרם שמעתם');
      if (!action && session) return say('ההשמעה כבר החלה');
      const mode = action ? session.mode : q.SportMode;
      const feed = await loadFeed(source);
      const previous = session?.item;
      const needsHistory = caller && (mode === '2' || action === 'None');
      const heard = needsHistory ? await serial(historyFile, async () => {
        const marks = new Map((await storage.get(historyFile)) ?? []);
        if (action === 'None' && (!marks.has(previous.id) || compareVersion(previous.revision, marks.get(previous.id)) > 0)) {
          marks.set(previous.id, previous.revision);
          const retained = feed.items.filter(item => marks.has(item.id)).map(item => [item.id, marks.get(item.id)]);
          await storage.put(historyFile, retained);
        }
        return marks;
      }) : new Map();
      const item = feed.items.find(item => !item.deleted && (!previous || compare(item, previous) > 0) &&
        (mode === '1' || !heard.has(item.id) || compareVersion(item.revision, heard.get(item.id)) > 0));
      if (!item) {
        active.delete(key);
        return say(mode === '2' ? 'אין עוד עדכונים שטרם שמעתם' : 'אין עוד עדכונים זמינים');
      }
      const nonce = 'S' + randomBytes(8).toString('hex');
      active.set(key, { item, mode, nonce, expires: at + CALL_MS });
      return read(announcement(item), nonce, '02', 1);
    });
  }

  for (const source of Object.keys(labels)) {
    app.all('/content/' + source, async (req, res) => {
      res.type('text/plain').set('Cache-Control', 'no-store');
      if (!matchedSecret(req.query.k, env.SPORTS_IVR_KEY)) return res.status(403).send('noop=unauthorized');
      if (!configured || !enabled[source]) return res.send(say(labels[source] + ' עדיין אינם זמינים בקו'));
      const q = { ...req.query, ...req.body };
      try {
        if (source === 'sport5' && !q.hangup && !Object.keys(q).some(name => /^S[0-9a-f]{16}$/.test(name))) {
          const refresh = syncNewsroom();
          let timer;
          try {
            await Promise.race([refresh, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
          } finally {
            clearTimeout(timer);
          }
        }
        return res.send(await phoneFlow(source, q));
      } catch {
        return res.send(say('העדכונים אינם זמינים כרגע'));
      }
    });
  }
  return { start };
}

module.exports = { installSportsRoutes };
