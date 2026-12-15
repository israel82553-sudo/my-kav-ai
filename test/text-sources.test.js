const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { installTextSources } = require('../text-sources');

const html = fs.readFileSync(path.join(__dirname, 'fixtures/text-updates.html'), 'utf8');
const json = fs.readFileSync(path.join(__dirname, 'fixtures/text-updates.json'), 'utf8');
const configs = [
  {
    id: 'html', format: 'html', url: 'https://updates.example/updates.html', label: 'עדכונים לשכונה',
    items: 'article.update', fields: {
      id: { attribute: 'data-id' }, text: '.body',
      date: { selector: 'time', attribute: 'datetime' }, title: 'h2', author: '.writer'
    }
  },
  {
    id: 'json', format: 'json', url: 'https://updates.example/updates.json', order: 'oldest',
    items: '$.feed.updates', fields: { id: 'id', text: 'content.text', date: 'publishedAt' }
  }
];
const nonce = answer => /=(T[0-9a-f]{16}),/.exec(answer)[1];

async function createLine(t, options = {}) {
  const fetches = [];
  const app = express();
  installTextSources(app, {
    config: options.rawConfig ?? JSON.stringify(options.configs || configs), ivrKey: 'fixture-secret', safeEq: (a, b) => a === b,
    parseForm: express.urlencoded({ extended: false, limit: '16kb' }),
    fetchDocument: async (url, accept) => {
      fetches.push({ url, accept });
      return accept === 'application/json' ? json : html;
    },
    ...options.transport
  });
  const server = require('node:http').createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    fetches,
    async call(source, fields = {}, { secret = 'fixture-secret', id = 'sample-call', phone = '0501234567', query = '' } = {}) {
      const base = 'http://127.0.0.1:' + server.address().port + '/content/text/';
      const response = await fetch(base + source + query, {
        method: 'POST', body: new URLSearchParams({ TextSourceKey: secret, ApiCallId: id, ApiPhone: phone, ...fields })
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, type: response.headers.get('content-type'),
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes };
    }
  };
}

test('HTML rules extract text and metadata, and IVR keys navigate a snapshot without re-fetching', async t => {
  const line = await createLine(t);
  assert.equal((await line.call('html', {}, { secret: 'bad' })).status, 403);
  assert.equal((await line.call('html', {}, { secret: '', query: '?k=fixture-secret&TextSourceKey=fixture-secret' })).status, 403);
  assert.match((await line.call('unknown')).text, /אינו מוגדר/);
  assert.equal(line.fetches.length, 0);
  const first = (await line.call('html', { url: 'https://request.example/override' })).text;
  assert.match(first, /,no,1,1,1,No,no,no,,0123,1,Ok,None,,no$/);
  assert.match(first, /בשעה 09 ו 35 מאת מערכת הדוגמה עדכון לשכונה/);
  assert.match(first, /1 נקודה 5 קילומטר נקודת המפגש ליד הספרייה/);
  assert.doesNotMatch(first, /hidden|ללא מזהה/);
  assert.deepEqual(line.fetches.map(fetch => fetch.url), ['https://updates.example/updates.html']);
  const continuation = (await line.call('html', { [nonce(first)]: 'None' })).text;
  assert.match(continuation, /^read=t-הגן=/);
  const second = (await line.call('html', { [nonce(continuation)]: '1' })).text;
  assert.match(second, /פורסם ב 9 בדצמבר 2026 הספרייה נפתחה/);
  assert.doesNotMatch(second, /בשעה/);
  const back = (await line.call('html', { [nonce(first)]: '1', [nonce(second)]: '2' })).text;
  assert.match(back, /עדכון לשכונה/);
  assert.equal((await line.call('html', { [nonce(second)]: '2' })).text, back);
  const replay = (await line.call('html', { [nonce(back)]: '3' })).text;
  assert.match(replay, /עדכון לשכונה/);
  const stop = { [nonce(replay)]: '0' };
  const stopped = (await line.call('html', stop)).text;
  assert.match(stopped, /^id_list_message=t-סיום העדכונים$/);
  assert.equal((await line.call('html', stop)).text, stopped);
  assert.equal(line.fetches.length, 1);
  assert.match((await line.call('html')).text, /עדכון לשכונה/);
  assert.equal(line.fetches.length, 2);
});

