const { randomBytes } = require('node:crypto');
const { load } = require('cheerio');
const { fetchTextDocument, publicTextUrl } = require('./text-source-http');
const { announcement, normalizeUpdateText, read, safeText, say, splitUpdatePrompt } = require('./yemot-tts');

const MAX_ROWS = 1000;
const MAX_CALLS = 100;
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
      const url = publicTextUrl(source.url);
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
    const body = normalizeUpdateText(value('text').slice(0, 4000));
    const date = parseDate(value('date'), source.dateFormat);
    if (!id || id.length > 200 || !/[\p{L}\p{N}]/u.test(body) || !date) continue;
    const existing = byId.get(id);
    if (existing && existing.published >= date.published) continue;
    byId.set(id, { id, body, title: value('title').slice(0, 200),
      author: value('author').slice(0, 200), ...date });
  }
  const direction = source.order === 'oldest' ? 1 : -1;
  return [...byId.values()].sort((a, b) => direction * (a.published - b.published)).slice(0, source.limit);
}

async function readSource(source, fetchDocument) {
  const started = performance.now();
  const accept = source.format === 'json' ? 'application/json' : 'text/html, application/xhtml+xml';
  const elapsed = () => Math.round(performance.now() - started);
  let document;
  try {
    document = await fetchDocument(source.url, accept);
  } catch (error) {
    let failure = 'transport';
    if (error?.name === 'TimeoutError' || ['ABORT_ERR', 'ETIMEDOUT'].includes(error?.code)) failure = 'timeout';
    else if (error?.code === 'SOURCE_DNS') failure = 'dns';
    else if (error?.code === 'SOURCE_HTTP') failure = 'http_status';
    else if (['SOURCE_SIZE', 'ERR_BUFFER_TOO_LARGE'].includes(error?.code)) failure = 'size';
    else if (['SOURCE_ENCODING', 'ERR_ENCODING_INVALID_ENCODED_DATA', 'Z_DATA_ERROR'].includes(error?.code)) failure = 'encoding';
    const httpStatus = failure === 'http_status' && Number.isInteger(error.status) ? error.status : undefined;
    return { diagnostics: { sourceMs: elapsed(), failure, httpStatus } };
  }
  const sourceMs = elapsed();
  try {
    const items = extractUpdates(document, source);
    return { items, diagnostics: { sourceMs, items: items.length } };
  } catch {
    return { diagnostics: { sourceMs, failure: 'invalid_document' } };
  }
}

function sendReply(res, body, outcome, status = 200) {
  Object.assign(res.locals.textIvr, { outcome, command: body.split('=', 1)[0], replyBytes: Buffer.byteLength(body) });
  return res.status(status).send(body);
}

