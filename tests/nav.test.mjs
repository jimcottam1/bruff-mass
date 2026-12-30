// Drives the Mass page in Chrome through every way someone can move around it.
// Time is faked with ?now= plus a controllable Date.now; the 30-second timer is run on demand with __tick().
// Run: cd tests && npm install && npm test        (optionally: node nav.test.mjs path/to/index.html)
import puppeteer from 'puppeteer-core';
import { pathToFileURL } from 'node:url';

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PAGE = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL('../index.html', import.meta.url).href;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
await browser.newPage();  // keep one tab open so Chrome doesn't shut down between tests
const results = [];

/**
 * Open the page as a phone would, pretending it's `when` (Irish time). realFeeds = let the live video feeds load.
 * heldTimers = the page's long timers (10 s and over: the sign shrinking and going) wait until the test calls
 * __fire(ms), which runs every held timer due by then. So "after 10 seconds" is exact, not a race.
 */
async function open(when, { size = { width: 412, height: 860 }, realFeeds = false, heldTimers = false, schedules = {}, kept = {} } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ ...size, isMobile: true, hasTouch: true });
  await page.emulateTimezone('Europe/Dublin');
  await page.setRequestInterception(true);
  const blocked = realFeeds ? /churchcamlive|churchservices\.tv|fonts\.g/ : /churchcamlive|churchservices|wowza|starsystems|fonts\.g/;
  // ChurchCamLive schedules: `schedules` = { cameraId: [entries] } served as their API would; any other is offline
  page.on('request', r => {
    const m = /bunny\.run\/api\/v3\/streams\/([^/]+)\/schedules\.json/.exec(r.url());
    if (m) {
      const list = schedules[decodeURIComponent(m[1])];
      return list ? r.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ schedules: list }) }) : r.abort();
    }
    return blocked.test(r.url()) ? r.abort() : r.continue();
  });
  // Nothing kept from earlier tests; `kept` = schedules already saved on the phone from an earlier visit
  await page.evaluateOnNewDocument(kept => {
    if (window !== window.top) return;   // only the page itself, not the players inside it
    try {
      if (sessionStorage.getItem('__fresh')) return;   // a reload in the same test keeps what the page saved
      sessionStorage.setItem('__fresh', '1');
      localStorage.clear();
      for (const [cam, list] of Object.entries(kept)) localStorage.setItem(`schedule:${cam}`, JSON.stringify(list));
    } catch (e) {}
  }, kept);
  page.on('pageerror', e => results.push({ name: `JS error at ${when}`, ok: false, detail: e.message }));
  if (heldTimers) await page.evaluateOnNewDocument(() => {
    const realSetTimeout = window.setTimeout;
    window.__held = [];
    window.setTimeout = (fn, ms = 0, ...a) => {
      if (ms < 10000) return realSetTimeout(fn, ms, ...a);
      window.__held.push({ fn, ms, done: false });
      return -1;
    };
    window.__fire = upTo => { for (const t of window.__held) if (!t.done && t.ms <= upTo) { t.done = true; t.fn(); } };
  });
  await page.evaluateOnNewDocument(() => {
    const realNow = Date.now.bind(Date);
    window.__skip = 0;
    Date.now = () => realNow() + window.__skip;
    const realSetInterval = window.setInterval;
    window.setInterval = (fn, ms, ...a) => { window.__tick = fn; return realSetInterval(fn, 1e9, ...a); };
    // Record what the page asks of the screen's orientation (a desktop test browser can't really rotate)
    window.__orient = [];
    if (window.screen && screen.orientation) {
      screen.orientation.lock = (o) => { window.__orient.push(`lock:${o}`); return Promise.resolve(); };
      screen.orientation.unlock = () => { window.__orient.push('unlock'); };
    }
    window.__hidden = false;
    Object.defineProperty(Document.prototype, 'hidden', { get: () => window.__hidden, configurable: true });
    Object.defineProperty(Document.prototype, 'visibilityState', { get: () => window.__hidden ? 'hidden' : 'visible', configurable: true });
  });
  await page.goto(`${PAGE}?now=${when}`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function advance(page, minutes) { await page.evaluate(m => { window.__skip += m * 60000; window.__tick(); }, minutes); }
async function background(page) { await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); }); }
async function foreground(page) { await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); }); }
async function tapWatch(page, id) { await page.click(`#church-${id} .watch`); await sleep(150); }
async function tapCroom(page) { await page.$eval('[data-parish="croomparish"]', b => b.scrollIntoView({ block: 'center' })); await page.click('[data-parish="croomparish"]'); await sleep(150); }
async function tapBack(page) { await page.click('#back'); await sleep(300); }
async function phoneBack(page) { await page.goBack({ timeout: 3000 }).catch(() => null); await sleep(300); }