test('Telegram opt-in refreshes before each native handoff and falls back to fresh API playback', async t => {
  const itemsSeen = [];
  const line = await createLine(t, {
    configs: [{ ...configs[0], id: 'telegram' }, configs[1]],
    transport: { classicPlayer: async items => {
      itemsSeen.push(items);
      if (itemsSeen.length === 1) return { folder: '/3/3/2', outcome: 'published' };
      return { outcome: 'refresh_in_progress' };
    } }
  });
  const optIn = { TextSourcePlayer: 'classic', ApiExtension: '/3/2' };
  assert.equal((await line.call('telegram', optIn, { secret: 'wrong' })).status, 403);
  assert.match((await line.call('telegram', { ...optIn, ApiExtension: '/1' })).text, /^read=/);
  assert.match((await line.call('telegram', { ApiExtension: '/3/2' })).text, /^read=/);
  assert.equal(itemsSeen.length, 0);
  assert.equal((await line.call('telegram', optIn)).text, 'go_to_folder=/3/3/2');
  const fallback = (await line.call('telegram', optIn)).text;
  assert.match(fallback, /^read=/);
  assert.match((await line.call('telegram', { ...optIn, [nonce(fallback)]: '1' })).text, /^read=/);
  assert.equal(line.fetches.length, 4);
  assert.equal(itemsSeen.length, 2);
});

test('JSON rules support nested fields, reject malformed records and deduplicate by ID', async t => {
  const line = await createLine(t);
  const first = (await line.call('json')).text;
  assert.match(first, /גרסה עדכנית/);
  assert.doesNotMatch(first, /גרסה ישנה|ללא אזור זמן|פברואר/);
  const advance = { [nonce(first)]: 'None' };
  const [{ text: next }, { text: retry }] = await Promise.all([line.call('json', advance), line.call('json', advance)]);
  assert.match(next, /המפגש יתחיל מחר/);
  assert.equal(retry, next);
  assert.doesNotMatch(next, /&go_to_folder=/);
  const finish = { ...advance, [nonce(next)]: 'None' };
  const ended = (await line.call('json', finish)).text;
  assert.match(ended, /^id_list_message=t-הגעתם לסוף העדכונים$/);
  assert.equal((await line.call('json', finish)).text, ended);
  assert.equal(line.fetches.length, 1);
});

test('two phones with the same ApiCallId have separate snapshots, navigation and hangups', async t => {
  const line = await createLine(t);
  const other = { phone: '0507654321' };
  const [first, second] = await Promise.all([line.call('html'), line.call('html', {}, other)]);
  assert.notEqual(nonce(second.text), nonce(first.text));
  assert.equal(line.fetches.length, 2);
  const advance = { [nonce(first.text)]: '1' };
  assert.match((await line.call('html', advance)).text, /הספרייה נפתחה/);
  assert.equal((await line.call('html', advance, other)).text, second.text);
  assert.equal((await line.call('html', { hangup: 'yes' })).text, 'noop=bye');
  assert.match((await line.call('html', advance)).text, /ההשמעה הופסקה/);
  assert.match((await line.call('html', { [nonce(second.text)]: '1' }, other)).text, /הספרייה נפתחה/);
  assert.equal(line.fetches.length, 2);
});

test('a failed feed can be retried without retaining a partial call snapshot', async t => {
  const log = t.mock.method(console, 'info', () => {});
  let attempts = 0;
  const line = await createLine(t, { transport: { fetchDocument: async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('https://updates.example/?secret=fixture-secret'),
      { code: 'SOURCE_HTTP', status: 429 });
    return html;
  } } });
  assert.match((await line.call('html')).text, /לא ניתן לקרוא/);
  const answer = (await line.call('html')).text;
  assert.match(answer, /עדכון לשכונה/);
  assert.equal((await line.call('html', { hangup: 'yes' })).text, 'noop=bye');
  assert.match((await line.call('html', { [nonce(answer)]: '1' })).text, /ההשמעה הופסקה/);
  assert.equal(attempts, 2);
  const logs = log.mock.calls.map(call => call.arguments);
  const failed = logs.filter(([name]) => name === 'text-ivr response').map(([, metadata]) => JSON.parse(metadata))[0];
  assert.equal(failed.failure, 'http_status');
  assert.equal(failed.httpStatus, 429);
  assert.equal(failed.status, 200);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-secret|updates\.example|sample-call|0501234567|עדכון לשכונה/);
});

