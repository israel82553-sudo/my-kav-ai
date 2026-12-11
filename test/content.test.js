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

const DatabaseSync = process.versions.node.split('.')[0] >= 22 ? require('node:sqlite').DatabaseSync : null;

// D1 adapter for the real SQLite engine. Feed and IVR callbacks are controlled by the test.
function d1(sqlite) {
  return {
    prepare(sql) {
      return { bind(...values) {
        const params = [];
        const statement = sqlite.prepare(sql.replace(/\?(\d+)?/g, (_, index) => {
          params.push(values[index ? Number(index) - 1 : params.length]);
          return '?';
        }));
        return {
          first: async () => statement.get(...params) || null,
          run: () => ({ meta: { changes: Number(statement.run(...params).changes) } })
        };
      } };
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

test('newsroom ingestion and playback persist, deduplicate, and distinguish edits from interrupted audio',
  { skip: !DatabaseSync && 'SQLite requires Node 22+' }, async t => {
    const { default: worker, syncSports } = await import('../content-worker/worker.mjs');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kav-newsroom-test-'));
    const dbPath = path.join(folder, 'content.sqlite');
    let sqlite = new DatabaseSync(dbPath);
    t.after(() => { sqlite.close(); fs.rmSync(folder, { recursive: true, force: true }); });
    sqlite.exec(fs.readFileSync(path.join(__dirname, '../content-worker/schema.sql'), 'utf8'));
    const env = {
      CONTENT_DB: d1(sqlite),
      SPORT5_FEED_URL: 'https://licensed.example/updates',
      SPORT5_IVR_KEY: 'ivr-secret',
      SPORT5_CALLER_KEY: 'identity-secret'
    };
    const item = (id, hours, version, text) => ({
      id, publishedAt: '2026-12-10T' + hours + ':03:00Z', version, text, author: 'כתב בדיקה'
    });
    let page;
    const pull = async url => {
      assert.equal(url.searchParams.get('cursor') || '', page.from);
      return Response.json({ source: 'sport5-newsroom', nextCursor: page.to, hasMore: false, items: page.items });
    };
    const call = async (id, fields = {}, phone = '0501234567', secret = 'ivr-secret') => {
      const res = await worker.fetch(new Request('https://worker.example/content/sport5?k=' + secret, {
        method: 'POST', body: new URLSearchParams({ ApiCallId: id, ApiPhone: phone, ...fields })
      }), env);
      return res.text();
    };
    const token = output => /=([S][0-9a-f]{16}),/.exec(output)[1];
    assert.match(await call('one'), /עדיין אינו זמין/);
    env.SPORT5_REUSE_AUTHORIZED = 'yes';
    assert.equal(await call('one', {}, undefined, 'bad-key'), 'noop=unauthorized');
    page = { from: '', to: 'a', items: [item('later', '10', 1, 'עדכון מאוחר'), item('first', '09', 1, 'עדכון מוקדם')] };
    await syncSports(env, pull);

    const first = await call('one', { SportMode: '2' });
    assert.match(first, /בשעה 11:03 מאת כתב בדיקה עדכון מוקדם/);
    const second = await call('one', { SportMode: '2', [token(first)]: 'None' });
    assert.match(second, /בשעה 12:03 מאת כתב בדיקה עדכון מאוחר/);
    assert.equal(await call('one', { [token(second)]: 'None', hangup: 'yes' }), 'noop=bye');
    sqlite.close();
    sqlite = new DatabaseSync(dbPath);
    env.CONTENT_DB = d1(sqlite);
    assert.match(await call('two', { SportMode: '2' }), /עדכון מאוחר/);
    assert.match(await call('other', { SportMode: '2' }, '0509999999'), /עדכון מוקדם/);
    assert.match(await call('anon', { SportMode: '2' }, 'anonymous'), /נדרש מספר מזוהה/);

    page = { from: 'a', to: 'b', items: [item('first', '09', 2, 'עדכון מוקדם')] };
    await syncSports(env, pull);
    assert.match(await call('three', { SportMode: '2' }), /עדכון מאוחר/);

    page = { from: 'b', to: 'c', items: [
      item('first', '09', 3, 'עדכון מתוקן &go_to_folder=/999'),
      item('first', '09', 1, 'עותק ישן'),
      { ...item('later', '10', 2, 'עדכון מאוחר'), deleted: true }
    ] };
    await syncSports(env, pull);
    const corrected = await call('four', { SportMode: '2' });
    assert.match(corrected, /עדכון מתוקן/);
    assert.doesNotMatch(corrected, /&go_to_folder=/);
    assert.match(await call('four', { [token(corrected)]: 'None' }), /אין עוד עדכונים/);
    assert.match(await call('five', { SportMode: '2' }), /אין עוד עדכונים/);
  });
