const { randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const { load } = require('cheerio');
const { announcement, read, safeText, say } = require('./yemot-tts');

const MAX_BYTES = 512 * 1024;
const MAX_ROWS = 1000;
const MAX_CALLS = 100;
const FETCH_MS = 7000;
const CALL_MS = 15 * 60_000;
const CALLBACK = /^T[0-9a-f]{16}$/;
const FIELDS = ['id', 'text', 'date', 'title', 'author'];
const clean = value => typeof value === 'string' || Number.isSafeInteger(value)
  ? String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';

function normalizeField(rule, format) {
  if (format === 'json') {
    if (typeof rule !== 'string' || rule.length > 200 || !/^(?:\$\.)?[^.\s]+(?:\.[^.\s]+)*$/.test(rule)) {
      throw new Error('Expected a JSON field path');
    }
    return rule.replace(/^\$\./, '').split('.');
  }
  const spec = typeof rule === 'string' ? { selector: rule } : rule;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) ||
      (spec.selector !== undefined && (typeof spec.selector !== 'string' || spec.selector.length > 200)) ||
      (spec.attribute !== undefined && (typeof spec.attribute !== 'string' || !/^[a-zA-Z_][\w:.-]{0,63}$/.test(spec.attribute))) ||
      (!spec.selector?.trim() && !spec.attribute)) {
    throw new Error('Expected an HTML selector or attribute');
  }
  const selector = spec.selector?.trim();
  return { selector: selector === '$' ? '' : (selector || ''), attribute: spec.attribute };
}

function parseSources(raw) {
  if (!raw) return new Map();
  const configs = JSON.parse(raw);
  if (!Array.isArray(configs)) throw new Error('Expected an array of text sources');
  const sources = new Map();
  for (const [index, source] of configs.entries()) {
    try {
      if (typeof source?.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(source.id) || sources.has(source.id)) {
        throw new Error('Expected a unique source ID');
      }
      if (!['html', 'json'].includes(source.format) || typeof source.url !== 'string' ||
          typeof source.items !== 'string' || !source.items.trim() || source.items.length > 200) {
        throw new Error('Expected format, URL and item selector');
      }
      const url = new URL(source.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !url.hostname.includes('.') || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
        throw new Error('Expected an HTTPS hostname without credentials or a custom port');
      }
      const fields = {};
      for (const name of FIELDS) {
        const rule = source.fields?.[name];
        if (rule === undefined && ['title', 'author'].includes(name)) continue;
        fields[name] = normalizeField(rule, source.format);
      }
      const dateFormat = source.dateFormat ?? 'iso';
      const order = source.order ?? 'newest';
      const limit = source.limit ?? 20;
      if (!['iso', 'unix-seconds', 'unix-milliseconds'].includes(dateFormat) ||
          !['newest', 'oldest'].includes(order) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new Error('Invalid date format, playback order or item limit');
      }
      const items = source.format === 'json'
        ? (source.items === '$' ? [] : normalizeField(source.items, 'json')) : source.items.trim();
      const label = clean(source.label).slice(0, 100);
      sources.set(source.id, { url: url.href, format: source.format, items, fields, dateFormat, order,
        limit, label: safeText(label) ? label : 'עדכוני טקסט' });
    } catch {
      throw new Error('Invalid text source at index ' + index);
    }
  }
  return sources;
}

function jsonAt(row, path) {
  for (const key of path) {
    if (!row || typeof row !== 'object' || !Object.hasOwn(row, key)) return undefined;
    row = row[key];
  }
  return row;
}

