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
      return { status: response.status, text: await response.text() };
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
  assert.match(first, /,no,1,1,3,No,no,no,,0123,1,Ok,None,,no$/);
  assert.match(first, /בשעה 09:35 מאת מערכת הדוגמה עדכון לשכונה/);
  assert.match(first, /1 נקודה 5 קילומטר נקודת המפגש ליד הספרייה הגן/);
  assert.doesNotMatch(first, /hidden|ללא מזהה/);
  assert.deepEqual(line.fetches.map(fetch => fetch.url), ['https://updates.example/updates.html']);
  const second = (await line.call('html', { [nonce(first)]: '1' })).text;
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
  const [first, repeated, second] = await Promise.all([line.call('html'), line.call('html'), line.call('html', {}, other)]);
  assert.equal(repeated.text, first.text);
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
  let attempts = 0;
  const line = await createLine(t, { transport: { fetchDocument: async () => {
    attempts++;
    if (attempts === 1) throw new Error('upstream fixture failure');
    return html;
  } } });
  assert.match((await line.call('html')).text, /לא ניתן לקרוא/);
  const answer = (await line.call('html')).text;
  assert.match(answer, /עדכון לשכונה/);
  assert.equal((await line.call('html', { hangup: 'yes' })).text, 'noop=bye');
  assert.match((await line.call('html', { [nonce(answer)]: '1' })).text, /ההשמעה הופסקה/);
  assert.equal(attempts, 2);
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