function installTextSources(app, { config, ivrKey, safeEq, parseForm, fetchDocument = fetchTextDocument, classicPlayer }) {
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

  function play(state, res) {
    state.nonce = 'T' + randomBytes(8).toString('hex');
    state.expires = Date.now() + CALL_MS;
    const wait = state.part + 1 < state.parts.length ? 1 : 3;
    state.reply = read(state.parts[state.part], state.nonce, '0123', wait, { confirm: false });
    return respondWithPlayback(state, res);
  }

  function respondWithPlayback(state, res) {
    Object.assign(res.locals.textIvr, { update: state.index + 1, part: state.part + 1, parts: state.parts.length });
    return sendReply(res, state.reply, 'playback');
  }

  function startUpdate(state, prefix = '') {
    state.part = 0;
    state.parts = splitUpdatePrompt(normalizeUpdateText(prefix + announcement(state.items[state.index])));
  }

  app.all('/content/text/:source', (req, res, next) => {
    const id = req.params.source;
    const started = performance.now();
    const entry = { requestId: randomBytes(8).toString('hex'), source: sources.has(id) ? id : 'unknown',
      method: req.method === 'POST' ? 'POST' : 'other' };
    res.locals.textIvr = entry;
    res.type('text/plain').set('Cache-Control', 'no-store');
    console.info('text-ivr request', JSON.stringify(entry));
    res.once('close', () => console.info('text-ivr response', JSON.stringify({
      ...entry, durationMs: Math.round(performance.now() - started), status: res.statusCode, finished: res.writableFinished
    })));
    if (req.method !== 'POST') {
      return sendReply(res.set('Allow', 'POST'), 'noop=method not allowed', 'post_required', 405);
    }
    return next();
  });

  app.post('/content/text/:source', parseForm, async (req, res) => {
    const log = res.locals.textIvr;
    const { TextSourceKey, ...q } = req.body || {};
    if (!ivrKey || typeof TextSourceKey !== 'string' || !safeEq(TextSourceKey, ivrKey)) {
      return sendReply(res, 'noop=unauthorized', ivrKey ? 'unauthorized' : 'missing_key', 403);
    }
    const source = sources.get(req.params.source);
    if (!source) return sendReply(res, say('מקור העדכונים אינו מוגדר'), 'missing_source');
    if (typeof q.ApiCallId !== 'string' || !/^[\w.-]{1,128}$/.test(q.ApiCallId)) {
      return sendReply(res, say('מזהה השיחה חסר'), 'invalid_call_id');
    }
    const phone = typeof q.ApiPhone === 'string' ? q.ApiPhone : '';
    const callKey = JSON.stringify([req.params.source, phone, q.ApiCallId]);
    expireCalls();
    let state = calls.get(callKey);
    if (q.hangup === 'yes') {
      log.playbackId = state?.trace;
      calls.delete(callKey);
      return sendReply(res, 'noop=bye', 'hangup');
    }

    const hasCallback = Object.keys(q).some(name => CALLBACK.test(name));
    log.step = hasCallback ? 'callback' : 'entry';
    if (state?.finished && hasCallback) {
      log.playbackId = state.trace;
      return sendReply(res, state.reply, 'end');
    }
    if (state && !hasCallback && !state.loading) {
      calls.delete(callKey);
      state = undefined;
    }
    if (!state) {
      if (hasCallback) {
        return sendReply(res, say('ההשמעה הופסקה. אפשר להיכנס מחדש לשלוחה'), 'missing_snapshot');
      }
      if (calls.size >= MAX_CALLS) {
        return sendReply(res, say('השלוחה עמוסה כרגע. אפשר לנסות שוב בעוד רגע'), 'busy');
      }
      const wantsClassic = classicPlayer && req.params.source === 'telegram' && q.TextSourcePlayer === 'classic' &&
        typeof q.ApiExtension === 'string' && /^\/?3\/[23]\/?$/.test(q.ApiExtension);
      const loading = readSource(source, fetchDocument).then(async result => {
        if (wantsClassic && result.items?.length) {
          const waitMs = Math.min(2500, 4500 - result.diagnostics.sourceMs);
          try {
            result.classic = await classicPlayer(result.items, waitMs);
          } catch {
            result.classic = { outcome: 'refresh_failed' };
          }
        }
        return result;
      });
      state = { index: 0, expires: Date.now() + CALL_MS, trace: log.requestId, loading };
      calls.set(callKey, state);
    }
    log.playbackId = state.trace;
    if (state.loading) {
      const { items, diagnostics, classic } = await state.loading;
      Object.assign(log, diagnostics);
      if (classic) log.classic = classic.outcome;
      if (calls.get(callKey) !== state) return sendReply(res, 'noop=bye', 'snapshot_closed');
      if (!items?.length) {
        calls.delete(callKey);
        if (!items) return sendReply(res, say('לא ניתן לקרוא עדכונים מהמקור כרגע'), 'source_failed');
        return sendReply(res, say('לא נמצאו עדכונים עם טקסט ותאריך תקינים'), 'empty_source');
      }
      if (state.loading) {
        state.items = items;
        state.loading = null;
        if (classic?.folder) {
          state.reply = 'go_to_folder=' + classic.folder;
          state.finished = true;
          return sendReply(res, state.reply, 'classic_player');
        }
        startUpdate(state, source.label + '. לעדכון הבא הקישו 1. לקודם הקישו 2. להשמעה חוזרת הקישו 3. ליציאה הקישו 0. ');
        return play(state, res);
      }
    }
    if (state.finished) return sendReply(res, state.reply, 'classic_player');
    if (!Object.hasOwn(q, state.nonce)) return respondWithPlayback(state, res);
    function finish(message) {
      const reply = say(message);
      calls.set(callKey, { finished: true, reply, trace: state.trace, expires: Date.now() + 60_000 });
      return sendReply(res, reply, 'end');
    }
    const key = q[state.nonce];
    if (key === '0') return finish('סיום העדכונים');
    if (key === 'None' && state.part + 1 < state.parts.length) {
      state.part++;
      return play(state, res);
    }
    if (key === '1' || key === 'None') {
      if (state.index + 1 >= state.items.length) return finish('הגעתם לסוף העדכונים');
      state.index++;
    } else if (key === '2') {
      state.index = Math.max(0, state.index - 1);
    } else if (key !== '3') {
      return respondWithPlayback(state, res);
    }
    startUpdate(state);
    return play(state, res);
  }, (error, _req, res, _next) => sendReply(res, 'noop=invalid request', 'invalid_form', error.status === 413 ? 413 : 400));
}

module.exports = { installTextSources };
