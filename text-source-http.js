const { lookup } = require('node:dns');
const { get } = require('node:https');
const { BlockList, isIP } = require('node:net');
const { brotliDecompressSync, gunzipSync, inflateSync } = require('node:zlib');

const FETCH_MS = 7000;
const MAX_BYTES = 512 * 1024;
const blocked = new BlockList();
const publicIpv6 = new BlockList();
publicIpv6.addSubnet('2000::', 3, 'ipv6');

// Deny private and special-purpose addresses, including transition mechanisms.
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
]) blocked.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, bits, 'ipv6');
}

function publicTextUrl(value) {
  const url = new URL(value);
  const hostname = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !hostname.includes('.') || /(?:\.(?:localhost|local|internal)|(?:^|\.)home\.arpa)$/.test(hostname) ||
      isIP(hostname.replace(/^\[|\]$/g, ''))) throw new Error('Expected a public HTTPS hostname');
  return url;
}

function isPublicRecord({ address, family }) {
  if (!address || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && publicIpv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function publicLookup(resolve) {
  return (hostname, options, callback) => {
    // Return the vetted addresses to the TLS socket itself so it cannot resolve the hostname a second time.
    resolve(hostname, { all: true }, (error, records) => {
      if (error || !records?.length || !records.every(isPublicRecord)) {
        return callback(Object.assign(new Error('Text source DNS is unavailable or non-public'), { code: 'SOURCE_DNS' }));
      }
      if (options.all) return callback(null, records);
      const record = records.find(record => !options.family || record.family === options.family);
      if (!record) return callback(new Error('Text source address family is unavailable'));
      return callback(null, record.address, record.family);
    });
  };
}

async function consume(response) {
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw Object.assign(new Error('Text source rejected by HTTP'), { code: 'SOURCE_HTTP', status: response.statusCode });
  }
  if (Number(response.headers['content-length']) > MAX_BYTES) {
    response.destroy();
    throw Object.assign(new Error('Text source rejected by size limit'), { code: 'SOURCE_SIZE' });
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw Object.assign(new Error('Text source response too large'), { code: 'SOURCE_SIZE' });
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks, bytes);
  const options = { maxOutputLength: MAX_BYTES };
  const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
  let output;
  switch (encoding) {
    case 'identity': output = input; break;
    case 'gzip': output = gunzipSync(input, options); break;
    case 'br': output = brotliDecompressSync(input, options); break;
    case 'deflate': output = inflateSync(input, options); break;
    default: throw Object.assign(new Error('Unsupported text source encoding'), { code: 'SOURCE_ENCODING' });
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(output);
}

function fetchTextDocument(url, accept, { resolve = lookup, connect = get, timeout = FETCH_MS } = {}) {
  const target = publicTextUrl(url);
  const signal = AbortSignal.timeout(timeout);
  return new Promise((resolveDocument, reject) => {
    const request = connect(target, {
      agent: false,
      signal,
      rejectUnauthorized: true,
      lookup: publicLookup(resolve),
      headers: { accept, 'accept-encoding': 'gzip, br, deflate' }
    }, response => consume(response).then(resolveDocument, reject));
    request.on('error', reject);
  });
}

module.exports = { fetchTextDocument, publicTextUrl };
