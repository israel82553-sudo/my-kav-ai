const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const express = require('express');

const source = readFileSync(require.resolve('../server'), 'utf8');
const { createWebSearch, ...routing } = require('../web-search');
const question = 'תקריא את חדשות הכדורגל הישראלי שעלו היום באתר ערוץ הספורט';
const fixtureDate = new Date('2026-12-08T10:00:00Z');
const now = Date.now();
const header = 'השוער חזר לאימונים';
const details = 'אחרי שלושה שבועות של שיקום השוער השתתף באימון הקבוצתי.';
const url = 'https://www.sport5.co.il/articles.aspx?FolderID=64&docID=104';
const summary = '<head><meta property="article:published_time" content="2026-12-08T07:00:00+02:00">'
  + '<meta property="og:title" content="' + header + '"><meta property="og:description" content="' + details + '">'
  + '<meta property="article:section" content="כדורגל ישראלי"></head>';
const gem = (...parts) => ({ candidates: [{ content: { role: 'model', parts } }] });
const say = text => gem({ text });
const recording = Buffer.alloc(128);
recording.write('RIFF');

function phone({ replies = [], keys = 'test-key', withTts = false, env = {} } = {}) {
  const calls = [];
  class TestDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  async function respond(url, options) {
    const destination = new URL(url);
    if (destination.hostname === 'itunes.apple.com') {
      calls.push({ type: 'apple', path: destination.pathname });
      return Response.json({ results: [] });
    }
    const type = destination.hostname === 'www.call2all.co.il' ? 'yemot' : 'gemini';
    calls.push({ type, path: destination.pathname, query: destination.search, method: options.method,
      body: typeof options.body === 'string' ? JSON.parse(options.body) : null,
      form: options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : null,
      authorization: options.headers?.authorization });
    assert.ok(replies.length, 'Unexpected network request: ' + destination.hostname);
    const reply = replies.shift();
    return Buffer.isBuffer(reply) ? new Response(reply) : Response.json(reply);
  }
  function expressForTest() {
    const app = express();
    app.listen = () => {};
    return app;
  }
  Object.assign(expressForTest, express);
  const context = vm.createContext({
    require: name => {
      if (name === 'express') return expressForTest;
      if (name === './yemot-resume') return require('../yemot-resume');
      if (name === './sports-content') return require('../sports-content');
      if (name === './text-sources') return require('../text-sources');
      if (name === './telegram-playfile') return require('../telegram-playfile');
      if (name === './web-search') {
        return {
          ...routing, israelDate: () => routing.israelDate(fixtureDate),
          webRequest: (text, options) => routing.webRequest(text, { now: fixtureDate, ...options }),
          createWebSearch: config => createWebSearch({
            ...config,
            request: async (_, options) => {
              calls.push({ type: 'groq', body: JSON.parse(options.body) });
              return Response.json({ choices: [{ message: { content: JSON.stringify({ items: [{ url }] }) } }] });
            },
            readPage: async url => url.search ? { url, html: summary } : null
          })
        };
      }
      return require(name);
    },
    process: { env: { GROQ_API_KEYS: keys, GEMINI_API_KEYS: 'test', GEMINI_TTS_KEYS: withTts ? 'test' : '', HISTORY_EXT: '9', ...env }, on() {} },
    Date: TestDate, Buffer, URL, URLSearchParams, TextDecoder, AbortSignal, FormData, Blob, fetch: respond, setTimeout, setInterval,
    console: { log() {}, error() {} }
  });
  vm.runInContext(source + '\nglobalThis.phone = { app, doTurn, newSession, buildSys, turnStep, historyStep, preparePodcastPlayer };', context, { filename: 'server.js' });
  const api = context.phone;
  return { ...api, calls, session: api.newSession('/1', api.buildSys('', ''), ''), now };
}