/** What's on screen right now */
async function state(page) {
  return page.evaluate(() => {
    const vis = el => el && !el.hidden && getComputedStyle(el).display !== 'none';
    const card = id => {
      const el = document.getElementById(`church-${id}`);
      return { live: el.classList.contains('live'), next: el.querySelector('.next').textContent, until: el.querySelector('.until').textContent };
    };
    return {
      screen: vis(document.getElementById('player')) ? 'player' : vis(document.getElementById('home')) ? 'list' : 'nothing',
      backButton: vis(document.getElementById('back')),
      showing: document.querySelector('#player iframe') ? 'page' : document.querySelector('#player video') ? 'video' : document.querySelector('#player .message') ? 'message' : 'none',
      message: document.querySelector('#player .message')?.textContent || '',
      order: [...document.querySelectorAll('.church h2')].map(h => h.textContent).join(' | '),
      bruff: card('bruff'), stjohns: card('stjohns'), stmarys: card('stmarys')
    };
  }).catch(() => ({ screen: 'left the app' }));
}

function check(name, ok, detail = '') { results.push({ name, ok: !!ok, detail }); }
const MON = '2026-11-09';  // Monday: Mass at 10:00 in all three; St John's also 17:45

// ---------- The list ----------
{
  const p = await open(`${MON}T09:49`);
  let s = await state(p);
  check('1a list shows Bruff first, then the two Limerick churches', s.order === "Bruff | St John's Cathedral | St Mary's Church", s.order);
  check('1b 9:49: Bruff says next Mass today at 10, in 11 minutes', s.bruff.next === 'Next Mass: Today at 10 in the morning' && s.bruff.until === "That's in 11 minutes.", JSON.stringify(s.bruff));
  check('1c 9:49: nothing is red yet', !s.bruff.live && !s.stjohns.live && !s.stmarys.live);
  await advance(p, 2);
  s = await state(p);
  check('1d 9:51: all three cards turn red, "starts in 9 minutes"', s.bruff.live && s.stjohns.live && s.stmarys.live && s.bruff.next === 'Mass starts in 9 minutes', JSON.stringify(s.bruff));
  check('1e 9:51: nothing opens by itself', s.screen === 'list', s.screen);
  await advance(p, 20);
  s = await state(p);
  check('1f 10:11: "Mass is on now, it started at 10"', s.bruff.next === 'Mass is on now' && s.bruff.until === 'It started at 10 in the morning.', JSON.stringify(s.bruff));
  await advance(p, 50);
  s = await state(p);
  check('1g 11:01: Mass over, cards back to next Mass', !s.bruff.live && s.bruff.next === 'Next Mass: Wednesday at 10 in the morning' && !s.stjohns.live && s.stjohns.next === 'Next Mass: Today at 5:45 in the evening', `${s.bruff.next} / ${s.stjohns.next}`);
  await p.close();
}
{
  const p = await open(`${MON}T17:40`);
  const s = await state(p);
  check("2  17:40: only St John's is red (5:45 Mass)", s.stjohns.live && s.stjohns.next === 'Mass starts in 5 minutes' && !s.bruff.live && !s.stmarys.live, JSON.stringify(s.stjohns));
  await p.close();
}

// ---------- Watching Bruff ----------
{
  const p = await open(`${MON}T10:05`);
  await tapWatch(p, 'bruff');
  let s = await state(p);
  check("3a tap Watch Mass on Bruff: its video fills the screen with Back button (played directly, not in ChurchCamLive's player)", s.screen === 'player' && (s.showing === 'video' || s.showing === 'message') && s.backButton, JSON.stringify(s));
  const src = await p.evaluate(() => CHURCHES.find(c => c.id === 'bruff').src);
  check("3b ...it is Bruff's own feed", src === 'https://cdn.starsystems.ie/LiveApp/streams/x29PisZgApVSvxdC4220284433047508.m3u8', src);
  await advance(p, 90);
  s = await state(p);
  check('3c Mass ends while watching: video is not taken away', s.screen === 'player');
  await background(p); await foreground(p);
  s = await state(p);
  check('3d switch apps and back: still watching', s.screen === 'player');
  await tapBack(p);
  s = await state(p);
  check('3e on-screen Back: list again, video stopped, cards up to date', s.screen === 'list' && s.showing === 'none' && s.bruff.next === 'Next Mass: Wednesday at 10 in the morning', JSON.stringify(s));
  await phoneBack(p);
  s = await state(p);
  check('3f then phone Back: never re-opens the video', s.screen !== 'player', s.screen);
  await p.close();
}
{
  const p = await open(`${MON}T10:05`);
  await tapWatch(p, 'bruff');
  await phoneBack(p);
  const s = await state(p);
  check("4  phone's Back button while watching: back to the list", s.screen === 'list' && s.showing === 'none', s.screen);
  await p.close();
}
{
  const p = await open(`${MON}T14:00`);
  await tapWatch(p, 'bruff');
  const s = await state(p);
  check('5  Watch Mass works when no Mass is on too (funerals etc.)', s.screen === 'player' && s.showing !== 'none');
  await p.close();
}

