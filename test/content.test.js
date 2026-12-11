const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recentStops, reportMonths } = require('../yemot-resume');

test('resume reports isolate callers, resume the newest chunk per episode, and retain other episodes', () => {
  const phone = '0501234567';
  const row = (folder, file, stop, time, other = {}) => ({
    Phone: phone, Folder: folder, Current: file, PositionStop: stop,
    EnterDate: '2026-12-10', ExitTime: time, ...other
  });
  const stops = recentStops([['2026-12', [
    row('4/1', '010.wav', '2000', '08:00:00'),
    row('4/1', '011.wav', '3000', '08:15:00'),
    row('4/1', '011.wav', '-1', '08:30:00'),
    row('/2/' + phone + '/12345678', '001.wav', 9000, '09:00:00'),
    row('/2/' + phone + '/12345678', '002.wav', 1500, '09:20:00'),
    row('/2/' + phone + '/87654321', '003.wav', -1, '09:30:00'),
    row('/2/0509999999/87654321', '003.wav', 3500, '09:40:00'),
    row('4/2', '015.wav', 500, '09:45:00', { Phone: '0509999999' }),
    row('4/2', '../abc.wav', 1200, '09:50:00')
  ]]], phone);
  assert.deepEqual(stops.map(item => [item.file, item.stop]), [['003', -1], ['002', 1500], ['010', 2000]]);
  assert.deepEqual(reportMonths(new Date('2026-12-31T22:10:00Z')), ['2027-01', '2026-12', '2026-11']);
});

const express = require('express');
const { installSportsRoutes } = require('../sports-content');

const newsroom = 'https://www.sport5.co.il/NewsRoom';
const channel = { type: 'channel', id: -10012345, username: 'Israelifootballupdates45' };
const env = {
  SPORTS_IVR_KEY: 'test-ivr',
  SPORTS_CALLER_KEY: 'test-hmac',
  SPORT5_REUSE_AUTHORIZED: 'yes',
  SPORT5_FEED_URL: 'https://www.sport5.co.il/authorized-feed-for-test',
  TELEGRAM_REUSE_AUTHORIZED: 'yes',
  TELEGRAM_CHANNEL_ID: String(channel.id),
  TELEGRAM_WEBHOOK_SECRET: 'test-telegram'
};

