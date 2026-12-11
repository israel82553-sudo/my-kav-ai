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

module.exports = { announcement, read, safeText, say };