// ---------- Watching the Limerick churches, with the real feeds ----------
{
  const p = await open(`${MON}T10:05`, { realFeeds: true });
  await tapWatch(p, 'bruff');
  let v = null, s;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    s = await state(p);
    if (s.showing === 'message') break;
    v = await p.evaluate(() => { const v = document.querySelector('#player video'); return v ? { t: v.currentTime, paused: v.paused, muted: v.muted } : null; });
    if (v && v.t > 1) break;
  }
  if (s.showing === 'message') check("6f Bruff's feed (camera off now): plain message", /Bruff isn't showing anything at the moment/.test(s.message), s.message);
  else check("6f Bruff's own feed plays by itself, with sound, from one tap", v && v.t > 1 && !v.paused && !v.muted, JSON.stringify(v));
  await p.close();
}
{
  const p = await open(`${MON}T10:05`, { realFeeds: true });
  await tapWatch(p, 'stjohns');
  let s = await state(p);
  check("6a tap Watch Mass on St John's: video player fills the screen with Back button", s.screen === 'player' && (s.showing === 'video' || s.showing === 'message') && s.backButton, JSON.stringify(s));
  // Give the real feed time to start
  let v = null;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    v = await p.evaluate(() => { const v = document.querySelector('#player video'); return v ? { t: v.currentTime, ready: v.readyState, paused: v.paused, muted: v.muted, w: v.videoWidth } : null; });
    if (v && v.t > 1) break;
  }
  s = await state(p);
  if (s.showing === 'message') check("6b St John's feed: off air message shown", true, s.message);
  else check("6b St John's feed plays by itself, with sound", v && v.t > 1 && !v.paused && !v.muted, JSON.stringify(v));
  await tapBack(p);
  s = await state(p);
  check('6c Back: list again, feed stopped', s.screen === 'list' && s.showing === 'none');
  // Straight into another church
  await tapWatch(p, 'stmarys');
  for (let i = 0; i < 15 && (s = await state(p)).showing === 'video'; i++) {
    const t = await p.evaluate(() => document.querySelector('#player video')?.currentTime || 0);
    if (t > 1) break;
    await sleep(1000);
  }
  s = await state(p);
  if (s.showing === 'message') check("6d St Mary's (not on air now): plain message (its Mass is due, so: may start shortly)", /St Mary's Church isn't showing anything at the moment\.It may start in a minute or two/.test(s.message), s.message);
  else check("6d St Mary's feed is on and plays", s.showing === 'video', s.showing);
  await phoneBack(p);
  s = await state(p);
  check('6e phone Back from the message: list again', s.screen === 'list', s.screen);
  await p.close();
}

// ---------- Around the week (Bruff card) ----------
{
  const cases = [
    ['2026-11-10T09:55', false, 'Next Mass: Tomorrow at 10 in the morning', '7a Tuesday 9:55 (no Bruff Mass)'],
    ['2026-11-11T11:20', false, 'Next Mass: Friday at 10 in the morning', '7b Wednesday 11:20 (skips Thursday)'],
    ['2026-11-14T17:49', false, 'Next Mass: Today at 6 in the evening', '7c Saturday 17:49'],
    ['2026-11-14T17:51', true, 'Mass starts in 9 minutes', '7d Saturday 17:51'],
    ['2026-11-14T19:30', false, 'Next Mass: Tomorrow at 11 in the morning', '7e Saturday 19:30'],
    ['2026-11-15T11:30', true, 'Mass is on now', '7f Sunday 11:30'],
    ['2026-11-15T12:30', false, 'Next Mass: Tomorrow at 10 in the morning', '7g Sunday 12:30 (wraps to Monday)'],
    ['2027-03-28T10:52', true, 'Mass starts in 8 minutes', '7h Sunday after clocks go forward'],
    ['2027-10-31T10:52', true, 'Mass starts in 8 minutes', '7i Sunday after clocks go back']
  ];
  for (const [t, live, next, name] of cases) {
    const p = await open(t);
    const s = await state(p);
    check(name, s.bruff.live === live && s.bruff.next === next, JSON.stringify(s.bruff));
    await p.close();
  }
}
{
  const p = await open('2026-11-08T21:00');  // Sunday night, left open
  await advance(p, 4 * 60);
  let s = await state(p);
  check('8a left open overnight: 01:00 Monday says Today', s.bruff.next === 'Next Mass: Today at 10 in the morning', s.bruff.next);
  await advance(p, 8 * 60 + 51);
  s = await state(p);
  check('8b ...09:51 the card has turned red, nothing opened by itself', s.bruff.live && s.screen === 'list');
  await p.close();
}

