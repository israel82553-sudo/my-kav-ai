const test = require('node:test');
const assert = require('node:assert/strict');
const { createWebSearch, israelDate, webRequest } = require('../web-search');

const now = new Date('2026-12-07T22:05:00Z');
const sportRequest = 'תקריא את חדשות הכדורגל הישראלי שעלו היום באתר ערוץ הספורט';
const sport = path => 'https://www.sport5.co.il/' + path;
const ynet = path => 'https://www.ynet.co.il/' + path;
const date = '2026-12-08';
const ynetRequest = 'מה החדשות שפורסמו היום באתר ויינט?';
const completion = (items, executed_tools = []) => ({
  choices: [{ message: { content: JSON.stringify({ items }), executed_tools } }]
});
const status = (code, headers) => new Response(null, { status: code, headers });
const article = (title, description, published = date, extra = {}) => '<head>'
  + '<meta content="' + description + '" property="og:description">'
  + '<script type="application/ld+json">' + JSON.stringify({
    '@graph': [{ '@type': 'NewsArticle', headline: title, datePublished: published, dateModified: date, ...extra }]
  }) + '</script></head><body><p>' + description + '</p></body>';
const lookup = (question, options) => webRequest(question, { now, ...options });

function harness({ replies = [], pages = {}, keys = ['first-test-key', 'second-test-key'], beforeRead } = {}) {
  const groq = [];
  const reads = [];
  const search = createWebSearch({
    keys, baseUrl: 'https://groq.example/v1', model: 'test-model',
    decode: text => String(text || '').replace(/&amp;/g, '&').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    request: async (url, options) => {
      groq.push({ body: JSON.parse(options.body), signal: options.signal });
      assert.ok(replies.length, 'Unexpected Groq request');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    },
    readPage: async (url, domain, deadline) => {
      assert.ok(deadline >= Date.now());
      reads.push(url.href);
      if (beforeRead) await beforeRead();
      const page = pages[url.href];
      if (typeof page === 'string') return { url, html: page };
      return page || null;
    }
  });
  return { groq, reads, run: (question = sportRequest, mode = '', options = {}) =>
    search(typeof question === 'string' ? lookup(question, options) : question, mode, Date.now() + 30000) };
}

test('routes current, named-site and live lookups with the caller’s original scope', () => {
  const request = lookup(sportRequest);
  assert.equal(israelDate(now), date);
  assert.equal(request.host, 'sport5.co.il');
  assert.deepEqual(request.window, [date, date]);
  assert.equal(request.query, sportRequest);
  assert.equal(request.broadSport, true);
  assert.deepEqual(lookup('חדשות הכדורגל הישראלי מערוץ הספורט מהיום').topic, []);
  assert.equal(lookup('מה מזג האוויר בחיפה').news, false);
  assert.equal(lookup('כמה נגמר המשחק של הפועל חיפה').news, false);
  assert.equal(lookup('תקריא לי כותרות באתר publisher.example').host, 'publisher.example');
  assert.equal(lookup('תקריא כותרות על ערוץ הספורט באתר ויינט').host, 'ynet.co.il');
  assert.equal(lookup('חדשות על ערוץ הספורט באתר צליל מקומי', { site: 'sport5.co.il' }).unknownSite, true);
  assert.equal(lookup('תקריא כותרות באתר צליל מקומי').unknownSite, true);
  assert.equal(lookup('איך עובד Node.js'), null);
  assert.equal(lookup('חפש שירים חדשים ברשת'), null);
  assert.equal(lookup('חפש פודקאסט על כדורגל ישראלי'), null);
  assert.equal(lookup('כתוב לי סיפור על מה עשיתי היום'), null);
});

test('keeps requested dates, refuses ambiguous publication periods and rolls news follow-ups over at midnight', () => {
  assert.deepEqual(lookup('כותרות מאתמול באתר ויינט').window, ['2026-12-07', '2026-12-07']);
  assert.deepEqual(lookup('ידיעות משבוע זה שהתפרסמו בין 06/12/2026 ל-07/12/2026').window, ['2026-12-06', '2026-12-07']);
  assert.deepEqual(lookup('חדשות באתר ישראל היום').window, ['2026-12-02', date]);
  assert.equal(lookup('חדשות שפורסמו בתאריך 31/11/2026').window, null);
  assert.equal(lookup('חדשות שפורסמו בחודש שעבר').window, null);
  const previous = { ...lookup(sportRequest), exclude: [sport('used')] };
  const next = webRequest('עוד ידיעות', { previous, now: new Date('2026-12-08T22:01:00Z') });
  assert.deepEqual(next.window, ['2026-12-09', '2026-12-09']);
  assert.equal(next.host, previous.host);
  assert.deepEqual(next.exclude, previous.exclude);
});

