const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { gzipSync } = require('node:zlib');
const { fetchTextDocument, publicTextUrl } = require('../text-source-http');

const url = 'https://updates.example/feed';
const publicRecord = { address: '93.184.216.34', family: 4 };
function upstream({ records = [publicRecord], headers = {}, status = 200, chunks = [Buffer.from('fixture')], stall = false } = {}) {
  const stats = { calls: 0, resolutions: 0 };
  return {
    stats,
    resolve(_hostname, options, cb) {
      assert.equal(options.all, true);
      stats.resolutions++;
      queueMicrotask(() => cb(null, records));
    },
    connect(target, options, receive) {
      stats.calls++;
      assert.equal(target.hostname, 'updates.example');
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.agent, false);
      const request = new EventEmitter();
      options.signal.addEventListener('abort', () => request.emit('error', options.signal.reason), { once: true });
      options.lookup(target.hostname, { all: true }, (error, addresses) => {
        if (error) return request.emit('error', error);
        stats.addresses = addresses;
        if (stall) return;
        const response = Readable.from(chunks);
        response.headers = headers;
        response.statusCode = status;
        receive(response);
      });
      return request;
    }
  };
}

test('only validated public DNS results reach the HTTPS connection', async () => {
  for (const address of ['http://updates.example', 'https://127.0.0.1', 'https://feed.internal', 'https://updates.example:444']) {
    assert.throws(() => publicTextUrl(address));
  }
  for (const record of [
    { address: '10.0.0.5', family: 4 }, { address: '100.64.0.1', family: 4 },
    { address: '169.254.0.1', family: 4 }, { address: 'fc00::1', family: 6 },
    { address: '::ffff:127.0.0.1', family: 6 }, { address: 'fe80::1', family: 6 }
  ]) {
    const fake = upstream({ records: [publicRecord, record] });
    await assert.rejects(fetchTextDocument(url, 'text/plain', fake), /non-public/);
    assert.equal(fake.stats.addresses, undefined);
  }
  const ipv6 = { address: '2606:4700:4700::1111', family: 6 };
  const fake = upstream({ records: [publicRecord, ipv6] });
  assert.equal(await fetchTextDocument(url, 'text/plain', fake), 'fixture');
  assert.deepEqual(fake.stats, { calls: 1, resolutions: 1, addresses: [publicRecord, ipv6] });
});

test('requests refuse redirects and oversized data before or during or after decompression', async () => {
  const redirect = upstream({ status: 302, headers: { location: 'https://elsewhere.example/' } });
  await assert.rejects(fetchTextDocument(url, 'text/plain', redirect), /rejected by HTTP/);
  assert.equal(redirect.stats.calls, 1);
  for (const fake of [
    upstream({ headers: { 'content-length': String(512 * 1024 + 1) } }),
    upstream({ chunks: [Buffer.alloc(512 * 1024), Buffer.from('x')] }),
    upstream({ headers: { 'content-encoding': 'gzip' }, chunks: [gzipSync(Buffer.alloc(512 * 1024 + 1))] })
  ]) await assert.rejects(fetchTextDocument(url, 'text/plain', fake), /too large|size limit|larger than/);
  const compressed = upstream({ headers: { 'content-encoding': 'gzip' }, chunks: [gzipSync('fixture')] });
  assert.equal(await fetchTextDocument(url, 'text/plain', compressed), 'fixture');
});

test('the download deadline aborts a stalled HTTPS request', async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(fetchTextDocument(url, 'text/plain', { ...upstream({ stall: true }), timeout: 25 }),
      { name: 'TimeoutError' });
  } finally {
    clearTimeout(keepAlive);
  }
});