// ---------- More churches ----------
{
  const p = await open(`${MON}T14:00`);
  const info = await p.evaluate(() => ({
    isFold: document.getElementById('others').tagName === 'DETAILS' || !!document.querySelector('#others details'),
    churches: [...document.querySelectorAll('#church-list button')].filter(b => b.getBoundingClientRect().height > 0).length,
    links: [...document.querySelectorAll('#others a')].map(a => a.target)
  }));
  check('9a one big list: nothing to unfold, all 76 church buttons showing; the one ChurchServices link opens a new tab', !info.isFold && info.churches === 76 && info.links.join() === '_blank', JSON.stringify(info));
  const counties = await p.evaluate(() => [...document.querySelectorAll('#church-list .county h3')].map(h => h.textContent));
  const rest = counties.slice(1);
  check('9b ...a heading per county (18): Limerick first, then A to Z', counties.length === 18 && counties[0] === 'Limerick' && rest.join() === [...rest].sort().join() && rest.at(-1) === 'Wicklow', counties.join());
  check('9b2 ...Bruff is not in the list (it is on the front screen)', await p.$('[data-parish*="bruff"]') === null);
  const wex = await p.$$eval('[data-county="Wexford"] button', bs => bs.length);
  check('9b3 ...each county lists its churches', wex === 9, wex);
  await p.$eval('[data-parish="gorey-church"]', b => b.scrollIntoView({ block: 'center' }));
  await p.click('[data-parish="gorey-church"]');
  await sleep(200);
  const gorey = await p.$eval('#player iframe', f => f.src).catch(() => '');
  check('9b4 a church in another county opens in the same player, one tap', /id=hFHK0RZQLPqVSN0I1715077642458&slug=gorey-church$/.test(gorey), gorey);
  await tapBack(p);

  // Scroll down to a church near the bottom, open it, come back
  await p.$eval('[data-parish="nicker-parish"]', b => b.scrollIntoView({ block: 'center' }));
  const before = await p.evaluate(() => Math.round(window.scrollY));
  await p.click('[data-parish="nicker-parish"]');
  await sleep(200);
  let s = await state(p);
  const src = await p.$eval('#player iframe', f => f.src).catch(() => '');
  check('9c tapping a church opens it here, full screen, like Bruff', s.screen === 'player' && s.showing === 'page' && s.backButton, JSON.stringify(s));
  check("9d ...with that church's ChurchCamLive player", /live-stream-wss\/index\.html\?id=279628125100520621118750&slug=nicker-parish$/.test(src), src);
  const sign = await p.$eval('#tap-sign', el => el.textContent).catch(() => null);
  check('9e ...and a sign saying the play button shows when Mass is on', /When Mass is on, a play button\s*shows here/.test(sign || ''), sign);
  const bar = await p.$eval('#player iframe', f => f.getBoundingClientRect().top);
  check("9f ...ChurchCamLive's menu bar out of sight, as on Bruff", bar === -57, `iframe top ${bar}`);
  await tapBack(p);
  s = await state(p);
  const after = await p.evaluate(() => ({ y: Math.round(window.scrollY) }));
  check('9g Back: the list again, at the same place', s.screen === 'list' && Math.abs(after.y - before) <= 2, `${JSON.stringify(after)} before ${before}`);
  await p.click('[data-parish="limerickstmarys"]');
  await sleep(200);
  const service = await p.$eval('#tap-sign', el => el.textContent).catch(() => null);
  check("9h Saint Mary's Cathedral (Church of Ireland) says service, not Mass", /When a service is on/.test(service || ''), service);
  await phoneBack(p);
  s = await state(p);
  check("9i phone's Back from a church in the list: back to the list", s.screen === 'list', s.screen);
  await p.close();
}

