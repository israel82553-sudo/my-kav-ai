const time = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'long', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const date = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric'
});

const safeText = value => value.replace(/(?<=\d)\.(?=\d)/g, ' נקודה ')
  .replace(/(?<=\d)-(?=\d)/g, '–').replace(/[.\-&|=]/g, ' ').replace(/\s+/g, ' ').trim();
const say = value => 'id_list_message=t-' + safeText(value);

// Keep a complete text-update reply below the size of a short IVR prompt.
const UPDATE_PROMPT_BYTES = 360;

function normalizeUpdateText(value) {
  return value.normalize('NFKC')
    .replace(/\p{RGI_Emoji}/gv, ' ')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>"'()[\]]+/giu, ' ')
    .replace(/(?<=\d)\.(?=\d)/g, ' נקודה ')
    .replace(/(?<=\d)\s*[%٪]/gu, ' אחוז ')
    .replace(/(?<=\d)\s*[-‐‑‒–—−]\s*(?=\d)/gu, ' ל ')
    .replace(/(?<=\d):(?=\d)/g, ' ו ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function splitUpdatePrompt(text) {
  const utf8 = Buffer.from(text);
  const parts = [];
  for (let start = 0; start < utf8.length;) {
    let end = Math.min(start + UPDATE_PROMPT_BYTES, utf8.length);
    if (end < utf8.length) {
      const space = utf8.lastIndexOf(32, end);
      if (space > start) end = space;
      else while ((utf8[end] & 0xc0) === 0x80) end--;
    }
    parts.push(utf8.toString('utf8', start, end));
    start = end + (utf8[end] === 32 ? 1 : 0);
  }
  return parts;
}

function read(text, name, keys, wait, { confirm = true } = {}) {
  const parts = [];
  let remaining = safeText(text);
  while (remaining.length > 900) {
    const boundary = remaining.lastIndexOf(' ', 900);
    const end = boundary > 0 ? boundary : 900;
    parts.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  parts.push(remaining);
  return 'read=t-' + parts.join('.t-') + '=' + name + ',no,1,1,' + wait + ',No,no,no,,' + keys + ',1,Ok,None' + (confirm ? '' : ',,no');
}

function announcement(item) {
  const body = (item.author ? ' מאת ' + item.author : '') + '. ' + (item.title ? item.title + '. ' : '') + item.body;
  if (item.dateOnly) return 'פורסם ב ' + date.format(item.published) + body;
  const parts = Object.fromEntries(time.formatToParts(item.published).map(part => [part.type, part.value]));
  return 'פורסם ב ' + parts.day + ' ' + parts.month + ' ' + parts.year + ' בשעה ' + parts.hour + ':' + parts.minute + body;
}

module.exports = { announcement, normalizeUpdateText, read, safeText, say, splitUpdatePrompt };