test('reads distinct summaries from verified original sources, with no additional model request', async () => {
  const fresh = [sport('fresh1'), sport('fresh2'), sport('fresh3')];
  const h = harness({
    replies: [completion([{ url: fresh[0] + '?utm_source=ignored', summary: 'סיכום מומצא' }], [{
      search_results: { results: fresh.map(url => ({ url })) }
    }])],
    pages: Object.fromEntries(fresh.map((url, i) => [url, article('כותרת ' + i, 'תקציר המערכת לידיעה ' + i, '2026-12-07T22:15:00Z', { articleSection: 'כדורגל ישראלי' })]))
  });
  const result = await h.run();
  assert.equal(result.results.length, 3);
  assert.equal(h.groq.length, 1);
  assert.equal(h.groq[0].body.tool_choice, 'required');
  assert.match(h.groq[0].body.messages[0].content, /exclusively sport5\.co\.il/);
  assert.match(h.groq[0].body.messages[0].content, /2026-12-08/);
  assert.deepEqual(h.reads, fresh);
  assert.match(result.answer, /כותרת 0\. תקציר המערכת לידיעה 0/);
  assert.match(result.answer, /תקציר המערכת לידיעה 2/);
  assert.doesNotMatch(result.answer, /סיכום מומצא|https|לא מצאתי/);
});

test('rejects stale updates, missing or conflicting dates, other hosts and cross-site redirects', async () => {
  const stale = ynet('stale');
  const undated = ynet('undated');
  const redirect = ynet('redirect');
  const conflict = ynet('conflict');
  const good = ynet('good');
  const outside = 'https://www.ynet.co.il.another.example/story';
  const h = harness({
    replies: [completion([stale, outside, undated, redirect, conflict, good].map(url => ({ url, date: '2026-12-08' })))],
    pages: {
      [stale]: article('ישן', 'עודכן היום בלבד', '2026-12-07T23:59:00+02:00'),
      [undated]: article('לא מתוארך', 'אין כאן תאריך פרסום', null),
      [redirect]: { url: new URL('https://another.example/story'), html: article('אתר אחר', 'כותרת מאתר אחר') },
      [conflict]: '<meta property="article:published_time" content="2026-12-07">' + article('שני תאריכים', 'יש סתירה'),
      [good]: article('כותרת מאומתת', 'צוות העירייה פתח שלושה מרכזי סיוע נוספים')
    }
  });
  const result = await h.run(ynetRequest);
  assert.deepEqual(result.results.map(item => item.url), [good]);
  assert.ok(!h.reads.includes(outside));
  assert.match(result.answer, /כותרת מאומתת/);
  assert.match(result.answer, /לא מצאתי מספיק ידיעות נוספות/);
  assert.doesNotMatch(result.answer, /עודכן|לא מתוארך|אתר אחר|שני תאריכים/);
});

test('a publisher’s Open Graph revision timestamp does not replace its JSON-LD publication date', async () => {
  const link = sport('dated');
  const revision = '2026-12-08T09:29:54+02:00';
  const h = harness({
    replies: [completion([{ url: link }]), completion([{ url: link }])],
    pages: { [link]: '<meta property="article:published_time" content="' + revision + '">'
      + article('כתבה שעודכנה', 'העירייה פתחה גישה מחודשת לתחנת הרכבת', '2026-12-07T23:30:49+02:00', { dateModified: revision }) }
  });
  assert.equal((await h.run(sportRequest)).results.length, 0);
  const original = await h.run('חדשות מאתמול באתר ערוץ הספורט');
  assert.equal(original.results.length, 1);
  assert.equal(original.results[0].date, '2026-12-07');
});

test('uses public Sport 5 section when no provider results are available, and preserves the date', async () => {
  const section = sport('4439-he/Sport5.aspx');
  const old = sport('articles.aspx?FolderID=64&docID=11');
  const fresh = sport('articles.aspx?FolderID=64&docID=12');
  const h = harness({
    keys: [],
    pages: {
      [section]: '<a href="/articles.aspx?FolderID=64&amp;docID=11">אחת</a><a href="' + fresh + '">שתיים</a>',
      [old]: article('ידיעה ישנה', 'תקציר אתמול', '2026-12-07'),
      [fresh]: article('כותרת חדשה מהמדור', 'מכבי חיפה ניצחה אחרי שער של החלוץ')
    }
  });
  const result = await h.run();
  assert.equal(h.groq.length, 0);
  assert.deepEqual(result.results.map(item => item.url), [fresh]);
  assert.match(result.answer, /כותרת חדשה מהמדור/);
  assert.doesNotMatch(result.answer, /אתמול/);
});