// ---------- Fills the screen either way up ----------
for (const [name, size] of [['upright', { width: 412, height: 860 }], ['on its side', { width: 860, height: 412 }]]) {
  for (const id of ['bruff', 'stjohns']) {
    const p = await open(`${MON}T10:05`, { size });
    await tapWatch(p, id);
    const box = await p.$eval('#player iframe, #player video, #player .message', f => { const r = f.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
    const bar = 0;
    check(`10 ${id} fills the screen, phone ${name}`, box[0] === 0 && box[1] === -bar && box[2] === size.width && box[3] === size.height + bar, box.join(','));
    await p.close();
  }
}

// ---------- Full screen (Android / computer) ----------
for (const id of ['bruff', 'stjohns']) {
  const p = await open(`${MON}T10:05`, { realFeeds: id === 'stjohns' });
  await tapWatch(p, id);
  await sleep(500);
  const fs = await p.evaluate(() => document.fullscreenElement?.id || null);
  check(`11a ${id}: tapping Watch Mass goes full screen`, fs === 'player', `full screen element: ${fs}`);
  const turned = await p.evaluate(() => window.__orient.join(','));
  check(`11d ${id}: ...and turns the picture sideways`, turned === 'lock:landscape', turned);
  await tapBack(p);
  await sleep(300);
  const released = await p.evaluate(() => window.__orient.join(','));
  check(`11e ${id}: Back lets the phone turn upright again`, released === 'lock:landscape,unlock', released);
  const after = await p.evaluate(() => ({ fs: document.fullscreenElement?.id || null }));
  const s = await state(p);
  check(`11b ${id}: Back leaves full screen and shows the list`, after.fs === null && s.screen === 'list', `${after.fs} / ${s.screen}`);
  await p.close();
}
{ // She swipes out of full screen herself: still watching, Back still there
  const p = await open(`${MON}T10:05`);
  await tapWatch(p, 'bruff');
  await sleep(500);
  await p.evaluate(() => document.exitFullscreen());
  await sleep(300);
  const s = await state(p);
  check('11c leaving full screen with the phone: still watching, Back button there', s.screen === 'player' && s.backButton, JSON.stringify(s));
  await p.close();
}

// ---------- "Tap the play button" sign on churches in ChurchCamLive's player (Croom) ----------
for (const [name, size] of [['upright', { width: 412, height: 860 }], ['on its side', { width: 860, height: 412 }], ['small, on its side', { width: 760, height: 360 }]]) {
  const p = await open(`${MON}T10:05`, { size });
  await tapCroom(p);
  // The play button: middle of a 16:9 picture as wide as the screen, starting at the top; about 90 x 50 px
  const play = { x: size.width / 2, y: Math.min(size.width * 9 / 32, size.height - 40), halfW: 45, halfH: 25 };
  const sign = await p.evaluate((play) => {
    const s = document.getElementById('tap-sign');
    if (!s) return null;
    const r = s.getBoundingClientRect();
    const hit = document.elementFromPoint(play.x, play.y);
    const overlaps = !(r.right < play.x - play.halfW || r.left > play.x + play.halfW || r.bottom < play.y - play.halfH || r.top > play.y + play.halfH);
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, text: s.textContent, overlaps, playTapGoesTo: hit && hit.tagName, side: s.classList.contains('beside') };
  }, play);
  check(`12a Croom (${name}): sign says when Mass is on, tap the play button`, sign && /a play button shows here\. Tap it/.test(sign.text), JSON.stringify(sign));
  check(`12b Croom (${name}): sign is fully on screen and doesn't cover the play button`, sign && !sign.overlaps && sign.top >= 0 && sign.bottom <= size.height && sign.left >= 0 && sign.right <= size.width, JSON.stringify(sign));
  check(`12c Croom (${name}): a tap on the play button reaches the player`, sign && sign.playTapGoesTo === 'IFRAME', sign && sign.playTapGoesTo);
  const bar = await p.$eval('#player iframe', f => f.getBoundingClientRect().top);
  check(`12g Croom (${name}): ChurchCamLive's menu bar is out of sight`, bar === -57, `iframe top ${bar}`);
  await p.mouse.click(play.x, play.y);
  await sleep(300);
  const after = await p.evaluate(() => !!document.getElementById('tap-sign'));
  check(`12d Croom (${name}): sign goes once she taps the picture`, after === false, `still there: ${after}`);
  await p.close();
}
// After 10 seconds the sign shrinks to just the arrow, right under the play button (between the two columns of
// Mass times on the picture); after 2 minutes it goes
for (const [name, size] of [['upright', { width: 412, height: 860 }], ['on its side', { width: 860, height: 412 }], ['small, on its side', { width: 760, height: 360 }]]) {
  for (const [who, how] of [['Croom', tapCroom]]) {
    const p = await open(`${MON}T10:05`, { size, heldTimers: true });
    await how(p);
    await sleep(100);
    const look = () => p.evaluate(() => {
      const s = document.getElementById('tap-sign');
      if (!s) return null;
      const r = s.getBoundingClientRect(), t = s.querySelector('p').getBoundingClientRect();
      return { compact: s.classList.contains('compact'), textShown: t.width > 0, width: Math.round(r.width), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) };
    });
    await p.evaluate(() => window.__fire(9999));   // just before 10 seconds: the full sign
    const first = await look();
    await p.evaluate(() => window.__fire(10000));
    await sleep(50);
    const later = await look();
    const play = { x: size.width / 2, y: Math.min(size.width * 9 / 32, size.height - 40), halfW: 45, halfH: 25 };
    const centre = later && (later.left + later.right) / 2;
    check(`12i ${who} (${name}): after 10 seconds the sign shrinks to just the arrow`, first && !first.compact && first.textShown && later && later.compact && !later.textShown && later.width <= 50, `${JSON.stringify(first)} -> ${JSON.stringify(later)}`);
    // Straight under the button, no wider than it: the Mass times either side stay clear
    check(`12j ${who} (${name}): ...right under the play button, no wider than it, on screen`, later && Math.abs(centre - play.x) <= 2 && later.top >= play.y + play.halfH - 2 && later.width <= play.halfW * 2 && later.bottom <= size.height, JSON.stringify(later));
    await p.evaluate(() => window.__fire(119999));
    const stillThere = (await look()) !== null;
    await p.evaluate(() => window.__fire(120000));
    check(`12k ${who} (${name}): after 2 minutes it's gone (not before)`, stillThere && (await look()) === null, `there at 1:59: ${stillThere}`);
    await p.close();
  }
}