function parseDate(raw, format) {
  const value = clean(raw);
  const dateOnly = format === 'iso' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  let published;
  if (format === 'iso') {
    if (!dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
    published = Date.parse(value);
    const calendar = value.slice(0, 10);
    const atMidnight = Date.parse(calendar);
    if (!Number.isFinite(atMidnight) || new Date(atMidnight).toISOString().slice(0, 10) !== calendar) return null;
  } else {
    if (!/^-?\d{1,15}$/.test(value)) return null;
    published = Number(value) * (format === 'unix-seconds' ? 1000 : 1);
  }
  return Number.isFinite(new Date(published).getTime()) ? { published, dateOnly } : null;
}

function extractUpdates(document, source) {
  let rows, fieldValue;
  if (source.format === 'json') {
    rows = jsonAt(JSON.parse(document), source.items);
    if (!Array.isArray(rows)) throw new Error('Configured JSON path is not an array');
    fieldValue = jsonAt;
  } else {
    const $ = load(document);
    $('script, style, template, noscript, [hidden], [aria-hidden="true"]').remove();
    $('br').replaceWith(' ');
    $('p, div, li, section, blockquote, h1, h2, h3, h4, h5, h6').append(' ');
    rows = $(source.items).toArray();
    fieldValue = (row, rule) => {
      const item = $(row);
      const match = rule.selector ? item.find(rule.selector).first() : item;
      return rule.attribute ? match.attr(rule.attribute) : match.text();
    };
  }
  if (rows.length > MAX_ROWS) throw new Error('Too many matching text items');
  const byId = new Map();
  for (const row of rows) {
    const value = name => source.fields[name] === undefined ? '' : clean(fieldValue(row, source.fields[name]));
    const id = value('id');
    const body = value('text');
    const date = parseDate(value('date'), source.dateFormat);
    if (!id || id.length > 200 || !safeText(body) || !date) continue;
    const existing = byId.get(id);
    if (existing && existing.published >= date.published) continue;
    byId.set(id, { id, body: body.slice(0, 4000), title: value('title').slice(0, 200),
      author: value('author').slice(0, 200), ...date });
  }
  const direction = source.order === 'oldest' ? 1 : -1;
  return [...byId.values()].sort((a, b) => direction * (a.published - b.published)).slice(0, source.limit);
}

async function readSource(source, fetchSource) {
  const accept = source.format === 'json' ? 'application/json' : 'text/html, application/xhtml+xml';
  const response = await fetchSource(source.url, { headers: { accept } }, FETCH_MS, Date.now() + FETCH_MS, 0);
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Text source unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let document = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('Text source response too large');
      document += decoder.decode(value, { stream: true });
    }
    return extractUpdates(document + decoder.decode(), source);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function installTextSources(app, { config, ivrKey, safeEq, fetchSource }) {
  const calls = new Map();
  let sources;
  try {
    sources = parseSources(config);
  } catch (error) {
    console.warn('TEXT_SOURCES_CONFIG rejected:', error instanceof SyntaxError ? 'invalid JSON' : error.message);
    sources = new Map();
  }

  function expireCalls() {
    const now = Date.now();
    for (const [key, state] of calls) if (state.expires <= now) calls.delete(key);
  }
  if (ivrKey && sources.size) setInterval(expireCalls, 60_000).unref();

  function play(state, prefix = '') {
    state.nonce = 'T' + randomBytes(8).toString('hex');
    state.expires = Date.now() + CALL_MS;
    const item = state.items[state.index];
    state.reply = read(prefix + announcement(item), state.nonce, '0123', 3);
    return state.reply;
  }

  app.all('/content/text/:source', async (req, res) => {
    res.type('text/plain').set('Cache-Control', 'no-store');
    if (!ivrKey || typeof req.query.k !== 'string' || !safeEq(req.query.k, ivrKey)) {
      return res.status(403).send('noop=unauthorized');
    }
    const source = sources.get(req.params.source);
    if (!source) return res.send(say('מקור העדכונים אינו מוגדר'));
    const q = { ...req.query, ...req.body };
    if (typeof q.ApiCallId !== 'string' || !/^[\w.-]{1,128}$/.test(q.ApiCallId)) {
      return res.send(say('מזהה השיחה חסר'));
    }
    const callKey = req.params.source + '/' + q.ApiCallId;
    expireCalls();
    if (q.hangup === 'yes') {
      calls.delete(callKey);
      return res.send('noop=bye');
    }

    let state = calls.get(callKey);
    if (!state) {
      if (Object.keys(q).some(name => CALLBACK.test(name))) {
        return res.send(say('ההשמעה הופסקה. אפשר להיכנס מחדש לשלוחה'));
      }
      if (calls.size >= MAX_CALLS) return res.send(say('השלוחה עמוסה כרגע. אפשר לנסות שוב בעוד רגע'));
      state = { index: 0, expires: Date.now() + CALL_MS, loading: readSource(source, fetchSource) };
      calls.set(callKey, state);
    }
    if (state.loading) {
      try {
        state.items = await state.loading;
      } catch {
        if (calls.get(callKey) === state) calls.delete(callKey);
        return res.send(say('לא ניתן לקרוא עדכונים מהמקור כרגע'));
      }
      if (calls.get(callKey) !== state) return res.send('noop=bye');
      state.loading = null;
      if (!state.items.length) {
        calls.delete(callKey);
        return res.send(say('לא נמצאו עדכונים עם טקסט ותאריך תקינים'));
      }
      if (!state.reply) state.reply = play(state, source.label +
        '. לעדכון הבא הקישו 1. לקודם הקישו 2. להשמעה חוזרת הקישו 3. ליציאה הקישו 0. ');
    }
    if (!Object.hasOwn(q, state.nonce)) return res.send(state.reply);
    const key = q[state.nonce];
    if (key === '0') {
      calls.delete(callKey);
      return res.send(say('סיום העדכונים'));
    }
    if (key === '1' || key === 'None') {
      if (state.index + 1 >= state.items.length) {
        calls.delete(callKey);
        return res.send(say('הגעתם לסוף העדכונים'));
      }
      state.index++;
    } else if (key === '2') {
      state.index = Math.max(0, state.index - 1);
    } else if (key !== '3') {
      return res.send(state.reply);
    }
    return res.send(play(state));
  });
}

module.exports = { installTextSources };
