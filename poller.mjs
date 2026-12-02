// Kits Archive poller: runs on GitHub Actions cron, sends FCM pushes.
// Env: FCM_SERVICE_ACCOUNT (service account JSON). No dependencies (Node 20).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createSign } from 'node:crypto';

const FEED = 'https://www.dlskitsarchive.com/feeds/posts/default?alt=json&max-results=30';
const MSG = JSON.parse(readFileSync('messages.json', 'utf8'));
const STATE_FILE = 'state.json';
const DRY = process.env.DRY_RUN === '1';
const MAX_PER_DAY = 3;
const QUIET_FROM = 22 * 60;   // 22:00 local
const QUIET_TO = 9 * 60;      // 09:00 local
const DAILY_AT = 19 * 60 + 30; // 19:30 local
const DAILY_WINDOW = 90;      // minutes after 19:30 in which a late cron run may still send
const FORCE_BUCKETS = (process.env.FORCE_BUCKETS || '').split(',').filter(Boolean); // test only

const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { seen: [], init: false, buckets: {} };

function b64u(b) { return Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + claim + '.' + b64u(sig) });
  const j = await r.json();
  if (!j.access_token) throw new Error('token: ' + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}

let SA = null, TOKEN = null;
async function send(topic, title, body) {
  if (DRY) { console.log('DRY send', topic, title, '|', body); return true; }
  if (!TOKEN) { SA = JSON.parse(process.env.FCM_SERVICE_ACCOUNT); TOKEN = await accessToken(SA); }
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${SA.project_id}/messages:send`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { topic, notification: { title, body } } }),
  });
  if (!r.ok) { console.log('FCM error', topic, r.status, (await r.text()).slice(0, 200)); return false; }
  return true;
}

function fill(s, v) { return s.replace(/\{(\w+)\}/g, (_, k) => (v[k] ?? '')); }

// Every UTC offset with a time zone in use, in minutes (15-min steps), as in the app's topic names.
function allOffsets() {
  const o = [];
  for (let m = -720; m <= 840; m += 15) o.push(m);
  return o;
}
const suffix = (off) => (off >= 0 ? 'p' : 'n') + Math.abs(off);

async function main() {
  const r = await fetch(FEED);
  if (!r.ok) throw new Error('feed ' + r.status);
  const j = await r.json();
  const posts = (j.feed.entry || []).map((e) => ({
    id: e.id.$t,
    title: e.title.$t.replace(/\s+/g, ' ').trim(),
    published: e.published.$t,
  }));
  const ids = posts.map((p) => p.id);
  const nowMs = Date.now();

  // First run: just learn what exists, never push the backlog.
  if (!state.init) {
    state.seen = ids;
    state.init = true;
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
    console.log('initialised with', ids.length, 'posts');
    return;
  }

  const fresh = posts.filter((p) => !state.seen.includes(p.id));
  // Pending new posts are kept until each time zone bucket has been notified in its allowed hours.
  state.pending = state.pending || [];
  for (const p of fresh) state.pending.push({ id: p.id, title: p.title, t: nowMs });
  state.pending = state.pending.filter((p) => nowMs - p.t < 48 * 3600 * 1000);
  state.seen = [...new Set([...ids, ...state.seen])].slice(0, 200);

  const buckets = FORCE_BUCKETS.length ? FORCE_BUCKETS.map(Number) : allOffsets();
  for (const off of buckets) {
    const local = new Date(nowMs + off * 60000);
    const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
    const day = local.toISOString().slice(0, 10);
    const key = suffix(off);
    const b = (state.buckets[key] = state.buckets[key] || { day, count: 0, newSentT: 0, dailyDay: '' });
    if (b.day !== day) { b.day = day; b.count = 0; }
    const quiet = mins >= QUIET_FROM || mins < QUIET_TO;

    // 1) batched new-kit push
    const due = state.pending.filter((p) => p.t > b.newSentT);
    if (due.length && !quiet && b.count < MAX_PER_DAY) {
      const v = { n: due.length, title: due[0].title, first: due[0].title, more: due.length - 1 };
      const m = due.length === 1 ? MSG.newOne : MSG.newMany;
      if (await send('new_' + key, fill(m.title, v), fill(m.body, v))) {
        b.newSentT = Math.max(...due.map((p) => p.t));
        b.count += 1;
      }
    } else if (due.length && quiet) {
      // wait for the morning
    }

    // 2) daily 19:30 local push (late cron runs allowed within the window)
    if (b.dailyDay !== day && mins >= DAILY_AT && mins < DAILY_AT + DAILY_WINDOW && b.count < MAX_PER_DAY) {
      const pick = posts[Math.floor(Math.random() * posts.length)];
      const idx = (Math.floor(nowMs / 86400000) + Math.abs(off)) % MSG.daily.length;
      const m = MSG.daily[idx];
      if (await send('daily_' + key, fill(m.title, { pick: pick.title }), fill(m.body, { pick: pick.title }))) {
        b.dailyDay = day;
        b.count += 1;
      }
    }
  }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  console.log('done; fresh posts:', fresh.length);
}

main().catch((e) => { console.error(e); process.exit(1); });
