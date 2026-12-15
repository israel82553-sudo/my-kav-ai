const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramPlayfile } = require('../telegram-playfile');

const folders = ['/3/3/2', '/3/3/3'];
const update = (body, day = 1) => ({ body, published: Date.UTC(2026, 11, day), dateOnly: true });

function yemot() {
  const config = 'type=playfile\ntelegram_playfile_managed=yes\n';
  const storage = new Map(folders.map(folder => [folder, new Map([['ext.ini', config]])]));
  const commands = [];
  let time = 100_000;
  const mock = { storage, commands, active: [], failWrite: false, advance: ms => { time += ms; } };
  mock.player = () => createTelegramPlayfile({ now: () => time, report: () => {}, request: async (command, params) => {
    commands.push(command);
    if (command === 'GetIncomingCalls') return { calls: mock.active };
    if (command === 'FileAction') {
      for (const [key, path] of Object.entries(params)) {
        if (!/^what\d*$/.test(key)) continue;
        const [, folder, filename] = /^ivr2:(\/3\/3\/[23])\/(.*)$/.exec(path);
        storage.get(folder).delete(filename);
      }
      return {};
    }
    const [, folder, filename] = /^ivr2:(\/3\/3\/[23])(?:\/(.*))?$/.exec(params.path ?? params.what);
    const files = storage.get(folder);
    if (command === 'GetIVR2Dir') return {
      files: [...files.keys()].filter(name => !name.endsWith('.ini')).map(name => ({ name })),
      ini: [{ name: 'ext.ini' }]
    };
    if (command === 'GetTextFile') return { contents: files.get(filename) };
    assert.equal(command, 'UploadTextFile');
    if (mock.failWrite && filename.endsWith('.tts')) throw new Error('upload failed');
    files.set(filename, params.contents);
    return {};
  } });
  return mock;
}

test('publishes only finished snapshots, reuses identical content, and plays long updates before the next item', async () => {
  const mock = yemot();
  const player = mock.player();
  const newest = update('חדש '.repeat(151) + 'סוף', 2);
  const older = update('ישן');
  assert.equal((await player([newest, older], 100)).outcome, 'warming_up');
  mock.advance(45_000);
  assert.deepEqual(await player([newest, older], 100), { folder: folders[0], outcome: 'published' });
  const files = mock.storage.get(folders[0]);
  assert.match(files.get('002.tts'), /חדש/);
  assert.match(files.get('001.tts'), /סוף$/);
  assert.match(files.get('000.tts'), /ישן$/);
  assert.equal(files.get('002.tts').split(' ').length, 140);
  const requestCount = mock.commands.length;
  assert.equal((await player([newest, older], 100)).outcome, 'unchanged');
  assert.equal(mock.commands.length, requestCount);
  assert.equal((await mock.player()([newest, older], 100)).outcome, 'reused');
});

test('recovers from a failed write, protects active listeners and clears generated stale tracks', async () => {
  const mock = yemot();
  const player = mock.player();
  const items = [update('גרסה ראשונה'), update('הודעה נוספת')];
  assert.equal((await player(items, 100)).outcome, 'warming_up');
  mock.advance(45_000);
  mock.failWrite = true;
  assert.equal((await player(items, 100)).outcome, 'refresh_failed');
  assert.ok([...mock.storage.get(folders[0]).keys()].every(name => !name.startsWith('telegram-')));
  mock.failWrite = false;
  assert.equal((await player(items, 100)).folder, folders[0]);
  assert.equal((await player([update('גרסה שנייה')], 100)).folder, folders[1]);
  mock.advance(15_000);
  const corrected = [update('גרסה שלישית')];
  mock.active = [{ path: '3/3/2/001.tts' }];
  assert.equal((await player(corrected, 100)).outcome, 'players_busy');
  mock.active = [];
  assert.equal((await player(corrected, 100)).folder, folders[0]);
  assert.equal(mock.storage.get(folders[0]).has('001.tts'), false);
  assert.match(mock.storage.get(folders[0]).get('000.tts'), /גרסה שלישית$/);
});