test('uses corroborating text for general questions and refuses an unsupported Groq answer', async () => {
  const url = ynet('weather');
  const evidence = 'בחיפה צפויות עשרים מעלות';
  const h = harness({
    replies: [completion([{ url, summary: 'יהיו ארבעים מעלות', evidence }]),
      completion([{ url, summary: evidence, evidence: 'אין ציטוט כזה בטקסט של הכתבה' }])],
    pages: { [url]: article('מזג האוויר', evidence) }
  });
  assert.equal((await h.run('מה מזג האוויר בחיפה')).answer, evidence);
  assert.match((await h.run('מה מזג האוויר בחיפה')).answer, /לא מצאתי מידע שיכולתי לאמת/);
});

test('Israeli football requires topical evidence even when the publisher and date are right', async () => {
  const links = ['unlabelled', 'mislabelled', 'local', 'international', 'local-section'].map(sport);
  const h = harness({
    replies: [completion(links.map(url => ({ url })))],
    pages: {
      [links[0]]: article('ליברפול ניצחה את צ׳לסי', 'החלוץ כבש שער שני במחצית השנייה'),
      [links[1]]: article('ריאל מדריד זכתה בתואר', 'החלוץ כבש פעמיים בדקות האחרונות', date, { articleSection: 'כדורגל ישראלי' }),
      [links[2]]: article('מכבי חיפה החתימה חלוץ', 'השחקן יצטרף לאימון הראשון ביום חמישי'),
      [links[3]]: article('מכבי תל אביב ניצחה את אייאקס', 'החלוץ כבש בדקה התשעים בליגה האירופית', date, { articleSection: 'כדורגל עולמי' }),
      [links[4]]: article('השוער חזר לאימונים', 'הוא השתתף באימון של הפועל באר שבע אחרי שלושה שבועות', date, { articleSection: 'ליגת העל' })
    }
  });
  const result = await h.run();
  assert.deepEqual(result.results.map(item => item.url), links.slice(2));
  assert.doesNotMatch(result.answer, /ליברפול|ריאל מדריד/);
  assert.equal(h.groq.length, 1);
  assert.deepEqual(h.reads, links);
});

test('rejects other topics and respects a narrower subject asked alongside Israeli football', async () => {
  const good = ynet('budget');
  const unrelated = ynet('sport');
  const properTeam = sport('haifa');
  const otherTeam = sport('tel-aviv');
  const h = harness({
    replies: [completion([{ url: unrelated }, { url: good }]), completion([{ url: otherTeam }, { url: properTeam }])],
    pages: {
      [good]: article('דיון על תקציב המדינה', 'ועדת הכספים אישרה את הפרק הראשון של התקציב'),
      [unrelated]: article('המשחק נדחה', 'שני המועדונים הודיעו על מועד חדש למשחק'),
      [properTeam]: article('מכבי חיפה החתימה חלוץ', 'הוא ישתתף מחר באימון הבכורה שלו'),
      [otherTeam]: article('מכבי תל אביב החתימה חלוץ', 'הוא ישתתף מחר באימון הבכורה שלו')
    }
  });
  assert.deepEqual((await h.run('חדשות מהיום באתר ויינט על תקציב המדינה')).results.map(x => x.url), [good]);
  assert.deepEqual((await h.run('חדשות הכדורגל הישראלי על מכבי חיפה מהיום באתר ערוץ הספורט')).results.map(x => x.url), [properTeam]);
  assert.equal(h.groq.length, 2);
  assert.equal(h.reads.length, 4);
});

test('skips referrals and repeated headlines and recovers factual summaries from the same article', async () => {
  const [ad, editorial, body, headlineOnly, htmlLead] = ['ad', 'editorial', 'body', 'headline-only', 'html-lead'].map(ynet);
  const story = 'משרד התחבורה אישר תוספת של שלושה קווי אוטובוס';
  const h = harness({
    replies: [completion([ad, editorial, body, headlineOnly, htmlLead].map(url => ({ url })))],
    pages: {
      [ad]: article('שינויים בלוח הזמנים', 'כל מה שרציתם לדעת מחכה לכם בכתבה המלאה'),
      [editorial]: article('הרחבת שירות האוטובוסים', 'כל הפרטים באתר', date, {
        description: 'צפו. ' + story + '. לפרטים נוספים היכנסו לאתר.'
      }),
      [body]: article('קו הרכבת יושבת בשישי', 'הכתבה המלאה מחכה לכם באתר', date, {
        articleBody: 'עבודות תשתית במנהרה יחלו בשישי בבוקר. ההפעלה תחודש בראשון אחרי הבדיקות. ההמשך יתפרסם בנפרד.'
      }),
      [headlineOnly]: article('קו הרכבת ישוב לפעול ביום ראשון', 'קו הרכבת ישוב לפעול ביום ראשון!'),
      [htmlLead]: article('השר הודיע על פתיחת תחנה', 'לקריאת הכתבה המלאה לחצו כאן')
        + '<article><aside><p>הכי חם באתר מחכה לכם</p></aside>'
        + '<p>התחנה תיפתח ביום שני ותשרת שני קווים חדשים.</p></article>'
    }
  });
  const result = await h.run(ynetRequest);
  assert.deepEqual(result.results.map(item => item.url), [editorial, body, htmlLead]);
  assert.match(result.answer, new RegExp(story));
  assert.match(result.answer, /ההפעלה תחודש בראשון|תשרת שני קווים חדשים/);
  assert.doesNotMatch(result.answer, /בכתבה המלאה|היכנסו|לחצו|הכי חם|שינויים בלוח הזמנים|קו הרכבת ישוב לפעול/);
  assert.equal(h.groq.length, 1);
  assert.equal(h.reads.length, 5);
});

