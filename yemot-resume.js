const { randomBytes } = require('node:crypto');
const { read, say } = require('./yemot-tts');

// The monthly YMGR report is read-only; Yemot owns the actual files and offsets.
const folderPath = value => {
  const path = '/' + String(value ?? '').replace(/^ivr2:/i, '').replace(/^\/+|\/+$/g, '');
  return /^\/(?:\d+(?:\/\d+)*)?$/.test(path) ? path : null;
};
const recordingPath = /^(?:(?:ivr2:)?\/(?:\d+\/)*)?([\w-]{1,80})(?:\.(?:wav|mp3|tts))?$/i;
const podcastOwner = /^\/2\/(\d{7,15})\/\d{8}$/;

function eventOrder(row, month) {
  if (/^\d{4}-\d{2}-\d{2}\s/.test(row.ExitTime)) return row.ExitTime;
  const date = String(row.EnterDate ?? '');
  const display = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date);
  const iso = display ? [display[3], display[2], display[1]].join('-') : date;
  return (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : month) + ' ' + (row.ExitTime || row.EnterTime || '');
}

function recentStops(reports, phone, excludedFolders = []) {
  if (!/^\d{7,15}$/.test(phone)) return [];
  const events = [];
  for (const [month, rows] of reports) {
    for (const row of rows) {
      if (String(row?.Phone ?? '') !== phone) continue;
      const folder = folderPath(row.Folder);
      const current = String(row.Current ?? '');
      const file = recordingPath.exec(current);
      const stop = String(row.PositionStop ?? '');
      const owner = podcastOwner.exec(folder)?.[1];
      if (!folder || !file || !/^(?:-1|\d{1,12})$/.test(stop) ||
          (owner && (owner !== phone || !/^\d{3}$/.test(file[1]))) ||
          excludedFolders.some(path => folder === path || folder.startsWith(path + '/'))) continue;
      const filePath = current.includes('/') ? current.replace(/^ivr2:/i, '').replace(/\.[^.]+$/, '') : file[1];
      if (owner && filePath !== file[1] && filePath !== folder + '/' + file[1]) continue;
      events.push({ folder, file: owner ? file[1] : filePath, stop: Number(stop), podcast: Boolean(owner), order: eventOrder(row, month) });
    }
  }
  const seen = new Set();
  return events.reverse().sort((a, b) => b.order.localeCompare(a.order)).filter(item => {
    const key = item.podcast ? item.folder : item.folder + '/' + item.file.split('/').at(-1);
    if (seen.has(key)) return false;
    seen.add(key);
    return item.stop > 0 || (item.podcast && item.stop === -1);
  });
}

function reportMonths(now) {
  const [year, month] = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit'
  }).format(now).split('-').map(Number);
  return [0, 1, 2].map(back => new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7));
}

function installResumeRoute(app, { authorized, phoneOf, idOf, waitSec, loadReport,
  episodeInfo, podcastSegments, excludedFolders }) {
  const sessions = new Map();
  app.post('/content/resume', async (req, res) => {
    res.type('text/plain').set('Cache-Control', 'no-store');
    const speak = text => res.send(say(text));
    if (!authorized(req)) return res.status(403).send('noop=unauthorized');
    const q = req.body;
    const phone = phoneOf(q);
    if (!phone || !q.ApiCallId) return speak('לא זוהה מספר המתקשר');
    const now = Date.now();
    for (const [key, session] of sessions) if (session.expires < now) sessions.delete(key);
    const id = phone + '/' + idOf(q);
    if (q.hangup === 'yes') {
      sessions.delete(id);
      return res.send('noop=bye');
    }
    const session = sessions.get(id);
    if (session && Object.hasOwn(q, session.p)) {
      sessions.delete(id);
      const item = session.choices[Number(q[session.p]) - 1];
      if (item) return res.send('go_to_folder_and_play=' + item.folder + ',' + item.file + ',' + item.stop);
      return speak('לא נבחרה הקלטה');
    }
    try {
      const months = reportMonths(new Date(now));
      const reads = await Promise.allSettled(months.map(async month => [month, await loadReport(month)]));
      const reports = reads.filter(result => result.status === 'fulfilled').map(result => result.value);
      if (!reports.length) throw new Error('No playback reports available');
      const candidates = recentStops(reports, phone, excludedFolders);
      const choices = [];
      for (let start = 0; start < Math.min(candidates.length, 21) && choices.length < 7; start += 7) {
        const batch = await Promise.all(candidates.slice(start, start + 7).map(async item => {
          if (!item.podcast) return { ...item, title: 'שלוחה ' + item.folder.slice(1).replaceAll('/', ' תת שלוחה ') + ' הקלטה ' + item.file.split('/').at(-1) };
          const [info, parts] = await Promise.all([episodeInfo(item.folder).catch(() => null), podcastSegments(item.folder).catch(() => [])]);
          const segment = Number(item.file) + (item.stop === -1 ? 1 : 0);
          const name = String(segment).padStart(3, '0');
          return parts.includes(name)
            ? { ...item, file: name, stop: Math.max(item.stop, 0), title: info?.item.title || 'פרק פודקאסט ' + item.folder.split('/').at(-1) }
            : null;
        }));
        choices.push(...batch.filter(Boolean).slice(0, 7 - choices.length));
      }
      if (!choices.length) return speak('לא נמצאו הקלטות קודמות ברשימה. אפשר לבחור בהאזנה אחרונה בתפריט');
      const menu = choices.map((item, i) => 'להמשך ' + item.title + ' הקישו ' + (i + 1)).join(' ');
      const next = { p: 'K' + randomBytes(8).toString('hex'), expires: now + 300000, choices };
      sessions.set(id, next);
      return res.send(read('בחרו הקלטה להמשך. ' + menu, next.p, '1234567'.slice(0, choices.length), waitSec, { confirm: false }));
    } catch {
      return speak('רשימת ההאזנות אינה זמינה כרגע. אפשר לבחור בהאזנה אחרונה בתפריט');
    }
  });
}

module.exports = { installResumeRoute, recentStops, reportMonths };