test('the resume route and cold podcast callback hand off the right file and offset', async t => {
  const fixture = {
    Phone: '0501234567', Folder: '4/3', Current: '003', PositionStop: '4320',
    EnterDate: '10/12/2026', ExitTime: '12:50:12'
  };
  const env = { YEMOT_TOKEN: 'temporary', RESUME_API_KEY: 'resume-secret', GROQ_API_KEYS: '', GEMINI_API_KEYS: '' };
  const p = phone({ env, replies: [
    { responseStatus: 'OK', data: [fixture] }, { responseStatus: 'OK', data: [] }, { responseStatus: 'OK', data: [] },
    { title: 'פרק שנשמר', url: 'https://audio.example/podcast.mp3', segmentSec: 60 },
    { responseStatus: 'OK', files: [{ name: '000.wav' }, { name: '001.wav' }] }
  ] });
  const server = require('node:http').createServer(p.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const reply = async (route, extra = {}, secret = 'resume-secret') => {
    const res = await fetch(base + route, {
      method: 'POST', body: new URLSearchParams({ ApiCallId: 'resume-test', ApiPhone: '0501234567', ResumeKey: secret, ...extra })
    });
    return res.text();
  };
  assert.equal(await reply('/content/resume', {}, 'invalid'), 'noop=unauthorized');
  assert.equal(await reply('/content/resume?rk=resume-secret&ResumeKey=resume-secret', {}, ''), 'noop=unauthorized');
  assert.equal((await fetch(base + '/content/resume?ResumeKey=resume-secret')).status, 404);
  assert.equal(p.calls.length, 0);
  const menu = await reply('/content/resume');
  assert.match(menu, /שלוחה 4 תת שלוחה 3 הקלטה 003/);
  assert.match(menu, /,no,1,1,\d+,No,no,no,,1,1,Ok,None,,no$/);
  const selection = /=(K\w+),/.exec(menu)[1];
  assert.equal(await reply('/content/resume', { [selection]: '1' }), 'go_to_folder_and_play=/4/3,003,4320');
  const what = 'ivr2:/2/0501234567/12345678/000.wav';
  const finalFile = 'ivr2:/2/0501234567/12345678/001.wav';
  assert.equal(await reply('/podcast-control?rk=resume-secret&ResumeKey=resume-secret', { what, PlayStop: '57000', PressKey: '3' }, ''),
    'noop=no podcast session');
  assert.equal(p.calls.length, 3);
  assert.equal(await reply('/podcast-control', { what, PlayStop: '-1' }), 'go_to_folder_and_play=/2/0501234567/12345678,001,0');
  assert.equal(await reply('/podcast-control', { what, PlayStop: '57000', PressKey: '3' }), 'go_to_folder_and_play=/2/0501234567/12345678,001,7000');
  assert.equal(await reply('/podcast-control', { what: finalFile, PlayStop: '7000', PressKey: '1' }), 'go_to_folder_and_play=/2/0501234567/12345678,000,57000');
  assert.equal(await reply('/podcast-control', { what: finalFile, PlayStop: '-1' }), 'go_to_folder=/2');
});

test('the generated podcast player sends ResumeKey in POST and omits it from URLs and API errors', async () => {
  const p = phone({
    env: { YEMOT_TOKEN: 'temporary', RESUME_API_KEY: 'resume-secret', FFMPEG_PATH: 'unused-by-test', API_SECRET: 'line-key' },
    replies: [{ responseStatus: 'OK' }, { responseStatus: 'ERROR', message: 'Rejected ResumeKey=resume-secret' }]
  });
  await assert.rejects(p.preparePodcastPlayer({ url: 'https://audio.example/episode.mp3' }, p.session),
    { message: 'UpdateExtension failed' });
  assert.equal(p.calls.length, 2);
  const player = p.calls[1];
  assert.equal(player.path, '/ym/api/UpdateExtension');
  assert.equal(player.query, '');
  assert.equal(player.method, 'POST');
  assert.equal(player.body.api_url_post, 'yes');
  assert.equal(player.body.api_add_0, 'ResumeKey=resume-secret');
  assert.equal(player.body.api_log, 'no');
  assert.equal(new URL(player.body.api_link).search, '?k=line-key');
});

test('the server stores Telegram in Yemot and refuses to overwrite a feed after a failed download', async t => {
  const missing = { responseStatus: 'ERROR', message: 'File unavailable' };
  const p = phone({
    env: { YEMOT_TOKEN: 'temporary', SPORTS_STORAGE_EXT: '88', SPORTS_IVR_KEY: 'sports-secret',
      SPORTS_CALLER_KEY: 'caller-secret', TELEGRAM_REUSE_AUTHORIZED: 'yes', TELEGRAM_CHANNEL_ID: '-10012345',
      TELEGRAM_WEBHOOK_SECRET: 'webhook-secret', GEMINI_API_KEYS: '', GROQ_API_KEYS: '' },
    replies: [missing, { responseStatus: 'OK', files: [{ name: 'sports-telegram-feed.txt' }] },
      missing, { responseStatus: 'OK', files: [] }, { responseStatus: 'OK' }]
  });
  const server = require('node:http').createServer(p.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/content/';
  const deliver = () => fetch(base + 'telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'webhook-secret' },
    body: JSON.stringify({ update_id: 1, channel_post: { chat: { id: -10012345, type: 'channel', username: 'Israelifootballupdates45' },
      message_id: 1, date: 1796893380, text: 'עדכון מתוך קובץ ימות' } })
  });
  assert.equal((await deliver()).status, 503);
  assert.deepEqual(p.calls.map(call => call.path), ['/ym/api/DownloadFile', '/ym/api/GetIVR2Dir']);
  assert.equal((await deliver()).status, 204);
  assert.deepEqual(p.calls.map(call => call.path).slice(2), ['/ym/api/DownloadFile', '/ym/api/GetIVR2Dir', '/ym/api/UploadTextFile']);
  const reply = await fetch(base + 'telegram?k=sports-secret&ApiCallId=qa&SportMode=1');
  assert.match(await reply.text(), /עדכון מתוך קובץ ימות/);
});

test('configured text routes reject local hosts and accept the key only in the POST form', async t => {
  const source = { id: 'private', format: 'json', url: 'https://feed.internal/updates',
    items: '$', fields: { id: 'id', text: 'text', date: 'date' } };
  const p = phone({ env: { TEXT_SOURCES_CONFIG: JSON.stringify([source]), TEXT_SOURCES_IVR_KEY: 'text-secret' } });
  const server = require('node:http').createServer(p.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/content/text/private';
  const response = await fetch(url, {
    method: 'POST', body: new URLSearchParams({ TextSourceKey: 'text-secret', ApiCallId: 'qa' })
  });
  assert.match(await response.text(), /אינו מוגדר/);
  const wrong = await fetch(url + '?TextSourceKey=text-secret', {
    method: 'POST', body: new URLSearchParams({ ApiCallId: 'qa' })
  });
  assert.equal(wrong.status, 403);
  assert.equal(p.calls.length, 0);
});

test('only 3/3 can run the playfile trial and its second visit reuses the written file', async t => {
  const files = [{ name: '001.tts' }, { name: '000.tts' }];
  const p = phone({
    env: { YEMOT_TOKEN: 'trial-token', TEXT_SOURCES_IVR_KEY: 'trial-key' },
    replies: [
      { responseStatus: 'OK', files },
      { responseStatus: 'OK' },
      { responseStatus: 'OK', files: [{ name: '002.tts' }, ...files] },
      { responseStatus: 'OK', files: [{ name: '002.wav' }, ...files] }
    ]
  });
  const server = require('node:http').createServer(p.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/content/playfile-trial';
  const call = fields => fetch(url, { method: 'POST', body: new URLSearchParams({
    ApiExtension: '/3/3', TextSourceKey: 'trial-key', ...fields
  }) });
  assert.equal((await call({ ApiExtension: '/3/2' })).status, 403);
  assert.equal((await call({ TextSourceKey: 'wrong' })).status, 403);
  assert.equal(await (await call({ hangup: 'yes' })).text(), 'noop=bye');
  assert.equal(p.calls.length, 0);

  const first = await call({});
  assert.equal(await first.text(), 'go_to_folder=/3/3/1');
  assert.equal(first.headers.get('x-playfile-trial-outcome'), 'created');
  assert.match(first.headers.get('server-timing'), /^check;dur=\d+, write;dur=\d+$/);
  assert.equal(p.calls[1].form.what, 'ivr2:/3/3/002.tts');
  assert.match(p.calls[1].form.contents, /עדכון מדומה/);

  const next = await call({ ApiExtension: '3/3' });
  assert.equal(await next.text(), 'go_to_folder=/3/3/1');
  assert.equal(next.headers.get('x-playfile-trial-outcome'), 'unchanged');
  assert.match(next.headers.get('server-timing'), /write;dur=0$/);

  const fallback = await call({});
  assert.equal(await fallback.text(), 'go_to_folder=/3/3/1');
  assert.equal(fallback.headers.get('x-playfile-trial-outcome'), 'fallback');
  assert.deepEqual(p.calls.map(call => call.path), [
    '/ym/api/GetIVR2Dir', '/ym/api/UploadTextFile', '/ym/api/GetIVR2Dir', '/ym/api/GetIVR2Dir'
  ]);
  assert.ok(p.calls.every(call => call.authorization === 'trial-token' && !call.query.includes('trial-token')));
});

test('a current keypad question goes directly to search and speaks verified details', async () => {
  const p = phone();
  p.session.base = [{ role: 'model', parts: [{ text: 'היסטוריה ישנה' }] }];
  const result = await p.doTurn(p.session, {}, 'test', p.now, question);
  assert.match(result, new RegExp(header));
  assert.match(result, /שלושה שבועות/);
  assert.doesNotMatch(result, /https|היסטוריה ישנה/);
  assert.deepEqual(p.calls.map(call => call.type), ['groq']);
});

test('a recorded current question triggers search even if Gemini drafts a website referral', async () => {
  const p = phone({ replies: [recording, { responseStatus: 'OK' }, say('[[Q:' + question + ']] עיין באתר')] });
  const result = await p.doTurn(p.session, {}, 'test', p.now);
  assert.match(result, new RegExp(header));
  assert.doesNotMatch(result, /עיין באתר|https/);
  assert.equal(p.session.save.qt, question);
  assert.deepEqual(p.calls.map(call => call.type), ['yemot', 'yemot', 'gemini', 'groq']);
});

test('use the full recorded question for a tool call and ignore redundant web calls', async () => {
  const call = { functionCall: { name: 'web_search', args: { question, query: 'football headlines', site: 'ynet.co.il' } } };
  const p = phone({ replies: [recording, { responseStatus: 'OK' }, gem(call, call)] });
  const result = await p.doTurn(p.session, {}, 'test', p.now);
  assert.match(result, new RegExp(header));
  const searches = p.calls.filter(entry => entry.type === 'groq');
  assert.equal(searches.length, 1);
  assert.match(searches[0].body.messages[0].content, /exclusively sport5\.co\.il/);
});

test('an unavailable search or a voice response missing its transcript cannot substitute model guesses', async () => {
  const unavailable = phone({ keys: '' });
  const result = await unavailable.doTurn(unavailable.session, {}, 'test', unavailable.now, 'מה פורסם היום באתר ויינט?');
  assert.match(result, /לא הצלחתי להשלים את החיפוש/);
  assert.equal(unavailable.calls.length, 0);
  const missing = phone({ replies: [recording, { responseStatus: 'OK' }, say('תשובה ללא תמלול')] });
  const repeat = await missing.doTurn(missing.session, {}, 'test', missing.now);
  assert.match(repeat, /לא הצלחתי לקלוט את השאלה/);
  assert.doesNotMatch(repeat, /תשובה ללא תמלול/);
});

test('length controls persist, and ordinary answers keep their useful detail without another model call', async () => {
  const answer = 'מילה '.repeat(100).trim();
  const p = phone({ replies: [say(answer), say('יש לכך שלוש סיבות. הסיבה הראשונה היא שינוי העונות.')] });
  const short = await p.doTurn(p.session, {}, 'test', p.now, 'תענה בקצרה מה גורם לעונות');
  assert.equal(p.session.len, 'short');
  assert.equal((short.match(/מילה/g) || []).length, 100);
  assert.match(p.calls[0].body.systemInstruction.parts[0].text, /שבלעדיו התשובה תהיה חלקית או מטעה/);
  await p.doTurn(p.session, {}, 'test', p.now, 'תחזור לתשובות מפורטות');
  assert.equal(p.calls.length, 1);
  assert.equal(p.session.len, 'long');
  await p.doTurn(p.session, {}, 'test', p.now, 'איך זה עובד');
  assert.match(p.calls[1].body.systemInstruction.parts[0].text, /קנה מידה גמיש/);
});

test('recording, voice and pace, upload, and keypad interruption work on a normal turn', async () => {
  const p = phone({
    withTts: true,
    replies: [recording, { responseStatus: 'OK' }, say('[[Q:מהי פוטוסינתזה]][[VOICE:male]][[PACE:slow]] זה תהליך בצמחים.'),
      gem({ inlineData: { data: recording.toString('base64') } }), { responseStatus: 'OK' }]
  });
  const answer = await p.doTurn(p.session, {}, 'test', p.now);
  assert.match(answer, /^read=f-\/1\/r/);
  assert.equal(p.session.vc, 'male');
  assert.equal(p.session.pace, 'slow');
  assert.equal(p.session.save.qt, 'מהי פוטוסינתזה');
  assert.equal(p.calls[3].body.generationConfig.speechConfig.voiceConfig.voice, 'Charon');
  const interrupted = await p.turnStep(p.session, { [p.session.p]: '2' }, 'test', p.now);
  assert.match(interrupted, /,no,\*,1,/);
  assert.match(p.session.h.at(-1).parts[0].text, /המשתמש עצר את ההקראה/);
});

test('podcast continuation still hands off to native playback and stored history can be played', async () => {
  const p = phone();
  const podcast = p.newSession('/2', p.buildSys('', ''), '', {
    podcastFlow: true, mode: 'ans', p: 'answer', afterAnswer: 'podcast-player',
    pendingPodcastPlayer: { dir: '/2/test', file: '001', offsetMs: 250 }
  });
  assert.equal(await p.turnStep(podcast, { answer: 'None' }, 'test', p.now), 'go_to_folder_and_play=/2/test,001,250');
  const history = p.newSession('/9', p.buildSys('', ''), '', {
    ph: '0000000', hm: 'menu', p: 'history', i: 0, list: [{ cid: 'local', turns: { 1: { q: true, a: true } } }]
  });
  const result = await p.historyStep(history, { history: '1' });
  assert.match(result, /f-\/9\/p0000000clocalt1q/);
  assert.match(result, /f-\/9\/p0000000clocalt1a/);
});