test('a malformed or oversized form has a generic response without the IVR key', async t => {
  const line = await createLine(t);
  const result = await line.call('html', { padding: 'x'.repeat(20000) });
  assert.equal(result.status, 413);
  assert.equal(result.text, 'noop=invalid request');
  assert.equal(line.fetches.length, 0);
});

test('raw configuration and the IVR key are omitted from diagnostic logs', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const line = await createLine(t, { rawConfig: 'fixture-secret-invalid-json' });
  assert.match((await line.call('html')).text, /אינו מוגדר/);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['TEXT_SOURCES_CONFIG rejected:', 'invalid JSON']]);
});

test('Telegram-style text produces bounded UTF-8 read commands and continues long updates', async t => {
  const telegram = { ...configs[0], id: 'telegram', items: '.tgme_widget_message', limit: 50, fields: {
    id: { attribute: 'data-post' }, text: '.tgme_widget_message_text',
    date: { selector: 'time', attribute: 'datetime' }
  } };
  const longWord = 'א'.repeat(210) + 'ש';
  const document = `<div class="tgme_widget_message" data-post="test/1">
      <time datetime="2026-12-10T09:00:00+02:00"></time>
      <div class="tgme_widget_message_text">הודעה קודמת</div>
    </div>
    <div class="tgme_widget_message" data-post="test/2">
      <time datetime="2026-12-10T10:00:00+02:00"></time>
      <div class="tgme_widget_message_text">⚽️ עדכון &#x202e;מורכב: ביתר 2–1 חיפה, 1.5 קילומטר ו־50％.
       <a href="https://updates.example/">https://updates.example/post?a=b&amp;page=3</a>
       <br>בדיקה=פירוט | כותרת ⁦VAR⁩ 🧑🏿‍🚀 1️⃣
       ${longWord} סוף ההודעה</div>
    </div>
    <div class="tgme_widget_message" data-post="test/3">
      <time datetime="2026-12-10T11:00:00+02:00"></time>
      <div class="tgme_widget_message_text">💬 https://updates.example/only</div>
    </div>`;
  let fetches = 0;
  const line = await createLine(t, { configs: [telegram], transport: { fetchDocument: async () => {
    fetches++;
    return document;
  } } });
  const command = /^read=t-([\p{L}\p{M}\p{N} ]+)=(T[0-9a-f]{16}),no,1,1,([13]),No,no,no,,0123,1,Ok,None,,no$/u;
  const first = await line.call('telegram');
  let current = first;
  const spoken = [];
  for (let i = 0; i < 8; i++) {
    assert.equal(current.status, 200);
    assert.equal(current.type, 'text/plain; charset=utf-8');
    assert.equal(current.bytes.subarray(0, 5).toString('hex'), '726561643d');
    assert.ok(current.bytes.length <= 425);
    const match = command.exec(current.text);
    assert.ok(match, 'read has exactly one text prompt and a documented positional keypad instruction');
    spoken.push(match[1]);
    if (match[3] === '3') break;
    current = await line.call('telegram', { [match[2]]: 'None' });
  }
  const full = spoken.join(' ');
  assert.match(full, /עדכון מורכב ביתר 2 ל 1 חיפה 1 נקודה 5 קילומטר ו 50 אחוז/);
  assert.match(full, /בדיקה פירוט כותרת VAR/);
  assert.match(full, /סוף ההודעה$/);
  assert.equal(full.replaceAll(' ', '').includes(longWord), true);
  assert.doesNotMatch(full, /https|only|\p{Extended_Pictographic}|\p{Cf}/u);
  const previous = await line.call('telegram', { [nonce(current.text)]: 'None' });
  assert.match(previous.text, /הודעה קודמת/);
  assert.equal(fetches, 1);
  const reentry = await line.call('telegram');
  assert.notEqual(nonce(reentry.text), nonce(first.text));
  assert.equal(fetches, 2);
});