// The longer sign on the other churches must fit too, including beside the play button on a phone on its side
for (const [name, size] of [['upright', { width: 412, height: 860 }], ['on its side', { width: 860, height: 412 }], ['small, on its side', { width: 760, height: 360 }]]) {
  const p = await open(`${MON}T10:05`, { size });
  await p.$eval('[data-parish="croomparish"]', b => b.scrollIntoView({ block: 'center' }));
  await p.click('[data-parish="croomparish"]');
  await sleep(200);
  const play = { x: size.width / 2, y: Math.min(size.width * 9 / 32, size.height - 40), halfW: 45, halfH: 25 };
  const sign = await p.evaluate((play) => {
    const s = document.getElementById('tap-sign');
    if (!s) return null;
    const r = s.getBoundingClientRect();
    const overlaps = !(r.right < play.x - play.halfW || r.left > play.x + play.halfW || r.bottom < play.y - play.halfH || r.top > play.y + play.halfH);
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, overlaps };
  }, play);
  check(`12h Croom (${name}): the longer sign is fully on screen and doesn't cover the play button`, sign && !sign.overlaps && sign.top >= 0 && sign.bottom <= size.height && sign.left >= 0 && sign.right <= size.width, JSON.stringify(sign));
  await p.close();
}
{
  const p = await open(`${MON}T10:05`);
  await tapCroom(p);
  await tapBack(p);
  await tapWatch(p, 'stjohns');
  const s = await p.evaluate(() => !!document.getElementById('tap-sign'));
  check("12e no sign on St John's (it plays by itself), even after watching Croom", s === false);
  await tapBack(p);
  await tapWatch(p, 'bruff');
  const bruff = await p.evaluate(() => !!document.getElementById('tap-sign'));
  check('12l no sign on Bruff either: it plays by itself now', bruff === false);
  await tapBack(p);
  await tapCroom(p);
  const again = await p.evaluate(() => document.querySelectorAll('#tap-sign').length);
  check('12f the sign comes back (once) the next time she opens Croom', again === 1, `${again} signs`);
  await p.close();
}

// ---------- Mass times from ChurchCamLive's schedules ----------
const BRUFF_CAM = 'x29PisZgApVSvxdC4220284433047508';
const CROOM_CAM = '290244756760824497677453';
const entry = (first_start, first_end, recurring_rule = null, schedule_name = null, more = {}) =>
  ({ first_start, first_end, recurring_rule, schedule_name, is_recurring: recurring_rule ? 1 : 0, is_visible: 1, repeat_until: null, ...more });