test('checks topic in the official section fallback and rejects affiliate teasers', async () => {
  const section = sport('4439-he/Sport5.aspx');
  const local = sport('articles.aspx?FolderID=64&docID=31');
  const foreign = sport('articles.aspx?FolderID=64&docID=32');
  const ad = sport('articles.aspx?FolderID=64&docID=33');
  const h = harness({
    keys: [], pages: {
      [section]: [local, foreign, ad].map(url => '<a href="' + url + '">ידיעה</a>').join(''),
      [local]: article('החלוץ של בני סכנין חזר לשחק', 'הוא כבש שער ראשון מאז הפציעה'),
      [foreign]: article('באיירן ניצחה בגרמניה', 'החלוץ כבש שער ראשון מאז הפציעה'),
      [ad]: article('מכבי נתניה מעדכנת את האוהדים', 'פרטים נוספים בכתבה המלאה מחכים לכם')
    }
  });
  const result = await h.run();
  assert.deepEqual(result.results.map(item => item.url), [local]);
  assert.match(result.answer, /לא מצאתי מספיק ידיעות נוספות/);
  assert.equal(h.groq.length, 0);
});

test('checks publisher pages in parallel without extra web calls for topical filtering or summary fallback', async () => {
  const links = ['one', 'two', 'three'].map(ynet);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({
    replies: [completion(links.map(url => ({ url })))],
    pages: Object.fromEntries(links.map((url, i) => [url, article('החלטה מספר ' + i, 'כל הפרטים בכתבה המלאה', date, {
      articleBody: 'ועדת הכספים אישרה סעיף נוסף בתקציב המדינה.'
    })])),
    beforeRead: () => gate
  });
  const result = h.run('חדשות מהיום באתר ויינט על תקציב המדינה');
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.groq.length, 1);
    assert.deepEqual(h.reads, links);
  } finally {
    release();
  }
  assert.equal((await result).results.length, links.length);
  assert.deepEqual(h.reads, links);
});

test('sizes the spoken round-up by preference and excludes already played articles on request', async () => {
  const links = Array.from({ length: 6 }, (_, i) => ynet('news' + i));
  const pages = Object.fromEntries(links.map((url, i) => [url, article('ידיעה ' + i, 'פרטים על ידיעה ' + i)]));
  const responses = () => completion(links.map(url => ({ url })));
  const h = harness({ replies: [responses(), responses(), responses()], pages });
  const short = await h.run(ynetRequest, 'short');
  assert.equal(short.results.length, 2);
  assert.equal((await h.run(ynetRequest, 'long')).results.length, 5);
  const previous = { ...lookup(ynetRequest), exclude: short.results.map(item => item.url) };
  const more = await h.run('עוד ידיעות', '', { previous });
  assert.equal(more.results.length, 3);
  assert.ok(more.results.every(item => !previous.exclude.includes(item.url)));
  assert.match(h.groq[2].body.messages[1].content, /Find additional articles/);
});

test('does not repeat provider calls after rate-limit, timeout or server error, and rotates on invalid credentials only', async () => {
  const failure = /לא הצלחתי להשלים את החיפוש/;
  const rate = harness({ replies: [status(429, { 'Retry-After': '45' })] });
  assert.match((await rate.run(ynetRequest)).answer, failure);
  assert.match((await rate.run(ynetRequest)).answer, failure);
  assert.equal(rate.groq.length, 1);
  for (const reply of [status(500), new DOMException('test timeout', 'TimeoutError')]) {
    const unavailable = harness({ replies: [reply] });
    assert.match((await unavailable.run(ynetRequest)).answer, failure);
    assert.equal(unavailable.groq.length, 1);
  }
  const badKey = harness({ replies: [status(401), completion([])] });
  assert.match((await badKey.run(ynetRequest)).answer, /לא מצאתי מידע שיכולתי לאמת/);
  assert.equal(badKey.groq.length, 2);
  assert.equal(badKey.groq[0].signal, badKey.groq[1].signal);
});
