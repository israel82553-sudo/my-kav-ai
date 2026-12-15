const { createHash } = require('node:crypto');
const { announcement, normalizeUpdateText } = require('./yemot-tts');

const PLAYER_FOLDERS = ['/3/3/2', '/3/3/3'];
const OWNER = 'telegram_playfile_managed=yes';
const TRACK = /^\d{3}\.tts$/;
const SNAPSHOT = /^telegram-[a-f0-9]{64}\.txt$/;
const HANDOFF_MS = 15_000;
const RESTART_GRACE_MS = 45_000;
const MAX_WORDS_PER_TTS = 140;
const MAX_TRACKS = 150;
const WRITE_CONCURRENCY = 6;

function playbackFiles(items) {
  const tracks = [];
  for (const item of items.slice(0, 50)) {
    const words = normalizeUpdateText(announcement(item)).split(' ');
    if (words.some(word => word.length > 300)) return null;
    while (words.length) tracks.push(words.splice(0, MAX_WORDS_PER_TTS).join(' '));
  }
  if (!tracks.length || tracks.length > MAX_TRACKS) return null;
  return new Map(tracks.map((text, i) => [String(tracks.length - 1 - i).padStart(3, '0') + '.tts', text]));
}

function createTelegramPlayfile({ request, now = Date.now, report = console.info }) {
  const visits = new Map();
  let safeWriteAt;
  let ready;
  let job;

  async function list(folder, deadline) {
    const data = await request('GetIVR2Dir', { path: 'ivr2:' + folder }, { deadline });
    if (!Array.isArray(data.files)) throw new Error('invalid_listing');
    const files = data.files.map(file => file?.name);
    // GetIVR2Dir lists INI files separately from the playable files.
    if (files.some(name =>
      name !== 'ext.ini' && !TRACK.test(name) && !SNAPSHOT.test(name))) {
      throw new Error('unexpected_player_files');
    }
    return { folder, files };
  }

  async function findOrWrite(files, marker, deadline) {
    const players = await Promise.all(PLAYER_FOLDERS.map(folder => list(folder, deadline)));
    const matches = player => player.files.includes(marker) &&
      player.files.filter(name => TRACK.test(name)).length === files.size &&
      [...files.keys()].every(name => player.files.includes(name));
    const existing = players.find(matches);
    if (existing) return { folder: existing.folder, outcome: 'reused', files: files.size };
    if (now() < safeWriteAt) return { outcome: 'warming_up' };

    const empty = players.find(player => player.files.every(name => !TRACK.test(name) && !SNAPSHOT.test(name)));
    let candidate = empty;
    if (!candidate) {
      const data = await request('GetIncomingCalls', {}, { deadline });
      if (!Array.isArray(data.calls) || data.calls.some(call => typeof call?.path !== 'string')) {
        throw new Error('invalid_active_calls');
      }
      const active = data.calls.map(call => /^(?:ivr2:)?\/?(\d+(?:\/\d+)*)/.exec(call.path.trim())?.[1]);
      candidate = players.find(({ folder }) => folder !== ready?.folder &&
        now() - (visits.get(folder) ?? 0) >= HANDOFF_MS && !active.some(path =>
          path === folder.slice(1) || path?.startsWith(folder.slice(1) + '/')));
    }
    if (!candidate) return { outcome: 'players_busy' };

    const pathOf = name => 'ivr2:' + candidate.folder + '/' + name;
    const config = await request('GetTextFile', { what: pathOf('ext.ini') }, { deadline });
    const settings = typeof config.contents === 'string' ? config.contents.split(/\r?\n/).map(line => line.trim()) : [];
    if (!settings.includes(OWNER) || !settings.includes('type=playfile')) throw new Error('unmanaged_player');
    const stale = candidate.files.filter(name => SNAPSHOT.test(name) || (TRACK.test(name) && !files.has(name)));
    if (stale.length) {
      const paths = stale.length === 1 ? { what: pathOf(stale[0]) } :
        Object.fromEntries(stale.map((name, i) => ['what' + i, pathOf(name)]));
      await request('FileAction', { action: 'delete', ...paths }, { post: true, deadline });
      const remaining = await list(candidate.folder, deadline);
      if (stale.some(name => remaining.files.includes(name))) throw new Error('cleanup_failed');
    }
    const entries = [...files];
    for (let i = 0; i < entries.length; i += WRITE_CONCURRENCY) {
      const writes = await Promise.allSettled(entries.slice(i, i + WRITE_CONCURRENCY).map(([name, contents]) =>
        request('UploadTextFile', { what: pathOf(name), contents }, { post: true, deadline })));
      if (writes.some(result => result.status === 'rejected')) throw new Error('upload_failed');
    }
    await request('UploadTextFile', { what: pathOf(marker), contents: 'ready' }, { post: true, deadline });
    return { folder: candidate.folder, outcome: 'published', files: files.size };
  }

  return async (items, waitMs) => {
    // Start the guard when Render first routes an update call to this instance.
    safeWriteAt ??= now() + RESTART_GRACE_MS;
    const files = playbackFiles(items);
    if (!files) return { outcome: 'playlist_too_large' };
    const marker = 'telegram-' + createHash('sha256').update(JSON.stringify([...files])).digest('hex') + '.txt';
    const handoff = ({ folder, outcome }) => {
      if (folder) visits.set(folder, now());
      return { folder, outcome };
    };
    if (ready?.marker === marker) return handoff({ folder: ready.folder, outcome: 'unchanged' });
    if (job && job.marker !== marker) return { outcome: 'refresh_in_progress' };
    if (!job) {
      const buildStarted = now();
      const promise = findOrWrite(files, marker, buildStarted + 25_000).then(result => {
        if (result.folder) ready = { marker, folder: result.folder };
        return result;
      }).catch(error => ({ outcome: 'refresh_failed', failure: [
        'invalid_listing', 'unexpected_player_files', 'invalid_active_calls', 'unmanaged_player', 'cleanup_failed', 'upload_failed'
      ].find(reason => reason === error?.message) || 'yemot_request' })).then(result => {
        report('telegram-playfile refresh', JSON.stringify({ outcome: result.outcome, files: result.files,
          failure: result.failure, durationMs: now() - buildStarted }));
        return result;
      }).finally(() => { job = undefined; });
      job = { marker, promise };
    }

    if (waitMs <= 0) return { outcome: 'refresh_in_progress' };
    let timer;
    try {
      const result = await Promise.race([job.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve({ outcome: 'refresh_in_progress' }), waitMs);
      })]);
      return handoff(result);
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { createTelegramPlayfile };