const BRUFF_SCHEDULE = [
  entry('2026-04-20 10:00:00', '2026-04-20 11:00:00', 'FREQ=WEEKLY;BYDAY=MO,WE,FR', 'Weekly Mass'),
  entry('2026-04-20 18:00:00', '2026-04-20 19:00:00', 'FREQ=WEEKLY;BYDAY=SA'),
  entry('2026-04-20 11:00:00', '2026-04-20 12:00:00', 'FREQ=WEEKLY;BYDAY=SU'),
  entry('2026-12-22 11:45:00', '2026-12-22 13:30:00', null, 'funeral '),
  entry('2026-12-24 21:00:00', '2026-12-24 22:00:00', null, 'Christmas Eve Mass'),
  entry('2026-12-21 15:00:00', '2026-12-21 16:00:00', null, 'Mass', { is_visible: 0 })   // hidden by the parish
];
const CROOM_SCHEDULE = [
  entry('2026-01-28 10:00:00', '2026-01-28 12:00:00', 'FREQ=WEEKLY;BYDAY=MO,WE,FR'),
  entry('2026-01-28 18:00:00', '2026-01-28 20:00:00', 'FREQ=WEEKLY;BYDAY=SA'),
  entry('2026-01-28 11:00:00', '2026-01-28 13:00:00', 'FREQ=WEEKLY;BYDAY=SU', '& Holy Days')
];
const FEEDS = { [BRUFF_CAM]: BRUFF_SCHEDULE, [CROOM_CAM]: CROOM_SCHEDULE };
const listWhen = (p, id) => p.$eval(`[data-parish="${id}"]`, b => ({ when: b.querySelector('.when').hidden ? '' : b.querySelector('.when').textContent, live: b.classList.contains('live') }));
{
  // Monday 21 December, 2 in the afternoon
  const p = await open('2026-12-21T14:00', { schedules: FEEDS });
  await sleep(400);
  const s = await state(p);
  check('13a Bruff card: next is the funeral the parish added, by its name', s.bruff.next === 'Next: Funeral, Tomorrow at 11:45 in the morning' && !s.bruff.live, JSON.stringify(s.bruff));
  const hours = await p.$eval('#church-bruff .hours', el => el.textContent);
  check("13b ...its weekly times written out from the schedule, as before", hours === 'Monday, Wednesday and Friday: 10 in the morning. Saturday: 6 in the evening. Sunday: 11 in the morning.', hours);
  const croom = await listWhen(p, 'croomparish');
  check('13c a church in the list shows its next Mass', croom.when === 'Next Mass: Wednesday at 10 in the morning' && !croom.live, JSON.stringify(croom));
  const none = await listWhen(p, 'ballybricken');
  check('13d ...one with no schedule shows no line at all', none.when === '', JSON.stringify(none));
  const stjohns = s.stjohns.next;
  check("13e St John's (not on ChurchCamLive) still uses the times typed in", stjohns === 'Next Mass: Today at 5:45 in the evening', stjohns);

  // Open Croom while nothing's on: the next Mass shows along the bottom
  await p.$eval('[data-parish="croomparish"]', b => b.scrollIntoView({ block: 'center' }));
  await p.click('[data-parish="croomparish"]');
  await sleep(200);
  const banner = await p.$eval('#next-banner', el => {
    const r = el.getBoundingClientRect();
    return { text: el.textContent, bottom: Math.round(innerHeight - r.bottom), inside: r.left >= 0 && r.right <= innerWidth };
  }).catch(() => null);
  check('13f in the player: "Next Mass" along the bottom when nothing is on', banner && banner.text === 'Next Mass: Wednesday at 10 in the morning.' && banner.inside && banner.bottom >= 10, JSON.stringify(banner));
  await tapBack(p);
  await p.close();
}
{
  // Christmas Eve, 5 to 9: the Christmas Eve Mass is about to start in Bruff
  const p = await open('2026-12-24T20:55', { schedules: FEEDS });
  await sleep(400);
  const s = await state(p);
  check('13g Bruff card goes red for a Christmas Mass the parish added', s.bruff.live && s.bruff.next === 'Christmas Eve Mass starts in 5 minutes', JSON.stringify(s.bruff));
  await p.close();
}
{
  // Wednesday 23 December, half past 10: Croom's Mass is on
  const p = await open('2026-12-23T10:30', { schedules: FEEDS });
  await sleep(400);
  const croom = await listWhen(p, 'croomparish');
  check('13h a church in the list goes red while Mass is on there', croom.live && croom.when === 'Mass is on now', JSON.stringify(croom));
  await p.$eval('[data-parish="croomparish"]', b => b.scrollIntoView({ block: 'center' }));
  await p.click('[data-parish="croomparish"]');
  await sleep(200);
  const banner = await p.$('#next-banner');
  check('13i ...and opening it shows no "next Mass" line (it is on now)', banner === null);
  await p.close();
}
{
  // No signal, but the schedule was kept from an earlier visit
  const p = await open('2026-12-21T14:00', { kept: { [CROOM_CAM]: CROOM_SCHEDULE } });
  await sleep(400);
  const croom = await listWhen(p, 'croomparish');
  check('13j no signal: times still show from the copy kept on the phone', croom.when === 'Next Mass: Wednesday at 10 in the morning', JSON.stringify(croom));
  const s = await state(p);
  check('13k no signal and nothing kept: Bruff falls back to the times typed in', s.bruff.next === 'Next Mass: Wednesday at 10 in the morning', JSON.stringify(s.bruff));
  await p.close();
}
{
  // The schedule reader on its own, with the other kinds of entry parishes use
  const p = await open('2026-12-21T14:00');
  const r = await p.evaluate(() => {
    const e = (first_start, first_end, recurring_rule, more = {}) => ({ first_start, first_end, recurring_rule, schedule_name: '', is_recurring: recurring_rule === null ? 0 : 1, is_visible: 1, repeat_until: null, ...more });
    const now = irishNow(clock());
    const times = list => scheduleEvents(list, now).map(x => new Date(x.start * 60000).toISOString().slice(0, 16)).sort();
    return {
      run: weeklyHours([e('2026-01-05 10:00:00', '2026-01-05 10:45:00', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'), e('2026-01-05 19:30:00', '2026-01-05 20:15:00', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')], now),
      ended: weeklyHours([e('2026-01-05 10:00:00', '2026-01-05 10:45:00', 'FREQ=WEEKLY;BYDAY=SU', { repeat_until: '2026-06-01 23:59:59' })], now),
      yearly: times([e('2025-12-23 19:30:00', '2025-12-23 21:00:00', 'FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=23')]),
      daily: times([e('2026-12-20 19:30:00', '2026-12-20 20:30:00', '', { repeat_until: '2026-12-23 23:59:59' })]),
      fortnight: times([e('2026-12-07 09:00:00', '2026-12-07 09:30:00', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO')])
    };
  });
  check('13l weekly times Monday to Friday are said as "Monday to Friday"', r.run === 'Monday to Friday: 10 in the morning and 7:30 in the evening.', r.run);
  check('13m a weekly Mass that has ended is left out', r.ended === '', r.ended);
  check('13n a Mass every 23 December', r.yearly.join() === '2026-12-23T19:30', r.yearly.join());
  check('13o a Mass every day until a date', r.daily.join() === '2026-12-20T19:30,2026-12-21T19:30,2026-12-22T19:30,2026-12-23T19:30', r.daily.join());
  check('13p a Mass every second Monday', r.fortnight.join() === '2026-12-21T09:00', r.fortnight.join());
  await p.close();
}

// ---------- Today's church: a fourth card that changes every day ----------
{
  const DOON_CAM = '596899265917699648735053';
  const DOON_SCHEDULE = [entry('2026-01-05 19:30:00', '2026-01-05 20:30:00', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU')];
  const feeds = { ...FEEDS, [DOON_CAM]: DOON_SCHEDULE };
  const today = p => p.evaluate(() => {
    const el = document.getElementById('church-today');
    return el && { name: el.querySelector('h2').textContent, where: el.querySelector('.where').textContent, next: el.querySelector('.next').textContent,
      hours: el.querySelector('.hours').textContent, order: [...document.querySelectorAll('.church h2')].map(h => h.textContent).join(' | ') };
  });

  // Tuesday 22 December: only Doon has a Mass today (Croom's are Monday, Wednesday, Friday...)
  let p = await open('2026-12-22T09:00', { schedules: feeds });
  await sleep(500);
  let t = await today(p);
  check("14a a fourth card under St Mary's: today's church, one with a Mass today", t && t.order === "Bruff | St John's Cathedral | St Mary's Church | Doon" && t.where === "Today's church, from County Limerick", JSON.stringify(t));
  check('14b ...shown the same way as Bruff: next Mass and its weekly times', t && t.next === 'Next Mass: Today at 7:30 in the evening' && t.hours === 'Every day: 7:30 in the evening.', JSON.stringify(t));
  await p.click('#church-today .watch');
  await sleep(200);
  const src = await p.$eval('#player iframe', f => f.src).catch(() => '');
  check("14c ...and Watch Mass opens that church's stream", /id=596899265917699648735053&slug=doon-parish-live-stream$/.test(src), src);
  await tapBack(p);

  // Next day (Wednesday): Croom and Doon both have Mass, and it moves on from Doon to the next one along
  await advance(p, 24 * 60);
  t = await today(p);
  const wed = t && t.name;
  check('14d the next day it changes to another church', wed && wed !== 'Doon', JSON.stringify(t));
  await advance(p, 24 * 60);   // Thursday: only Doon again
  t = await today(p);
  check('14e ...and again the day after', t && t.name === 'Doon', JSON.stringify(t));
  await p.close();

  // Nothing from ChurchCamLive (no signal, nothing kept): just the three cards, as before
  p = await open('2026-12-22T09:00');
  await sleep(300);
  t = await today(p);
  check("14f no schedules: no fourth card", t === null, JSON.stringify(t));
  await p.close();

  // Opened twice on the same day: the same church both times
  p = await open('2026-12-23T09:00', { schedules: feeds });
  await sleep(500);
  const first = (await today(p)).name;
  await p.reload({ waitUntil: 'domcontentloaded' });
  await sleep(500);
  const second = (await today(p)).name;
  check('14g opened again the same day: the same church', first === second, `${first} then ${second}`);
  await p.close();

  // Wednesday half past 12: Croom's 10 o'clock Mass (on till 12) is over, Doon's 7:30 is still to come, so Doon
  p = await open('2026-12-23T12:30', { schedules: feeds });
  await sleep(500);
  t = await today(p);
  check('14h it picks a church whose Mass today is still to come', t && t.name === 'Doon', JSON.stringify(t));
  await p.close();
}

await browser.close();
const width = Math.max(...results.map(r => r.name.length));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok && !/off air|plain message/.test(r.name) ? '' : r.detail}`);
console.log(`\n${results.filter(r => r.ok).length}/${results.length} passed`);