async function fixture(t, options = {}) {
  const folder = options.folder || fs.mkdtempSync(path.join(os.tmpdir(), 'kav-sports-test-'));
  const storage = options.storage || {
    async get(name) {
      try { return JSON.parse(await fs.promises.readFile(path.join(folder, name), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async put(name, data) {
      await fs.promises.writeFile(path.join(folder, name), JSON.stringify(data));
    }
  };
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  installSportsRoutes(app, {
    env: { ...env, ...options.env }, storage, now: options.now || (() => Date.parse('2026-12-10T12:00:00Z')),
    jsonBody: express.json(), request: options.request, readBody: response => response.text()
  });
  const server = require('node:http').createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (!options.folder) await fs.promises.rm(folder, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/content/';
  const call = async (source, id, fields = {}, phone = '0501234567') => (await fetch(base + source + '?k=test-ivr', {
    method: 'POST', body: new URLSearchParams({ ApiPhone: phone, ApiCallId: id, ...fields })
  })).text();
  const hook = (update, secret = 'test-telegram') => fetch(base + 'telegram/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify(update)
  });
  return { call, hook, storage, folder };
}
const token = response => /=(S[0-9a-f]{16}),/.exec(response)[1];
const updateTime = Date.parse('2026-12-10T09:03:00Z') / 1000;
const telegram = (id, text, options = {}) => ({
  update_id: options.seq || id,
  [options.edit ? 'edited_channel_post' : 'channel_post']: {
    chat: options.chat || channel, message_id: id, date: updateTime,
    ...(options.edit ? { edit_date: updateTime + 10 } : {}),
    ...(options.caption ? { caption: text } : { text })
  }
});

test('3/1 accepts the official site only, saves its cursor and reopens a corrected update', async t => {
  let clock = Date.parse('2026-12-10T12:00:00Z');
  let calls = 0;
  const item = (id, hour, version, text) => ({
    id, publishedAt: '2026-12-10T' + hour + ':03:00Z', version, text, author: 'כתב בדיקה'
  });
  const early = item('first', '09', 1, 'עדכון מוקדם');
  const late = item('later', '10', 1, 'עדכון מאוחר');
  const request = async (url, options) => {
    assert.equal(url.origin, 'https://www.sport5.co.il');
    assert.equal(options.redirect, 'error');
    const cursor = url.searchParams.get('cursor');
    calls++;
    if (!cursor) return Response.json({ source: newsroom, nextCursor: 'a', hasMore: true, items: [late] });
    if (cursor === 'a') return Response.json({ source: newsroom, nextCursor: 'b', hasMore: false, items: [early] });
    assert.equal(cursor, 'b');
    return Response.json({ source: newsroom, nextCursor: 'c', hasMore: false,
      items: [item('first', '09', 2, 'עדכון מתוקן &go_to_folder=/999'), { ...late, version: 2, deleted: true }] });
  };
  const f = await fixture(t, { request, now: () => clock });
  assert.match(await f.call('sport5', 'one'), /צ׳אט הכתבים/);
  assert.equal(calls, 2);
  const first = await f.call('sport5', 'one', { SportMode: '2' });
  assert.match(first, /11:03 מאת כתב בדיקה עדכון מוקדם/);
  const later = await f.call('sport5', 'one', { SportMode: '2', [token(first)]: 'None' });
  assert.match(later, /12:03 מאת כתב בדיקה עדכון מאוחר/);
  assert.equal(await f.call('sport5', 'one', { [token(later)]: 'None', hangup: 'yes' }), 'noop=bye');
  assert.match(await f.call('sport5', 'two', { SportMode: '2' }), /עדכון מאוחר/);
  assert.match(await f.call('telegram', 'one', { SportMode: '2' }), /אין עוד עדכונים/);

  clock += 61_000;
  const restart = await fixture(t, { folder: f.folder, request, now: () => clock });
  const corrected = await restart.call('sport5', 'three', { SportMode: '2' });
  assert.match(corrected, /עדכון מתוקן/);
  assert.doesNotMatch(corrected, /&go_to_folder=/);
  assert.match(await restart.call('sport5', 'three', { [token(corrected)]: 'None' }), /אין עוד עדכונים/);
  assert.equal(calls, 3);
  const blocked = await fixture(t, { env: { SPORT5_FEED_URL: 'https://t.me/s/sport5israel' }, request });
  assert.match(await blocked.call('sport5', 'one'), /עדיין אינם זמינים/);
  assert.equal(calls, 3);
});

test('3/2 accepts only the specified channel, retries storage failures, and persists edits independently', async t => {
  const f = await fixture(t);
  const otherName = { ...channel, username: 'another' };
  const otherId = { ...channel, id: -10022222 };
  assert.equal((await f.hook(telegram(1, 'wrong secret'), 'wrong')).status, 403);
  assert.equal((await f.hook(telegram(1, 'wrong user', { chat: otherName }))).status, 204);
  assert.equal((await f.hook(telegram(1, 'wrong id', { chat: otherId }))).status, 204);
  assert.match(await f.call('telegram', 'before', { SportMode: '2' }), /אין עוד עדכונים/);

  const write = f.storage.put;
  let failed = true;
  f.storage.put = async (...args) => {
    if (failed) throw new Error('storage unavailable');
    return write(...args);
  };
  const post = telegram(1, 'תוצאת משחק ראשונה');
  assert.equal((await f.hook(post)).status, 503);
  failed = false;
  assert.equal((await f.hook(post)).status, 204);
  assert.equal((await f.hook(post)).status, 204);
  const first = await f.call('telegram', 'first', { SportMode: '2' });
  assert.match(first, /תוצאת משחק ראשונה/);
  assert.match(await f.call('telegram', 'first', { [token(first)]: 'None' }), /אין עוד עדכונים/);

  assert.equal((await f.hook(telegram(1, 'תוצאה מתוקנת', { edit: true, seq: 12, caption: true }))).status, 204);
  assert.equal((await f.hook(telegram(1, 'עריכה ישנה', { edit: true, seq: 11 }))).status, 204);
  const restart = await fixture(t, { folder: f.folder });
  const edited = await restart.call('telegram', 'after', { SportMode: '2' });
  assert.match(edited, /תוצאה מתוקנת/);
  assert.match(await restart.call('telegram', 'after', { [token(edited)]: 'None' }), /אין עוד עדכונים/);
  const otherCaller = await restart.call('telegram', 'other', { SportMode: '2' }, '0509999999');
  assert.match(otherCaller, /תוצאה מתוקנת/);
  assert.match(await restart.call('telegram', 'anonymous', { SportMode: '2' }, 'anonymous'), /נדרש מספר מזוהה/);
  const files = await fs.promises.readdir(f.folder);
  assert.ok(files.some(file => file.startsWith('sports-telegram-heard-')));
  assert.ok(files.every(file => !file.includes('0501234567')));
});
