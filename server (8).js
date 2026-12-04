// ============================================================
// INNER CHAMPION ACADEMY — BACKEND v2
// Student portal + Admin dashboard + password reset + email
//
// Drop-in replacement for the original backend: implements the
// exact API the student portal already calls, plus /api/admin/*.
//
// ENV VARS (set in Railway → service → Variables):
//   JWT_SECRET       required — any long random string
//   ADMIN_EMAIL      required — your admin login email
//   ADMIN_PASSWORD   required — your admin login password
//   DATA_DIR         optional — default ./data (attach a Railway
//                    Volume mounted at /data and set DATA_DIR=/data
//                    so accounts survive redeploys!)
//   RESEND_API_KEY   optional — enables real emails via resend.com
//   FROM_EMAIL       optional — e.g. "ICA <coach@yourdomain.com>"
//   REPLY_TO         optional — where parent replies land (default: kolina@...)
//   PORTAL_URL       optional — used in reset-password emails
//   ZOOM_ACCOUNT_ID / ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET
//                    optional, NOT YET WIRED — see "ZOOM" section below.
//                    Until a real Zoom Server-to-Server app is connected,
//                    Coach pastes Zoom links by hand on each calendar event.
//
// v3 (CRM update): calendar events, RSVP confirm/decline, bulletin read
// receipts + delete, message edit/delete/archive, conversation folders.
// Same single-file JSON storage — redeploy this file to Railway.
// ============================================================

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const JWT_SECRET = process.env.JWT_SECRET || 'change-me';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'ica-data.json');
const PORTAL_URL = process.env.PORTAL_URL || '';

// ─── STORAGE (single JSON file; attach a Railway volume for persistence) ──
let db = { users: {}, resets: {}, notifications: [], orgs: {} };
function loadDB() {
  try {
    if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) { console.error('DB load failed:', e.message); }
  db.users = db.users || {}; db.resets = db.resets || {}; db.notifications = db.notifications || [];
  // CRM additions (v3) — every older data file upgrades in place, nothing is lost.
  //   db.calendarEvents  — null until Coach creates/imports the first event (the portal
  //                        keeps using the old weekly schedule until then)
  //   db.globalBulletin  — each note gains an id + readBy {email: ts} for read receipts
  //   db.msgMeta         — admin-only thread organisation: archived threads + folders
  if (!('calendarEvents' in db)) db.calendarEvents = null;
  db.globalBulletin = (db.globalBulletin || []).map(n => Object.assign({ id: newId('b'), readBy: {} }, n, { readBy: n.readBy || {} }));
  db.msgMeta = db.msgMeta || {};
  db.msgMeta.archived = db.msgMeta.archived || {};
  db.msgMeta.folders = db.msgMeta.folders || [];
  // ─── ONE SHARED SEASON DAY (v4) ───────────────────────────────────────
  // The whole Academy moves together: every champion is on the same day
  // number, counted from this single date. Coach can change it from the
  // admin dashboard (PUT /api/admin/config). Each student's own
  // `user.startDate` is left untouched — it stays in the data as history.
  db.portalConfig = db.portalConfig || {};
  if (!isSeasonDate(db.portalConfig.seasonStart)) db.portalConfig.seasonStart = DEFAULT_SEASON_START;
  // ─── ORGANIZATIONS (v5) ───────────────────────────────────────────────
  // Each athlete belongs to exactly one organization, and EACH ORGANIZATION
  // runs its own 62-day season from its own start date. One school can start
  // in September and another in October — nobody is dragged onto someone
  // else's clock any more. db.portalConfig.seasonStart stays in the payload
  // for older portals, but the per-org date is what actually counts.
  db.orgs = (db.orgs && typeof db.orgs === 'object') ? db.orgs : {};
  // Upgrading an existing data file: every seeded org inherits the season
  // start that was already live, so no champion's day number moves today.
  const inherited = isSeasonDate(db.portalConfig.seasonStart) ? db.portalConfig.seasonStart : DEFAULT_SEASON_START;
  for (const s of SEED_ORGS) {
    if (!db.orgs[s.id]) db.orgs[s.id] = {
      id: s.id, name: s.name, location: cleanOrgLocation(s.location),
      types: normalizeOrgTypes(s.types).types,
      seasonStart: inherited, seasonDays: SEASON_DAYS, active: true, createdAt: new Date().toISOString()
    };
  }
  // ─── WHERE IT MEETS + WHAT KIND OF PROGRAM IT IS (v6) ─────────────────
  // Two new fields on every organization: `location` (free text) and `types`
  // (a SET of community / classes / competitive). The fill below is ONE-TIME
  // and keyed on the field being ABSENT: once the field exists — even as ''
  // or [] because Coach cleared it — boot never touches it again. A season
  // start, a name and a type Coach has set are never overwritten, and no
  // organization is ever deleted here.
  for (const id of Object.keys(db.orgs)) {
    const o = db.orgs[id] || {};
    const seed = SEED_ORG_BY_ID[id] || {};
    const next = {
      id,
      name: String(o.name || id).slice(0, 80),
      location: ('location' in o) ? cleanOrgLocation(o.location)
              : (typeof seed.location === 'string' ? cleanOrgLocation(seed.location) : ''),
      types: ('types' in o) ? normalizeOrgTypes(o.types).types
           : (seed.types ? normalizeOrgTypes(seed.types).types : []),
      seasonStart: isSeasonDate(o.seasonStart) ? o.seasonStart : '',
      seasonDays: Number(o.seasonDays) > 0 ? Number(o.seasonDays) : SEASON_DAYS,
      defaultLevel: [1,2,3].includes(Number(o.defaultLevel)) ? Number(o.defaultLevel) : 1,
      active: o.active !== false,
      createdAt: o.createdAt || new Date().toISOString()
    };
    db.orgs[id] = next;
  }
  if (typeof db.defaultOrgId !== 'string' || !db.orgs[db.defaultOrgId]) db.defaultOrgId = DEFAULT_ORG_ID;
  // Squarespace → org routing, and the replay guard for order ids
  db.signupOrgMap = (db.signupOrgMap && typeof db.signupOrgMap === 'object') ? db.signupOrgMap : {};
  db.seenOrders = Array.isArray(db.seenOrders) ? db.seenOrders : [];
  bootAcademy(db);
  bootSeasons(db);
  bootBingo(db);
}

// ─── SEASON DAY HELPERS ───────────────────────────────────────────────────
// 2026-09-04 + 39 days = 2026-10-13, which is Day 40. (Day 1 is the start date
// itself, so day = daysElapsed + 1, clamped to 1..62.)
const SEASON_DAYS = 62;

// ============================================================
// THE ACADEMY YEAR — FOUR SEASONS (v7)
//
// The Academy no longer ends. A champion does not "finish" on day 62 and
// fall out of the system; they move through four seasons a year, and the
// door opens again each time. Today's date decides which season is live.
// ============================================================

const SEASON_IDS = ['s1', 's2', 's3', 's4'];

// Season 2 is seeded in full because it is the one running now. The other
// three carry their shape but wait for Coach to write them.
const SEED_SEASONS = {
  s1: { id: 's1', n: 1, name: 'Season 1', theme: 'Foundation',
        tagline: 'Learning to show up on purpose.',
        start: '', end: '', words: [] },
  s2: { id: 's2', n: 2, name: 'Season 2', theme: 'Rest & Recovery',
        tagline: 'Recovery is training. We rest on purpose, through all three minds.',
        start: '2026-12-06', startTime: '06:00', end: '2027-01-27',
        // Three minds: the gut (what I take in), the conscious mind (what I
        // watch), the subconscious mind (what I picture) — then Trust, which
        // ties all three together.
        words: [
          { word: 'Nourish',   mind: 'Gut',          affirmation: 'I feed the champion inside me.',
            practice: 'Name one food each day that gave your body energy.' },
          { word: 'Mindful',   mind: 'Gut',          affirmation: 'I notice how my body feels.',
            practice: 'Eat one meal slowly, and say how you feel afterward.' },
          { word: 'Balance',   mind: 'Gut',          affirmation: 'Not too much, not too little — just right for me.',
            practice: 'Put a colour from the rainbow on your plate every day.' },
          { word: 'Choose',    mind: 'Conscious',    affirmation: 'I decide what goes into my eyes and ears.',
            practice: 'Pick one show or song each day on purpose, instead of letting it pick you.' },
          { word: 'Aware',     mind: 'Conscious',    affirmation: 'I notice how what I watch makes me feel.',
            practice: 'After screen time, say one word for how you feel.' },
          { word: 'Protect',   mind: 'Conscious',    affirmation: 'I guard my mind like I guard the goal.',
            practice: 'Before watching something, ask: will this help me or hurt me?' },
          { word: 'Visualize', mind: 'Subconscious', affirmation: 'I see it before I do it.',
            practice: 'Picture one perfect play from start to finish before practice.' },
          { word: 'Stillness', mind: 'Subconscious', affirmation: 'My quiet mind is my superpower.',
            practice: 'Two minutes of silence before bed.', week: 8 },
          // Stillness and Trust share the final week: the quiet, and what the
          // quiet earns you. Two words, one week, on purpose.
          { word: 'Trust',     mind: 'All three',    affirmation: 'I trust my body, my eyes and my dreams.',
            practice: 'Name one thing your gut, your eyes and your imagination each helped you with today.', week: 8 }
        ] },
  s3: { id: 's3', n: 3, name: 'Season 3', theme: '', tagline: '', start: '', end: '', words: [] },
  s4: { id: 's4', n: 4, name: 'Season 4', theme: '', tagline: '', start: '', end: '', words: [] }
};

function cleanWord(w) {
  w = w || {};
  const wk = Number(w.week);
  return {
    word: String(w.word || '').slice(0, 40),
    mind: String(w.mind || '').slice(0, 40),
    affirmation: String(w.affirmation || '').slice(0, 300),
    practice: String(w.practice || '').slice(0, 400),
    // Which week this word belongs to. Two words may share a week — that is
    // how Stillness and Trust close Season 2 together. Left blank, a word
    // takes its position in the list.
    week: (Number.isFinite(wk) && wk >= 1 && wk <= 60) ? Math.round(wk) : 0
  };
}
// Fills in any blank week numbers from list position, so a list Coach typed
// without weeks still behaves one-word-per-week.
function weekedWords(s) {
  let next = 1;
  return (s.words || []).map(w => {
    const wk = w.week || next;
    next = wk + 1;
    return Object.assign({}, w, { week: wk });
  });
}
function seasonWeekCount(s) {
  const ws = weekedWords(s);
  return ws.length ? Math.max.apply(null, ws.map(w => w.week)) : 0;
}
// Each season owns its own door questions. Coach can rewrite them season to
// season without touching what champions already answered: an answer is
// filed under a question's ID, and the IDs never change when a label is
// reworded. A question added without an ID is given a permanent one here.
let _qseq = 0;
function cleanQuestion(q, i) {
  q = q || {};
  const id = String(q.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
          || ('q' + Date.now().toString(36) + (++_qseq));
  const type = (q.type === 'short') ? 'short' : 'long';
  return {
    id,
    label: String(q.label || '').slice(0, 400),
    hint: String(q.hint || '').slice(0, 300),
    type
  };
}
function cleanQuestions(list) {
  const out = (Array.isArray(list) ? list : []).slice(0, 20).map(cleanQuestion).filter(q => q.label);
  // IDs must be unique or two questions would share one answer.
  const seen = Object.create(null);
  for (const q of out) {
    if (seen[q.id]) q.id = q.id + '_' + (++_qseq);
    seen[q.id] = true;
  }
  return out;
}
function cleanSeason(raw, seed) {
  const o = Object.assign({}, seed, raw || {});
  const qs = cleanQuestions('questions' in o ? o.questions : DEFAULT_SURVEY_QUESTIONS);
  return {
    id: seed.id, n: seed.n,
    name: String(o.name || seed.name).slice(0, 60),
    theme: String(o.theme || '').slice(0, 80),
    tagline: String(o.tagline || '').slice(0, 300),
    start: isSeasonDate(o.start) ? o.start : '',
    // The hour the doors actually open on the first day. Blank means
    // midnight. Before this time on the start date the Academy is still
    // pre-season, so nobody wanders in at 1am on opening day.
    startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(o.startTime || '')) ? String(o.startTime) : '',
    end: isSeasonDate(o.end) ? o.end : '',
    words: (Array.isArray(o.words) ? o.words : []).slice(0, 26).map(cleanWord).filter(w => w.word),
    // A season with no questions leaves the door unlocked rather than
    // trapping champions behind a form that does not exist.
    questions: qs
  };
}

function bootSeasons(db) {
  const y = db.year = (db.year && typeof db.year === 'object') ? db.year : {};
  y.seasons = (y.seasons && typeof y.seasons === 'object') ? y.seasons : {};
  for (const id of SEASON_IDS) {
    y.seasons[id] = cleanSeason(y.seasons[id], SEED_SEASONS[id]);
  }
  // ─── ONE-TIME: Season 2 moves to Sunday 6 December, 6am ───────────────
  // Coach pushed the opening back. This runs exactly once against a live
  // database and then marks itself done, so a later edit in the admin is
  // never undone by a redeploy. The 53-day length is kept, which is what
  // holds all nine words at one a week with Stillness and Trust sharing
  // the last one.
  if (!y.movedS2ToDec6) {
    const s2 = y.seasons.s2;
    if (s2 && s2.start === '2026-11-23') {
      s2.start = '2026-12-06';
      s2.startTime = '06:00';
      s2.end = '2027-01-27';
    }
    y.movedS2ToDec6 = true;
  }

  // Survey answers live on the champion, filed by season id, so last season's
  // chore and last season's fear are kept rather than overwritten.
  for (const u of Object.values(db.users || {})) {
    if (!u.surveys || typeof u.surveys !== 'object') u.surveys = {};
    // Any answer filed before questions became editable gets the wording it
    // was asked with pinned to it now, while that wording is still current.
    // After this, rewriting a form can never relabel an old answer.
    for (const sid of Object.keys(u.surveys)) {
      const a = u.surveys[sid];
      if (a && a.completedAt && !Array.isArray(a.questions)) {
        const qs = (y.seasons[sid] && y.seasons[sid].questions) || [];
        a.questions = qs.map(q => ({ id: q.id, label: q.label }));
      }
    }
  }
}

// Which season today falls in, on Coach's clock. Returns null between
// seasons — a real state, not an error: the Academy is on a break.
function seasonOnDate(dateStr, hhmm) {
  for (const id of SEASON_IDS) {
    const s = db.year.seasons[id];
    if (!s.start || !s.end) continue;
    if (dateStr < s.start || dateStr > s.end) continue;
    // On opening day the doors are shut until the hour Coach set.
    if (hhmm != null && s.startTime && dateStr === s.start && hhmm < s.startTime) continue;
    return s;
  }
  return null;
}
function nowHHMM(tz) {
  const h = tzHourOf(new Date(), tz);
  const m = new Date().getMinutes();
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}
function currentSeason(u) {
  const tz = (u && u.timezone) || DEFAULT_TZ;
  return seasonOnDate(tzDateKey(new Date(), tz), nowHHMM(tz));
}
// The next season due to open, so a champion on a break is told when to return.
function nextSeason(dateStr) {
  let best = null;
  for (const id of SEASON_IDS) {
    const s = db.year.seasons[id];
    if (!s.start || s.start < dateStr) continue;
    if (s.start === dateStr && !s.startTime) continue;
    if (!best || s.start < best.start) best = s;
  }
  return best;
}

// Week number inside a season, 1-based. This is what picks the word.
function seasonWeekFor(s, dateStr) {
  if (!s || !s.start) return 0;
  const elapsed = Math.round((Date.parse(dateStr + 'T00:00:00Z') - Date.parse(s.start + 'T00:00:00Z')) / 86400000);
  if (elapsed < 0) return 0;
  return Math.floor(elapsed / 7) + 1;
}
// This week's word. When a season has fewer weeks than words, the last word
// holds through the end rather than the list running off the edge — so the
// word that closes the season is always the one Coach put last.
function wordsFor(s, dateStr) {
  if (!s || !s.words.length) return [];
  let wk = seasonWeekFor(s, dateStr);
  if (wk < 1) return [];
  const ws = weekedWords(s);
  const last = seasonWeekCount(s);
  // Past the final week, the closing words hold rather than running out.
  if (wk > last) wk = last;
  return ws.filter(w => w.week === wk).map(w => Object.assign({}, w, { of: last }));
}
// Kept for anything still expecting one word.
function wordFor(s, dateStr) {
  const list = wordsFor(s, dateStr);
  return list.length ? list[0] : null;
}
function seasonDayCount(s) {
  if (!s || !s.start || !s.end) return 0;
  return Math.round((Date.parse(s.end + 'T00:00:00Z') - Date.parse(s.start + 'T00:00:00Z')) / 86400000) + 1;
}
// Day number within the season, for the champion's own streak and header.
function seasonDayOf(s, dateStr) {
  if (!s || !s.start) return null;
  const n = Math.round((Date.parse(dateStr + 'T00:00:00Z') - Date.parse(s.start + 'T00:00:00Z')) / 86400000) + 1;
  if (n < 1) return null;
  return Math.min(n, seasonDayCount(s) || n);
}

// ============================================================
// BINGO ACTIVITY POOLS — SEASON 2, REST & RECOVERY (v8)
//
// One pool per week, tied to that week's word. Every square is something
// a parent can SEE happen, because a parent or Coach is the one who ticks
// it — never the champion.
//
// On the food weeks the squares are about energy and noticing, never about
// rules or foods to avoid. A bingo card is not a place to teach a child to
// be afraid of eating.
// ============================================================
const BINGO_POOLS = {
  1: { word: 'Nourish', mind: 'Gut',
    lesson: [
      'Drank water first thing when you woke up',
      'Named one food that gave you energy today',
      'Ate breakfast before school or training',
      'Helped make a meal for your family',
      'Tried a food you have never tried before',
      'Filled your water bottle before practice',
      'Said thank you to whoever made your food',
      'Ate something colourful today',
      'Noticed you were hungry and said so',
      'Ate a snack before training instead of after',
      'Drank water instead of something sweet, once',
      'Sat at a table for one whole meal',
      'Helped put the groceries away',
      'Told someone what your favourite healthy food is',
      'Finished your water bottle at practice',
      'Ate slowly enough to taste your food',
      'Packed or helped pack your own lunch',
      'Had a breakfast with protein in it',
      'Noticed how your body felt an hour after eating',
      'Ate fruit at some point in the day'
    ],
    athlete: [
      'Ate your pre-training meal at the right time',
      'Refuelled within an hour after training',
      'Brought your own water to every session',
      'Hydrated the night before a game, not just at it',
      'Ate breakfast on a training day without being told',
      'Noticed which fuel kept you going in the last ten minutes',
      'Topped your bottle up at the half',
      'Ate a real meal after a hard session',
      'Packed your own match-day snack',
      'Did not train on an empty stomach',
      'Chose water over soda the night before competition',
      'Asked Coach what to eat before a game',
      'Ate enough to finish the session strong',
      'Recovered with food and water, not just rest',
      'Had a proper breakfast on a double-session day',
      'Carried your bottle through a full practice',
      'Fuelled up before an early morning session',
      'Noticed your energy dip and knew why',
      'Ate before you were starving at training',
      'Made your own post-training recovery snack'
    ],
    leader: [
      'Told the truth about whether you fuelled properly',
      'Reminded a teammate to drink water',
      'Owned it when you skipped a meal',
      'Got your gear ready before being asked',
      'Arrived early to training',
      'Did the boring part of the warm-up properly',
      'Kept your word about something small',
      'Helped a younger athlete with their bottle',
      'Did not make an excuse today',
      'Finished a drill you wanted to stop',
      'Encouraged someone who was struggling',
      'Took feedback without arguing',
      'Led by doing, not by telling',
      'Stayed focused through the last rep',
      'Put your phone away during training',
      'Did the work when nobody was watching',
      'Said thank you to your coach',
      'Took responsibility for your own kit',
      'Were the first one ready',
      'Checked on a teammate after a hard session'
    ]
  },
  2: { word: 'Mindful', mind: 'Gut',
    lesson: [
      'Ate one meal with no screen anywhere near you',
      'Said out loud how your body felt after eating',
      'Took three slow breaths before your first bite',
      'Noticed when you were full and stopped there',
      'Chewed slowly for one whole meal',
      'Named one feeling you had today',
      'Noticed your heartbeat after running',
      'Stretched and noticed which part was tightest',
      'Said how your body felt when you woke up',
      'Noticed being tired and rested instead of pushing',
      'Ate a snack sitting down, not walking around',
      'Put your fork down between bites, five times',
      'Noticed a smell you liked today',
      'Told someone honestly how your day felt',
      'Noticed your breathing during practice',
      'Closed your eyes for one minute and just listened',
      'Said what your body needed today',
      'Noticed when you got frustrated, before reacting',
      'Drank a whole glass of water slowly',
      'Checked in with your body before bed'
    ],
    athlete: [
      'Noticed how your legs felt in the first five minutes',
      'Told Coach honestly where you were sore',
      'Noticed your breathing during the hardest drill',
      'Felt your heart rate come down between reps',
      'Noticed which warm-up move you need most',
      'Checked in with your body before deciding to push',
      'Noticed the difference between tired and hurt',
      'Said how training felt, not just how it went',
      'Noticed your posture during the session',
      'Felt your feet on the ground before a set piece',
      'Noticed when your technique slipped from fatigue',
      'Rested a niggle instead of hiding it',
      'Noticed your grip or your stance mid-drill',
      'Felt the tension leave after a stretch',
      'Noticed which side of your body works harder',
      'Paid attention through a whole demonstration',
      'Noticed how you felt the morning after a game',
      'Named the muscle that worked hardest today',
      'Noticed your breath go shallow and fixed it',
      'Spotted fatigue before it became a mistake'
    ],
    leader: [
      'Said honestly how prepared you were',
      'Told Coach something you did not want to say',
      'Noticed a teammate struggling and said something',
      'Owned a mistake out loud in the same session',
      'Listened all the way through an instruction',
      'Asked a question instead of guessing',
      'Noticed when you stopped concentrating and came back',
      'Gave a teammate your full attention',
      'Took a correction without pulling a face',
      'Noticed your own excuse forming, and dropped it',
      'Checked your own effort honestly',
      'Led the group through one quiet moment',
      'Noticed who needed encouragement most',
      'Stayed present in a long team talk',
      'Told the truth about your sleep',
      'Noticed when you were distracted and fixed it',
      'Reset your focus in under ten seconds',
      'Said what you would do better next session',
      'Owned your part in a team mistake',
      'Watched a teammate\'s rep and gave one useful word'
    ]
  },
  3: { word: 'Balance', mind: 'Gut',
    lesson: [
      'Put a colour from the rainbow on your plate',
      'Balanced on one foot for thirty seconds',
      'Did tree pose on both sides',
      'Had both a snack and water after training',
      'Went outside and came back in, both in one day',
      'Did something active AND something quiet today',
      'Balanced something on your head for ten seconds',
      'Rested for as long as you trained',
      'Did homework and played, both',
      'Ate three different colours in one meal',
      'Spent time with family and time alone',
      'Took a break before you were exhausted',
      'Had a treat without having three',
      'Balanced on one foot with your eyes closed',
      'Did a hard thing and an easy thing today',
      'Went to bed at the time you said you would',
      'Helped someone, and let someone help you',
      'Stretched the side of your body that is tighter',
      'Did half your screen time outside instead',
      'Ate a snack AND drank water, not just one'
    ],
    athlete: [
      'Did your full warm-up AND your full cool-down',
      'Trained hard one day and recovered the next',
      'Stretched both sides evenly',
      'Did strength work and mobility work',
      'Balanced on one leg for a full drill',
      'Took a rest day without feeling guilty',
      'Slept enough before a game',
      'Did your rehab or prehab exercises',
      'Worked your weaker foot or weaker side',
      'Ate and hydrated around training, both',
      'Trained and still finished your homework',
      'Did a hard session and a gentle one this week',
      'Held a balance pose through a full breath',
      'Rested a sore spot instead of pushing through',
      'Did the mobility work you usually skip',
      'Warmed up before touching a ball',
      'Cooled down fully instead of walking off',
      'Balanced competition with a day off',
      'Did something active that was not your sport',
      'Slept the same hours two nights in a row'
    ],
    leader: [
      'Balanced speaking up with listening',
      'Shared the ball when you wanted to shoot',
      'Gave someone else a turn to lead',
      'Balanced competing hard with being a good sport',
      'Said well done to an opponent',
      'Owned a win without showing off',
      'Owned a loss without blaming',
      'Took your turn with the equipment',
      'Let a teammate take the spotlight',
      'Stayed level after a bad call',
      'Kept your effort even from first drill to last',
      'Balanced school work and training without dropping one',
      'Did your share of the clean-up',
      'Was fair when nobody would have noticed',
      'Held your focus for a whole half',
      'Balanced confidence with coachability',
      'Encouraged after you were frustrated',
      'Kept the same energy on the bench as on the field',
      'Gave honest feedback kindly',
      'Was steady when the team was not'
    ]
  },
  4: { word: 'Choose', mind: 'Conscious',
    lesson: [
      'Picked what you watched on purpose, not by accident',
      'Chose a song that made you feel strong',
      'Turned something off that you had not chosen',
      'Decided your screen time before you started',
      'Chose to go outside instead of scrolling',
      'Picked one thing to learn about today',
      'Chose your clothes for practice the night before',
      'Said no to something you did not want to watch',
      'Chose a book or a page instead of a screen',
      'Decided what to do with a free hour, on purpose',
      'Chose to finish homework before playing',
      'Picked a video that teaches you something',
      'Chose kind words when you could have chosen others',
      'Decided to be the first one ready',
      'Chose water over a sugary drink, once',
      'Picked one chore and did it without being asked',
      'Chose to apologise first',
      'Turned the TV off yourself when it was time',
      'Chose where your eyes went in a hard moment',
      'Picked an encouraging word for a teammate'
    ],
    athlete: [
      'Chose the harder drill on purpose',
      'Chose to warm up properly when you could have skipped it',
      'Picked your training kit out the night before',
      'Chose to do the extra rep',
      'Chose sleep over one more episode before a game',
      'Decided your pre-game routine and kept it',
      'Chose to work your weaker side',
      'Picked one skill to drill this week',
      'Chose water before and after training',
      'Decided to arrive early, and did',
      'Chose to finish the session the way you started it',
      'Picked a recovery snack on purpose',
      'Chose to stretch instead of sitting down',
      'Decided what to focus on before the whistle',
      'Chose to try the move you keep avoiding',
      'Picked up the cones without being asked',
      'Chose to listen to Coach over a teammate\'s noise',
      'Decided your bedtime before a match',
      'Chose the right fuel on game day',
      'Picked a drill to stay behind and practise'
    ],
    leader: [
      'Chose to own a mistake before being asked',
      'Picked encouragement when you wanted to criticise',
      'Chose to lead the warm-up',
      'Decided to be the one who sets the tone',
      'Chose honesty when nobody would have known',
      'Picked the teammate nobody picked',
      'Chose to be coachable in a hard moment',
      'Decided to keep a promise to the team',
      'Chose focus over your phone',
      'Picked up after someone else without complaining',
      'Chose the quiet right thing over the loud easy one',
      'Decided to apologise first',
      'Chose to finish what the group started',
      'Picked one teammate to build up today',
      'Chose to be accountable in front of everyone',
      'Decided not to join in with the moaning',
      'Chose to give full effort in a drill you dislike',
      'Picked your words carefully after a loss',
      'Chose to ask Coach how to improve',
      'Decided to hold yourself to the standard'
    ]
  },
  5: { word: 'Aware', mind: 'Conscious',
    lesson: [
      'Said one word for how you felt after screen time',
      'Noticed a video that made you feel worse, and stopped',
      'Noticed a video that made you feel better',
      'Said what you felt before you said what you thought',
      'Noticed someone else having a hard day',
      'Noticed your posture and sat up',
      'Spotted when you were comparing yourself to someone',
      'Noticed what time you got tired today',
      'Caught yourself scrolling without meaning to',
      'Noticed how you talk to yourself after a mistake',
      'Said what made you laugh today and why',
      'Noticed how your body felt after sitting a long time',
      'Named one thing that distracted you',
      'Noticed a feeling without acting on it',
      'Said what you were nervous about out loud',
      'Noticed when a teammate needed help',
      'Spotted a moment you were proud of',
      'Noticed how music changed your mood',
      'Caught a thought that was not kind, and changed it',
      'Said how you felt about training before you went'
    ],
    athlete: [
      'Noticed what your body does before a match',
      'Spotted when your focus slipped during a game',
      'Noticed which part of training you avoid',
      'Named what makes you nervous before competing',
      'Noticed your self-talk after a mistake',
      'Spotted the moment you wanted to stop',
      'Noticed how the warm-up changes your body',
      'Named what you do well without thinking',
      'Noticed how you react to a bad call',
      'Spotted a pattern in your own mistakes',
      'Noticed how sleep changed your session',
      'Named one thing that got better this week',
      'Noticed your energy at different points of training',
      'Spotted a teammate\'s strength and used it',
      'Noticed what the opposition does well',
      'Named the hardest minute of the game',
      'Noticed how you recover between efforts',
      'Spotted when your technique was rushing',
      'Noticed what helps you settle before you start',
      'Named one thing to work on next session'
    ],
    leader: [
      'Noticed when a teammate needed a word',
      'Spotted your own excuse before you used it',
      'Noticed the effect your mood had on the group',
      'Named a mistake honestly in front of the team',
      'Noticed who was being left out',
      'Spotted when the group lost focus, and helped',
      'Noticed how you speak to yourself under pressure',
      'Named what you are accountable for',
      'Noticed a grown-up doing something kind, and said so',
      'Spotted when you were half listening',
      'Noticed your body language after a mistake',
      'Named what you need from your coach',
      'Noticed when the team needed calm, not noise',
      'Spotted a chance to lead and took it',
      'Noticed when you were comparing yourself to someone',
      'Named one thing you are proud of',
      'Noticed how your focus holds in the last ten minutes',
      'Spotted something unfair and said so',
      'Noticed what distracts you most, and moved it',
      'Named the standard you hold yourself to'
    ]
  },
  6: { word: 'Protect', mind: 'Conscious',
    lesson: [
      'Asked "will this help me or hurt me?" before watching',
      'Left a video that was unkind',
      'Put the screen away an hour before bed',
      'Used your words to defend someone who could not',
      'Protected your sleep by going to bed on time',
      'Said something kind about yourself out loud',
      'Walked away from an argument that was not yours',
      'Stopped a mean joke from going further',
      'Kept a promise you made to yourself',
      'Protected your focus by putting the phone in another room',
      'Did not speak badly about anyone today',
      'Told a grown-up about something that bothered you',
      'Warmed up properly to protect your body',
      'Guarded your morning by getting up on time',
      'Said no to a screen when you wanted to say yes',
      'Protected a teammate from being left out',
      'Kept your word to a friend',
      'Chose quiet when your head felt full',
      'Did not scroll in bed',
      'Protected your energy by resting when tired'
    ],
    athlete: [
      'Protected your sleep before a game',
      'Did the prehab that protects your body',
      'Warmed up fully to protect yourself from injury',
      'Said when something hurt instead of hiding it',
      'Protected your recovery day',
      'Wore the right gear without being told',
      'Protected your focus by leaving the phone in the bag',
      'Cooled down properly after a hard match',
      'Looked after your boots and your kit',
      'Protected a teammate from an unfair tackle',
      'Said no to playing through real pain',
      'Hydrated to protect your performance',
      'Protected your pre-game routine',
      'Stretched the part of you that keeps tightening',
      'Guarded your energy on a heavy week',
      'Protected a younger athlete on the pitch',
      'Did not train through exhaustion',
      'Kept your training bag ready to protect your morning',
      'Protected your rest between efforts',
      'Took the recovery seriously, not just the session'
    ],
    leader: [
      'Protected a teammate from being talked about',
      'Guarded the team standard when it slipped',
      'Stood up for someone with your words',
      'Kept a promise to your coach',
      'Protected the group\'s focus during a team talk',
      'Said that is not okay when it was not',
      'Did not speak badly about a teammate',
      'Protected a younger player\'s confidence',
      'Kept your word when it was inconvenient',
      'Guarded your own integrity on a close call',
      'Owned a foul honestly',
      'Protected the team by telling the truth',
      'Stopped a joke that had gone too far',
      'Looked after equipment that was not yours',
      'Defended an opponent from unfair words',
      'Kept the dressing room calm',
      'Protected your attitude after a bad result',
      'Did the right thing when the referee missed it',
      'Guarded your focus in the last five minutes',
      'Spoke to a teammate privately instead of publicly'
    ]
  },
  7: { word: 'Visualize', mind: 'Subconscious',
    lesson: [
      'Pictured one perfect play before practice',
      'Closed your eyes and saw yourself finishing strong',
      'Imagined tomorrow going well before you fell asleep',
      'Drew a picture of a goal you have',
      'Pictured yourself calm before something hard',
      'Said out loud who you are becoming',
      'Saw yourself helping a teammate, then did it',
      'Imagined your breath going all the way down',
      'Pictured the version of you that does not quit',
      'Visualised your warm-up before you started it',
      'Imagined a place where you feel completely safe',
      'Pictured yourself trying again after a mistake',
      'Saw the ball going exactly where you wanted',
      'Imagined being brave, then were brave',
      'Pictured your future self and said hello to them',
      'Saw yourself getting up early, then did it',
      'Imagined a colour for how you want to feel',
      'Pictured one thing you want to learn this year',
      'Visualised a calm face before a hard moment',
      'Imagined your family proud of something you did'
    ],
    athlete: [
      'Pictured one perfect play before training',
      'Visualised your warm-up before you did it',
      'Saw the pass before you made it',
      'Imagined finishing the match strong',
      'Pictured yourself calm before competing',
      'Visualised your set piece from start to finish',
      'Imagined handling a mistake and moving on',
      'Saw yourself winning your first duel',
      'Pictured your technique slowly and correctly',
      'Imagined the session going well before you left home',
      'Visualised your recovery working overnight',
      'Saw yourself doing the hard drill well',
      'Pictured yourself playing your position perfectly',
      'Imagined the noise and stayed calm anyway',
      'Visualised one skill you are learning',
      'Saw yourself making the right decision quickly',
      'Pictured your body moving well while resting',
      'Imagined the end of the season you want',
      'Visualised the first five minutes of the game',
      'Saw yourself finishing the last rep'
    ],
    leader: [
      'Pictured yourself leading the warm-up, then did',
      'Imagined the teammate you want to be',
      'Saw yourself owning a mistake calmly',
      'Visualised being the calmest one on the field',
      'Pictured yourself encouraging after a goal against',
      'Imagined the standard you want to set',
      'Saw yourself staying focused when it got messy',
      'Pictured asking for help and did it',
      'Imagined your coach trusting you with more',
      'Visualised keeping your word this week',
      'Saw yourself being the first to help up an opponent',
      'Pictured how you want to be remembered this season',
      'Imagined speaking up for someone',
      'Visualised holding focus to the final whistle',
      'Saw yourself doing the unseen work',
      'Pictured the leader you are becoming',
      'Imagined giving a teammate exactly what they needed',
      'Visualised your reset after a mistake',
      'Saw yourself accountable in front of the group',
      'Pictured finishing the season proud of how you acted'
    ]
  },
  8: { word: 'Stillness & Trust', mind: 'Subconscious · All three',
    lesson: [
      'Two whole minutes of silence before bed',
      'Sat still with no screen for five minutes',
      'Lay down and listened to your breath',
      'Said your affirmations out loud after being quiet',
      'Trusted your body and rested when it asked',
      'Let a feeling pass without doing anything about it',
      'Named one thing your gut helped you with',
      'Named one thing your eyes helped you with',
      'Named one thing your imagination helped you with',
      'Trusted a teammate with the ball',
      'Sat outside quietly and noticed three sounds',
      'Went to sleep without a screen in the room',
      'Stretched slowly without any music on',
      'Trusted yourself to try something new',
      'Was still for one minute when you felt rushed',
      'Let someone else go first',
      'Breathed four counts in and four counts out, five times',
      'Told a grown-up something you had been carrying',
      'Sat quietly with your family, no screens',
      'Said "I trust myself" and meant it'
    ],
    athlete: [
      'Rested fully on your recovery day',
      'Let your body be still after a hard match',
      'Slept without a screen before a game',
      'Trusted your training in a tight moment',
      'Was still between efforts instead of fidgeting',
      'Breathed four in and four out before competing',
      'Trusted your body to recover overnight',
      'Lay down and did nothing for ten minutes',
      'Stayed calm in the final minutes',
      'Trusted your teammate to make the play',
      'Did a slow stretch with your eyes closed',
      'Rested without checking the time',
      'Settled yourself before a free kick or a serve',
      'Trusted the plan even when it was slow',
      'Let a mistake go in under a minute',
      'Took a quiet moment before the whistle',
      'Slept the full night before competition',
      'Trusted your preparation instead of panicking',
      'Finished the season\'s hard week with real rest',
      'Said thank you to your body after training'
    ],
    leader: [
      'Trusted a teammate with the big moment',
      'Was quiet while someone else spoke all the way through',
      'Trusted your coach\'s decision without sulking',
      'Let someone else take the credit',
      'Said what you learned about yourself this season',
      'Trusted a grown-up with something hard',
      'Held the team steady when it got loud',
      'Let a teammate\'s mistake go without a word',
      'Said thank you to someone who helped you all season',
      'Trusted yourself to lead quietly',
      'Owned the season honestly, good and bad',
      'Stayed calm so others could be calm',
      'Trusted the process on a week with no progress',
      'Said I did enough today and meant it',
      'Let the silence be instead of filling it',
      'Trusted a younger athlete with a real job',
      'Told your team one true thing',
      'Held your standard right to the last day',
      'Trusted that resting is part of the work',
      'Finished the season as someone others could rely on'
    ]
  },
};

// ============================================================
// BINGO — THE REWARD ENGINE (v8)
//
// Rewards are no longer earned by seven days in a row. A champion draws one
// of eight cards each week, a parent or Coach ticks what they actually saw
// happen, and the card pays out twice: a LINE earns an atomic reward, a
// full BLACKOUT earns a universal one.
//
// A streak punishes one bad day by resetting to zero. A bingo card does
// not: a square missed on Tuesday is still there on Saturday. That is the
// whole point of a rest-and-recovery season.
// ============================================================

const BINGO_SIZE = 5;                       // 5 x 5 — a real bingo card
const BINGO_CENTER = 12;                    // the middle square
const BINGO_DRAWN = BINGO_SIZE * BINGO_SIZE - 1;   // 24 from the pool; the centre is personal
const CARDS_PER_WEEK = 8;                   // what the wheel spins between
const BINGO_LETTERS = ['B', 'I', 'N', 'G', 'O'];
// The centre is the FREE space of a real card, but it is not free: it holds
// the house task Coach assigned to THAT champion. Same position, same star,
// and the one square on the card that belongs to them alone.
function centerSquareFor(u) {
  const t = String((u && u.assignedHouseTask) || '').trim();
  return t || 'Coach will post your task';
}

// A small deterministic shuffle so the eight cards are fixed for everyone,
// week after week, rather than changing under a champion's feet.
function seededShuffle(list, seed) {
  const a = list.slice();
  let x = seed || 1;
  const rnd = () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}
// Every card is built from three strands in equal measure: the week's
// lesson, life as a competitive athlete, and leadership, accountability and
// focus. Eight from each. That way no champion ever draws a card that is all
// one thing — the card always asks them to eat well, train well AND lead.
const STRAND_SPLIT = [['lesson', 8], ['athlete', 8], ['leader', 8]];
function buildCardsForWeek(week) {
  const pool = BINGO_POOLS[week];
  if (!pool) return [];
  const cards = [];
  for (let c = 0; c < CARDS_PER_WEEK; c++) {
    let picked = [];
    STRAND_SPLIT.forEach(function (pair, si) {
      const list = Array.isArray(pool[pair[0]]) ? pool[pair[0]] : [];
      // A different ordering per card AND per strand, so two cards rarely
      // share the same eight from any one strand.
      picked = picked.concat(
        seededShuffle(list, (week * 7919) + (c * 104729) + (si * 31337) + 17).slice(0, pair[1])
      );
    });
    // Mix the strands across the grid rather than leaving them in blocks, so
    // a row is never all athlete squares or all lesson squares.
    picked = seededShuffle(picked, (week * 2654435761) + (c * 40503) + 7).slice(0, BINGO_DRAWN);
    cards.push({
      id: 'w' + week + 'c' + (c + 1),
      n: c + 1,
      word: pool.word,
      mind: pool.mind,
      squares: picked
    });
  }
  return cards;
}
function bootBingo(db) {
  const b = db.bingo = (db.bingo && typeof db.bingo === 'object') ? db.bingo : {};
  b.weeks = (b.weeks && typeof b.weeks === 'object') ? b.weeks : {};
  for (let w = 1; w <= 8; w++) {
    // Seeded once. Once Coach has edited a week's cards, boot leaves them be.
    if (!Array.isArray(b.weeks[w]) || !b.weeks[w].length) b.weeks[w] = buildCardsForWeek(w);
  }
  // ─── ONE-TIME: rebuild on the three-strand cards ──────────────────────
  // The first cards were drawn from one list. These are built from the
  // lesson, the athlete and the leader in equal measure. Runs once, then
  // never touches Coach's own edits again.
  if (!b.threeStrand) {
    for (let w = 1; w <= 8; w++) b.weeks[w] = buildCardsForWeek(w);
    b.threeStrand = true;
  }
  for (const u of Object.values(db.users || {})) {
    if (!u.bingo || typeof u.bingo !== 'object') u.bingo = {};
  }
}
function cardsForWeek(week) {
  return (db.bingo && Array.isArray(db.bingo.weeks[week])) ? db.bingo.weeks[week] : [];
}
function bingoKey(seasonId, week) { return seasonId + ':w' + week; }

// ─── WINNING ────────────────────────────────────────────────────────────
// A line is any full row, column or diagonal. Blackout is all sixteen.
function bingoLines() {
  const N = BINGO_SIZE, out = [];
  for (let r = 0; r < N; r++) out.push(Array.from({ length: N }, (_, c) => r * N + c));
  for (let c = 0; c < N; c++) out.push(Array.from({ length: N }, (_, r) => r * N + c));
  out.push(Array.from({ length: N }, (_, i) => i * N + i));
  out.push(Array.from({ length: N }, (_, i) => i * N + (N - 1 - i)));
  return out;   // 5 rows + 5 columns + 2 diagonals = 12 ways to win a line
}
const BINGO_LINES = bingoLines();
function completedLines(marks) {
  return BINGO_LINES.filter(line => line.every(i => marks[i])).length;
}
function isBlackout(marks) {
  for (let i = 0; i < BINGO_SIZE * BINGO_SIZE; i++) if (!marks[i]) return false;
  return true;
}
// The 25 squares a champion actually sees: 24 from the week's card, with
// their own house task dropped into the centre.
function squaresWithCenter(card, u) {
  const out = (card.squares || []).slice(0, BINGO_DRAWN);
  while (out.length < BINGO_DRAWN) out.push('');
  out.splice(BINGO_CENTER, 0, centerSquareFor(u));
  return out;
}
function bingoStateFor(u, seasonId, week) {
  const all = u.bingo || {};
  return all[bingoKey(seasonId, week)] || null;
}
// What the portal renders: the drawn card, the ticks, and how close they are.
function bingoPublic(u, s, week) {
  if (!s || !week) return null;
  const st = bingoStateFor(u, s.id, week);
  const cards = cardsForWeek(week);
  if (!cards.length) return { available: false, week };
  if (!st) return { available: true, week, drawn: false, choices: cards.length };
  const card = cards.find(c => c.id === st.cardId) || cards[0];
  const marks = st.marks || {};
  const lines = completedLines(marks);
  const black = isBlackout(marks);
  return {
    available: true, week, drawn: true,
    card: { id: card.id, n: card.n, word: card.word, mind: card.mind,
            squares: squaresWithCenter(card, u), center: BINGO_CENTER,
            centerTask: centerSquareFor(u), size: BINGO_SIZE, letters: BINGO_LETTERS },
    marks, marksBy: st.marksBy || {},
    lines, blackout: black,
    ticked: Object.keys(marks).filter(k => marks[k]).length,
    total: BINGO_SIZE * BINGO_SIZE,
    lineRewardAt: st.lineRewardAt || null,
    blackoutRewardAt: st.blackoutRewardAt || null,
    drawnAt: st.drawnAt || null
  };
}

// ─── THE GET-TO-KNOW-ME SURVEY ──────────────────────────────────────────
// The door into the Academy. Asked fresh at the start of every season,
// because a champion's fear and the chore they pick should be this
// season's, not one they answered a year ago.
const DEFAULT_SURVEY_QUESTIONS = [
  { id: 'excited',  label: 'What are you most excited to learn about within the Inner Champion Academy?', type: 'long' },
  { id: 'fear',     label: 'What fear do you currently want to overcome?', type: 'long' },
  { id: 'become',   label: 'Who do you want to become in the future?',
    hint: 'Professional athlete, artist, teacher, doctor — anything at all.', type: 'short' },
  { id: 'why',      label: 'Why?', type: 'long' },
  { id: 'chore',    label: 'What household chore are you excited to complete this season?',
    hint: 'Every champion always picks at least one.', type: 'short' }
];
function surveyFor(u, seasonId) {
  const all = (u && u.surveys) || {};
  return all[seasonId] || null;
}
function questionsOf(s) {
  return (s && Array.isArray(s.questions)) ? s.questions : [];
}
function surveyDone(u, s) {
  if (!s) return true;              // between seasons the door is not locked
  if (!questionsOf(s).length) return true;   // no questions, no lock
  const a = surveyFor(u, s.id);
  return !!(a && a.completedAt);
}

const DEFAULT_SEASON_START = '2026-09-04';
const DEFAULT_TZ = 'America/Los_Angeles';
const DEFAULT_ORG_ID = 'community';
// ─── PROGRAM TYPES (v6) ───────────────────────────────────────────────────
// WHAT KIND of program an organization runs. This is a SET, never one value:
// ICAYOGIS is COMPETITIVE *and* COMMUNITY at the same time. The canonical
// order (community, classes, competitive) is the order every response and
// every chip row uses, so the dashboard never has to re-sort.
const ORG_TYPES = ['community', 'classes', 'competitive'];
const ORG_TYPE_LABELS = { community: 'COMMUNITY', classes: 'CLASSES', competitive: 'COMPETITIVE' };
const ORG_LOCATION_MAX = 120;
// Accepts an array (["competitive","community"]) or a comma-separated string
// ("competitive, community"), in any case and any order. Returns the deduped
// lowercase list in canonical order, plus whatever it did not recognise, so a
// caller can answer 400 and change NOTHING.
function normalizeOrgTypes(v) {
  let list;
  if (v == null || v === '') list = [];
  else if (Array.isArray(v)) list = v;
  else if (typeof v === 'string') list = v.split(',');
  else return { ok: false, types: [], bad: [String(v)] };
  const types = [], bad = [];
  for (const raw of list) {
    const t = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!t) continue;
    if (ORG_TYPES.indexOf(t) === -1) { if (bad.indexOf(t) === -1) bad.push(t); continue; }
    if (types.indexOf(t) === -1) types.push(t);
  }
  types.sort((a, b) => ORG_TYPES.indexOf(a) - ORG_TYPES.indexOf(b));
  return { ok: bad.length === 0, types, bad };
}
function orgTypesError(bad) {
  return 'Program type must be one of ' + ORG_TYPES.map(t => ORG_TYPE_LABELS[t]).join(', ') + ' — '
    + bad.map(b => '"' + b + '"').join(', ') + (bad.length === 1 ? ' is not one of them.' : ' are not.');
}
function cleanOrgLocation(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, ORG_LOCATION_MAX);
}
// Seeded on first boot — and the source of the ONE-TIME fill for the two new
// fields (location, types) on organizations that already existed. These ids and
// names are a shared contract with the admin dashboard — do not rename them.
// `tpd` is deliberately left WITHOUT a location or a type: it is not in the
// coach's current list, so it keeps existing exactly as it is until she says
// otherwise. She can deactivate or delete it herself from the dashboard.
const SEED_ORGS = [
  { id: 'juventus',  name: 'Juventus',                   location: 'Garside Junior High School',            types: ['competitive'] },
  { id: 'north-lv',  name: 'North LV',                   location: 'Sandstone Ridge Park',                  types: ['competitive'] },
  { id: 'tpd',       name: 'TPD' },
  { id: 'community', name: 'COMMUNITY - ALL CLASSES',    location: '',                                      types: ['community'] },
  { id: 'garside',   name: 'Garside Junior High School', location: 'Garside Junior High School students',   types: ['classes'] },
  { id: 'icayogis',  name: 'ICAYOGIS',                   location: 'All locations (besides local schools)', types: ['competitive', 'community'] }
];
const SEED_ORG_BY_ID = SEED_ORGS.reduce((m, s) => { m[s.id] = s; return m; }, {});
function isSeasonDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t);
}
function seasonStartStr() {
  const s = (db.portalConfig || {}).seasonStart;
  return isSeasonDate(s) ? s : DEFAULT_SEASON_START;
}
// day number for a 'YYYY-MM-DD' calendar date, clamped into the season
function seasonDayForDate(dateStr, start) {
  const ss = isSeasonDate(start) ? start : seasonStartStr();
  if (!isSeasonDate(dateStr)) return 1;
  const elapsed = Math.round((Date.parse(dateStr + 'T00:00:00Z') - Date.parse(ss + 'T00:00:00Z')) / 86400000);
  return Math.max(1, Math.min(elapsed + 1, SEASON_DAYS));
}
function seasonDayNow() { return seasonDayForDate(laToday()); }

// ─── ORGANIZATION HELPERS ─────────────────────────────────────────────────
function slugOrgId(s) {
  return String(s == null ? '' : s).toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
function defaultOrgId() { return db.orgs[db.defaultOrgId] ? db.defaultOrgId : DEFAULT_ORG_ID; }
// Any athlete with no org, or an org that no longer exists, belongs to the
// default org. We heal the record the moment we read it, so an athlete can
// never be orphaned by a renamed or deleted organization.
function orgIdFor(u) {
  const id = (u && typeof u.org === 'string') ? u.org : '';
  if (id && db.orgs[id]) return id;
  const def = defaultOrgId();
  if (u && u.org !== def) u.org = def;
  return def;
}
function orgFor(u) { return db.orgs[orgIdFor(u)] || null; }
function orgHasStart(o) { return !!(o && isSeasonDate(o.seasonStart)); }
function tzDateKey(d, tz) {
  try { return d.toLocaleDateString('en-CA', { timeZone: tz }); } catch (e) { return d.toLocaleDateString('en-CA'); }
}
function tzHourOf(d, tz) {
  try {
    const h = d.toLocaleString('en-US', { timeZone: tz, hour12: false, hour: '2-digit' });
    return (Number(String(h).trim()) || 0) % 24;
  } catch (e) { return d.getHours(); }
}
// seasonDayFor(user) — THE day number for this athlete: counted from their own
// organization's seasonStart, in their own timezone, keeping the 3AM rule (a
// champion still up at 1AM is finishing the day they were working on).
// Returns null when the organization has NOT STARTED — either no start date is
// set yet, or the date Coach set is still in the future. That is PRE-SEASON:
// not day zero, not a missed day, nothing closed.
function seasonDayFor(u) {
  const o = orgFor(u);
  if (!orgHasStart(o)) return null;
  const tz = (u && u.timezone) || DEFAULT_TZ;
  const now = new Date();
  let elapsed = Math.round((Date.parse(tzDateKey(now, tz) + 'T00:00:00Z') - Date.parse(o.seasonStart + 'T00:00:00Z')) / 86400000);
  if (tzHourOf(now, tz) < 3 && elapsed > 0) elapsed -= 1;
  if (elapsed < 0) return null;                       // the season has not begun yet
  const days = o.seasonDays || SEASON_DAYS;
  return Math.max(1, Math.min(elapsed + 1, days));
}
// The same number for an organization as a whole, on Coach's Pacific clock.
function seasonDayOfOrg(o) {
  if (!orgHasStart(o)) return null;
  return seasonDayFor({ org: o.id, timezone: DEFAULT_TZ });
}
// Has this organization's season actually begun? (A date set for next month is
// still "not started".) Per-athlete, because it turns over in their timezone.
function orgStarted(o, u) {
  if (!orgHasStart(o)) return false;
  return seasonDayFor(u || { org: o.id, timezone: DEFAULT_TZ }) !== null;
}
// The shape the portal and the dashboard both read off the user object.
function orgLocationOf(o) { return (o && typeof o.location === 'string') ? o.location : ''; }
function orgTypesOf(o) { return (o && Array.isArray(o.types)) ? o.types.slice() : []; }
function orgPublic(o, u) {
  if (!o) return null;
  return { id: o.id, name: o.name, location: orgLocationOf(o), types: orgTypesOf(o),
    seasonStart: o.seasonStart || '', seasonDays: o.seasonDays || SEASON_DAYS, started: orgStarted(o, u) };
}
function orgAthleteCount(id) {
  let n = 0;
  for (const u of Object.values(db.users)) if (orgIdFor(u) === id) n++;
  return n;
}

// ─── WHERE A NEW CHAMPION STARTS (v6) ───────────────────────────────────
// Each organization carries the level its new athletes join on. A school
// whose squad has already been through two rounds of ICA can be set to
// Level III, so every Squarespace signup from that school lands correctly
// without Coach touching each account.
function orgDefaultLevel(orgId) {
  const o = db.orgs[orgId] || {};
  const n = Number(o.defaultLevel);
  return LEVELS.includes(n) ? n : 1;
}

function orgSummary(o) {
  return Object.assign({}, o, { location: orgLocationOf(o), types: orgTypesOf(o),
    defaultLevel: orgDefaultLevel(o.id),
    athleteCount: orgAthleteCount(o.id), seasonDay: seasonDayOfOrg(o), started: orgStarted(o) });
}
function orgsSummary() {
  return Object.values(db.orgs).map(orgSummary)
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
}
function pushNotification(n) {
  db.notifications.push(n);
  if (db.notifications.length > 500) db.notifications = db.notifications.slice(-500);
}
function newId(prefix) { return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'); }
// ============================================================
// ACADEMY v6 — THREE LEVELS, TASK VIDEOS, CLASS SIGN-UPS,
// ROLL CALL AND REWARD CLEARANCE
//
// Everything below is additive. An existing data file upgrades in
// place on boot: no champion loses a day, a reward, or a message.
// ============================================================

const LEVELS = [1, 2, 3];
function levelOf(u) { const n = Number(u && u.level); return LEVELS.includes(n) ? n : 1; }

// ─── WORD OF THE DAY + JOURNAL PROMPTS ───────────────────────────────────
// Level 1 and Level 2 prompts are a fixed library Coach edits once.
// Level 3 is written week by week from the admin portal, because Level 3
// champions are working on what is in front of them THAT week.
const SEED_WORDS_L1 = [
  'Intention', 'Courage', 'Patience', 'Honesty', 'Discipline', 'Gratitude', 'Focus',
  'Kindness', 'Effort', 'Respect', 'Calm', 'Curiosity', 'Grit', 'Humility'
];
const SEED_PROMPTS_L1 = [
  'What is one thing you want to do on purpose today?',
  'Who is someone you can make smile today, and how?',
  'What is something hard you did anyway?',
  'When did you tell the truth even though it was uncomfortable?',
  'What is one thing you finished today that you wanted to quit?',
  'Name three things you are grateful for right now.',
  'What pulled your focus away today, and how did you come back?'
];
const SEED_PROMPTS_L2 = [
  'What is your reset command phrase, and when did you need it today?',
  'Where did you respond instead of react today?',
  'What did you do today that nobody applauded?',
  'How fast did you recover from your last mistake? What made it faster or slower?',
  'What did you own today that you could have blamed on someone else?',
  'Where did you lead today without being asked?',
  'What is one distraction you noticed before it took you?'
];

// ─── CHARACTER TASKS (the videos live here) ──────────────────────────────
// A task is { id, title, note, video, mins }. `video` is any Vimeo or
// YouTube link Coach pastes; the portal turns it into a player. Switching
// video hosts later is only ever a matter of pasting different links.
const TASK_SLOTS = ['morning', 'afternoon', 'evening'];
const SEED_TASKS = {
  morning: [
    // The first thing a champion finishes every day, before anything else.
    { id: 'am-bed',   title: 'Make your bed',       note: 'The first thing you finish today.',    video: '', mins: 2 },
    { id: 'am-yoga',  title: 'Morning yoga',        note: 'Move before the day moves you.',       video: '', mins: 15 },
    { id: 'am-med',   title: 'Morning meditation',  note: 'Ten quiet minutes, eyes closed.',      video: '', mins: 10 }
  ],
  afternoon: [
    { id: 'pm-vis',   title: 'Visualization meditation', note: 'See it before you do it — before training.', video: '', mins: 10 },
    { id: 'pm-flow',  title: 'Dynamic vinyasa flow',     note: 'Warm the body up before training.',          video: '', mins: 15 }
  ],
  evening: [
    { id: 'ev-yin',   title: 'Yin & restorative flow',   note: 'Slow it all down before bed.',               video: '', mins: 15 },
    { id: 'ev-silent',title: 'Silent meditation',        note: 'No sound. Then say your affirmations.',      video: '', mins: 10 }
  ]
};

function cleanTask(t, i, slot) {
  t = t || {};
  return {
    id: String(t.id || (slot + '-' + i + '-' + Math.random().toString(36).slice(2, 7))).slice(0, 40),
    title: String(t.title || '').slice(0, 120),
    note: String(t.note || '').slice(0, 300),
    video: String(t.video || '').slice(0, 500),
    mins: Math.max(0, Math.min(180, Number(t.mins) || 0))
  };
}
function cleanTaskSet(raw) {
  const out = {};
  for (const slot of TASK_SLOTS) {
    const list = Array.isArray(raw && raw[slot]) ? raw[slot] : [];
    out[slot] = list.slice(0, 12).map((t, i) => cleanTask(t, i, slot)).filter(t => t.title);
  }
  return out;
}

// ─── ISO WEEK KEY ────────────────────────────────────────────────────────
// Level 3 prompts and roll-call confirmations are both filed by ISO week,
// so Friday's progress report can find everything that belongs to it.
function isoWeekKey(d) {
  const dt = (d instanceof Date) ? new Date(d.getTime()) : new Date(String(d) + 'T12:00:00');
  if (isNaN(dt)) return '';
  dt.setHours(12, 0, 0, 0);
  const day = (dt.getDay() + 6) % 7;          // Monday = 0
  dt.setDate(dt.getDate() - day + 3);          // nearest Thursday
  const year = dt.getFullYear();
  const jan4 = new Date(year, 0, 4); jan4.setHours(12, 0, 0, 0);
  const week = 1 + Math.round(((dt - jan4) / 86400000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
  return year + '-W' + String(week).padStart(2, '0');
}

// ─── BOOT MIGRATION ──────────────────────────────────────────────────────
function bootAcademy(db) {
  const a = db.academy = (db.academy && typeof db.academy === 'object') ? db.academy : {};

  // Prompt libraries. Seeded ONCE, keyed on the field being absent — once
  // Coach has edited a list, boot never touches it again, even if emptied.
  a.levels = (a.levels && typeof a.levels === 'object') ? a.levels : {};
  for (const n of LEVELS) {
    const L = a.levels[n] = (a.levels[n] && typeof a.levels[n] === 'object') ? a.levels[n] : {};
    if (!('prompts' in L)) L.prompts = n === 1 ? SEED_PROMPTS_L1.slice() : n === 2 ? SEED_PROMPTS_L2.slice() : [];
    if (!('words' in L))   L.words   = n === 1 ? SEED_WORDS_L1.slice() : [];
    if (!('weekly' in L))  L.weekly  = {};          // Level 3: { 'YYYY-Www': 'prompt' }
    if (!('tasks' in L))   L.tasks   = cleanTaskSet(SEED_TASKS);
    // Make your bed leads the morning on every level. Added once to a live
    // database; if Coach later removes it, boot does not put it back.
    if (!a.bedAdded) {
      const m = (L.tasks && L.tasks.morning) || [];
      if (!m.some(t => t.id === 'am-bed')) {
        m.unshift({ id: 'am-bed', title: 'Make your bed', note: 'The first thing you finish today.', video: '', mins: 2 });
        L.tasks.morning = m;
      }
    }
  }

  a.bedAdded = true;

  // Roll call: { 'YYYY-MM-DD': { eventId: { email: 'present' | 'absent' } } }
  db.rollcall = (db.rollcall && typeof db.rollcall === 'object') ? db.rollcall : {};
  // Class sign-ups live on the event itself: ev.signups = { email: ts }

  // Every champion gets a level, and every reward an explicit clearance shape.
  for (const em of Object.keys(db.users || {})) {
    const u = db.users[em];
    if (!LEVELS.includes(Number(u.level))) u.level = 1;
    u.rewards = Array.isArray(u.rewards) ? u.rewards : [];
    for (const r of u.rewards) {
      // fulfilledOn is the date the PARENT says they actually delivered the
      // reward. Until it is set, the reward stays on the account — which is
      // the whole point: a reward is not cleared by being earned, only by
      // being given.
      if (!('fulfilledOn' in r)) r.fulfilledOn = '';
      if (!('fulfilledNote' in r)) r.fulfilledNote = '';
    }
  }
}

// ─── WHAT THE PORTAL RECEIVES ────────────────────────────────────────────
// Only this champion's own level. A Level 1 child is never handed Level 3's
// prompts, and no champion ever receives another level's task videos.
function academyFor(db, u) {
  const n = levelOf(u);
  const L = (db.academy && db.academy.levels && db.academy.levels[n]) || {};
  const words = Array.isArray(L.words) ? L.words : [];
  const prompts = Array.isArray(L.prompts) ? L.prompts : [];
  const weekly = (L.weekly && typeof L.weekly === 'object') ? L.weekly : {};
  const wk = isoWeekKey(new Date());
  return {
    level: n,
    // Level 1 shows a word of the day above everything else in Intention.
    word: (n === 1 && words.length) ? words[dayIndexFor(u, words.length)] : '',
    prompt: n === 3
      ? String(weekly[wk] || '')                       // Coach writes it that week
      : (prompts.length ? prompts[dayIndexFor(u, prompts.length)] : ''),
    weekKey: wk,
    // The extra question each level carries alongside the journal prompt.
    extra: n === 2
      ? 'Which motivational speeches or videos have you been wanting to watch that make you better?'
      : n === 3
      ? 'How are you using your tools and iPad as resources, or to learn from?'
      : '',
    tasks: cleanTaskSet(L.tasks)
  };
}
// Rotates the library by the champion's own day number so two champions on
// different season clocks are never forced onto the same prompt.
function dayIndexFor(u, len) {
  if (!len) return 0;
  const d = Number(u && u._seasonDay) || Number(u && u.currentDay) || 1;
  return ((d - 1) % len + len) % len;
}

let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(db));
    } catch (e) { console.error('DB save failed:', e.message); }
  }, 250);
}
loadDB();

// ─── EMAIL (Resend; silently no-ops when key absent) ──────────────────────
let lastEmail = { at: null, to: null, ok: null, error: null };
async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) {
    lastEmail = { at: new Date().toISOString(), to, ok: false, error: 'RESEND_API_KEY is not set in Railway Variables — no email was attempted.' };
    console.error('EMAIL SKIPPED: no RESEND_API_KEY');
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.FROM_EMAIL || 'ICA <onboarding@resend.dev>',
        reply_to: process.env.REPLY_TO || 'kolina@heartofourfuturefoundation.com',
        to, subject, html })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data && (data.message || data.error)) || ('Resend returned ' + res.status);
      lastEmail = { at: new Date().toISOString(), to, ok: false, error: msg };
      console.error('EMAIL FAILED to', to, '::', msg);
      return false;
    }
    lastEmail = { at: new Date().toISOString(), to, ok: true, error: null };
    return true;
  } catch (e) {
    lastEmail = { at: new Date().toISOString(), to, ok: false, error: e.message };
    console.error('email failed:', e.message);
    return false;
  }
}
// Admin-editable templates: db.portalConfig.emails = { key: {subject, body} }
function tpl(key, fallbackSubject, fallbackBody, vars) {
  const t = ((db.portalConfig || {}).emails || {})[key] || {};
  let subject = t.subject || fallbackSubject;
  let body = t.body || fallbackBody;
  for (const k of Object.keys(vars || {})) {
    const re = new RegExp('{{\\s*' + k + '\\s*}}', 'g');
    subject = subject.replace(re, vars[k]);
    body = body.replace(re, vars[k]);
  }
  // plain line breaks from the editor become paragraphs
  if (!/<[a-z]/i.test(body)) body = body.split(/\n{2,}/).map(p => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
  return { subject, body };
}

function brandEmail(title, bodyHtml) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;">
    <div style="letter-spacing:.25em;font-size:11px;color:#6B6780;text-transform:uppercase;">Inner Champion Academy</div>
    <h1 style="color:#3A2E7C;font-size:22px;margin:10px 0 16px;">${title}</h1>
    <div style="font-size:15px;line-height:1.6;color:#151320;">${bodyHtml}</div>
    <p style="margin-top:28px;font-size:12px;color:#6B6780;">Heart of Our Future Foundation · Las Vegas, NV<br>"I can and I will, each and every day. Namaste"</p>
  </div>`;
}

// ─── HELPERS ──────────────────────────────────────────────────────────────
// NEVER let a student-facing response carry the coach's weekly readiness
// evaluation. publicUser() is the only door to /api/me, /api/login and
// /api/progress responses, so `evals` is stripped here, once, for all of them.
function publicUser(u) { const { passwordHash, evals, ...rest } = u; return rest; }
function sign(payload) { return jwt.sign(payload, JWT_SECRET, { expiresIn: '90d' }); }
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  try { req.auth = jwt.verify(token, JWT_SECRET); next(); }
  catch (e) { return res.status(401).json({ error: 'Session expired — please log in again' }); }
}
function studentAuth(req, res, next) {
  auth(req, res, () => {
    const u = db.users[req.auth.email];
    if (!u) return res.status(401).json({ error: 'Account not found' });
    req.user = u; next();
  });
}
// ─── THE LOCK (v8) ──────────────────────────────────────────────────────
// Before the season's opening hour, an account is shut, not merely quiet.
// The portal shows a locked screen, and every route that would let a
// champion get ahead refuses here too — so the lock cannot be walked around
// by an old tab, a cached page or a poked URL.
function seasonOpenFor(u) {
  const tz = (u && u.timezone) || DEFAULT_TZ;
  return seasonOnDate(tzDateKey(new Date(), tz), nowHHMM(tz));
}
function lockInfoFor(u) {
  if (seasonOpenFor(u)) return null;
  const tz = (u && u.timezone) || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const nx = nextSeason(today) || seasonOnDate(today);
  return {
    locked: true,
    name: nx ? nx.name : '',
    theme: nx ? nx.theme : '',
    opens: nx ? nx.start : '',
    opensTime: nx ? (nx.startTime || '') : ''
  };
}
// Wrap a student route in this and it is closed while the account is locked.
function seasonGate(req, res, next) {
  const info = lockInfoFor(req.user);
  if (info) return res.status(423).json({ error: 'The Academy has not opened yet', lock: info });
  next();
}
function adminAuth(req, res, next) {
  auth(req, res, () => {
    if (req.auth.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
    next();
  });
}
// Only these fields can be written by the student/parent client:
const PROGRESS_FIELDS = ['codeAccepted','notifyEmail','currentDay','completedDays','streak','dayActivities','rewardPicks','dailyDashboard','chatThread','startDate','timezone'];
// `level` is deliberately NOT here: a champion cannot promote themselves.
// Only Coach moves a champion between levels, from the admin dashboard.

// ─── STUDENT / PARENT ENDPOINTS (match the portal exactly) ────────────────
// Public self-signup is OFF by default: only accounts the admin creates can log in.
// To allow open registration, set Railway variable OPEN_REGISTRATION=true
app.post('/api/register', async (req, res) => {
  if (String(process.env.OPEN_REGISTRATION || '').toLowerCase() !== 'true') {
    return res.status(403).json({ error: "Accounts are created by Coach after enrollment. Email kolina@heartofourfuturefoundation.com to join the Academy!" });
  }
  const { playerName, email, password, timezone } = req.body || {};
  const em = (email || '').trim().toLowerCase();
  if (!playerName || !em || !password) return res.status(400).json({ error: 'Missing name, email, or password' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (db.users[em]) return res.status(409).json({ error: 'An account with that email already exists' });
  const u = {
    email: em, playerName, timezone: timezone || 'America/Los_Angeles',
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString(), status: 'active',
    org: defaultOrgId(),
    currentDay: 1, completedDays: [], streak: 0, dayActivities: [], rewards: [],
    startDate: new Date().toISOString().split('T')[0],
    dailyDashboard: {}, chatThread: [],
    assignedHouseTask: '', parentBulletin: [], ptaLink: db.ptaLink || ''
  };
  db.users[em] = u; saveDB();
  res.json({ token: sign({ email: em }), user: publicUser(u) });
});

app.post('/api/login', async (req, res) => {
  const em = ((req.body || {}).email || '').trim().toLowerCase();
  const u = db.users[em];
  if (!u || !(await bcrypt.compare((req.body || {}).password || '', u.passwordHash)))
    return res.status(401).json({ error: 'Email or password is incorrect' });
  if (u.status === 'previous')
    return res.status(403).json({ error: "This account is no longer active. Email kolina@heartofourfuturefoundation.com to rejoin the Academy!" });
  u.lastLogin = new Date().toISOString(); saveDB();
  res.json({ token: sign({ email: em }), user: withGlobals(u) });
});

function withGlobals(u) {
  const pu = publicUser(u);
  delete pu.evals;                 // belt and braces: the evaluation is coach-only
  pu.ptaLink = db.ptaLink || u.ptaLink || '';
  pu.portalConfig = db.portalConfig || {};
  // The athlete's organization and THEIR season day. `seasonDay` is null when
  // their organization has not started yet — the portal shows a calm
  // "your season starts soon" screen and does not open the daily game.
  pu.org = orgPublic(orgFor(u), u);
  pu.seasonDay = seasonDayFor(u);
  // Families see whether THEY have read each note — never who else has.
  pu.parentBulletin = [...(db.globalBulletin || []), ...(u.parentBulletin || [])]
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .map(n => { const { readBy, ...rest } = n; return Object.assign(rest, { read: !!(readBy && readBy[u.email]) }); });
  // Calendar: null = coach hasn't switched to the new calendar yet (portal uses the old schedule)
  pu.calendarEvents = Array.isArray(db.calendarEvents) ? eventsForUser(u) : null;
  // ─── ACADEMY v6 ─────────────────────────────────────────────────────────
  // This champion's level, their word of the day, their journal prompt and
  // their Character task videos. A champion only ever receives their OWN
  // level — Level 1 never sees Level 3's work.
  u._seasonDay = pu.seasonDay;                 // rotates prompts on their own clock
  // ─── THE ACADEMY YEAR (v7) ────────────────────────────────────────────
  // Which season is live, this week's word, and whether this champion has
  // taken the survey that opens the door.
  {
    const tz = u.timezone || DEFAULT_TZ;
    const today = tzDateKey(new Date(), tz);
    const s = seasonOnDate(today, nowHHMM(tz));
    const nx = s ? null : nextSeason(today);
    // Opening day before the hour: name the season that is about to open,
    // so the screen says "opens at 6am", not "no season".
    const notYet = (!s && !nx) ? seasonOnDate(today) : null;
    pu.season = s ? {
      id: s.id, n: s.n, name: s.name, theme: s.theme, tagline: s.tagline,
      start: s.start, end: s.end,
      day: seasonDayOf(s, today), days: seasonDayCount(s),
      week: Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99),
      weeks: seasonWeekCount(s) || Math.max(1, Math.ceil(seasonDayCount(s) / 7)),
      words: wordsFor(s, today),
      word: wordFor(s, today)
    } : null;
    pu.betweenSeasons = !s;
    const upcoming = nx || notYet;
    pu.nextSeason = upcoming
      ? { name: upcoming.name, theme: upcoming.theme, start: upcoming.start, startTime: upcoming.startTime || '' }
      : null;
    pu.surveyQuestions = questionsOf(s);
    pu.lock = lockInfoFor(u);
    // This week's card, its ticks and how close they are to a line.
    pu.bingo = s ? bingoPublic(u, s, Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99)) : null;
    pu.surveyDone = surveyDone(u, s);
    pu.survey = s ? surveyFor(u, s.id) : null;
  }
  pu.academy = academyFor(db, u);
  pu.level = levelOf(u);
  // Rewards carry their clearance state so the Parents screen can show what
  // is still owed. A reward clears only when a parent records the date they
  // actually gave it.
  pu.rewards = (u.rewards || []).map(r => Object.assign({}, r,
    { fulfilledOn: r.fulfilledOn || '', fulfilledNote: r.fulfilledNote || '' }));
  return pu;
}

// ─── CALENDAR HELPERS ─────────────────────────────────────────────────────
const EVENT_TYPES = ['VEGAS Yoga Class', 'MOVING OUR BODY - ONLINE Yoga Class', 'GROWING OUR BRAIN - art meditations', 'ICA Event', '1:1 LEADER', 'PTA MEETING'];
// Group events with no attendee list are for every active champion; otherwise only listed champions.
function eventIsFor(ev, email) {
  if (!ev) return false;
  if (ev.type === 'PTA MEETING' && !(ev.attendees || []).length) return true;
  if (ev.mode === 'one') return (ev.attendees || [])[0] === email;
  return !(ev.attendees || []).length || ev.attendees.includes(email);
}
function eventsForUser(u) {
  // Families never receive the full attendee list of other people's events.
  return (db.calendarEvents || []).filter(ev => eventIsFor(ev, u.email))
    .map(ev => { const { attendees, ...rest } = ev; return Object.assign(rest, { invitedCount: (attendees || []).length }); });
}
function cleanEvent(body, prev) {
  const b = body || {}, p = prev || {};
  const pick = (k, d) => (k in b ? b[k] : (k in p ? p[k] : d));
  const ev = {
    id: p.id || b.id || newId('ev'),
    type: EVENT_TYPES.includes(pick('type')) ? pick('type') : EVENT_TYPES[0],
    title: String(pick('title', '') || '').slice(0, 140),
    date: String(pick('date', '') || ''),
    start: String(pick('start', '') || ''),
    end: String(pick('end', '') || ''),
    recur: ['none', 'weekly', 'biweekly'].includes(pick('recur')) ? pick('recur') : 'none',
    days: Array.isArray(pick('days')) ? pick('days').map(Number).filter(n => n >= 0 && n <= 6) : [],
    until: String(pick('until', '') || ''),
    skip: Array.isArray(pick('skip')) ? pick('skip').map(String) : [],
    location: String(pick('location', '') || '').slice(0, 200),
    zoomLink: String(pick('zoomLink', '') || '').slice(0, 500),
    mode: pick('mode') === 'one' ? 'one' : 'group',
    attendees: Array.isArray(pick('attendees')) ? pick('attendees').map(e => String(e).toLowerCase()) : [],
    notes: String(pick('notes', '') || '').slice(0, 2000),
    createdAt: p.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ev.date)) return { error: 'Pick a date for the event' };
  if (ev.mode === 'one' && ev.attendees.length !== 1) return { error: 'A 1:1 booking needs exactly one champion' };
  if (ev.recur !== 'none' && !ev.days.length) ev.days = [new Date(ev.date + 'T00:00:00').getDay()];
  return { ev };
}

// ─── CHAT EDIT/DELETE SAFETY ──────────────────────────────────────────────
// The portal saves its whole chatThread through /api/progress. If a family's
// screen still holds a message Coach edited or deleted, re-apply Coach's
// change so a stale copy can never bring it back.
function msgSig(m) { return (m.from || '') + '|' + (m.date || '') + '|' + (m.text || ''); }
function applyChatTombstones(u, thread) {
  if (!Array.isArray(thread)) return thread;
  const dead = new Set(u.chatTombstones || []);
  const edits = u.chatEdits || {};
  return thread.filter(m => !(m && m.from === 'admin' && dead.has(msgSig(m)))).map(m => {
    if (!m || m.from !== 'admin') return m;
    let cur = m, hops = 0;
    while (edits[msgSig(cur)] && hops++ < 10) cur = Object.assign({}, cur, { text: edits[msgSig(cur)], edited: true });
    return cur;
  });
}

app.get('/api/me', studentAuth, (req, res) => {
  if (req.user.status === 'previous') return res.status(403).json({ error: 'This account is no longer active.' });
  req.user.lastSeen = new Date().toISOString(); saveDB();
  res.json({ user: withGlobals(req.user) });
});

app.put('/api/progress', studentAuth, (req, res) => {
  // Timezone may still be saved while locked — it is how the portal tells us
  // which clock to open the doors on. Everything else waits.
  if (lockInfoFor(req.user)) {
    const b = req.body || {};
    if (typeof b.timezone === 'string' && b.timezone) { req.user.timezone = b.timezone; saveDB(); }
    return res.status(423).json({ error: 'The Academy has not opened yet', lock: lockInfoFor(req.user) });
  }
  for (const k of PROGRESS_FIELDS) if (k in (req.body || {})) req.user[k] = req.body[k];
  if ('chatThread' in (req.body || {})) req.user.chatThread = applyChatTombstones(req.user, req.user.chatThread);
  req.user.lastSeen = new Date().toISOString();
  saveDB(); res.json({ ok: true });
});

// RSVP: champion/parent answers one event occurrence. key = 'YYYY-MM-DD|eventId'
// answer = 'yes' | 'no' | null (clear). Stored in the same dailyDashboard._rsvps
// (yes only — what roll call reads) + _rsvpAnswered (yes/no) the portal already uses.
app.post('/api/rsvp', studentAuth, (req, res) => {
  const { key, answer } = req.body || {};
  if (!key || !/^\d{4}-\d{2}-\d{2}\|/.test(key)) return res.status(400).json({ error: 'Missing event key' });
  const dash = req.user.dailyDashboard = req.user.dailyDashboard || {};
  dash._rsvps = dash._rsvps || {}; dash._rsvpAnswered = dash._rsvpAnswered || {};
  if (answer === 'yes') { dash._rsvps[key] = true; dash._rsvpAnswered[key] = 'yes'; }
  else if (answer === 'no') { delete dash._rsvps[key]; dash._rsvpAnswered[key] = 'no'; }
  else { delete dash._rsvps[key]; delete dash._rsvpAnswered[key]; }
  saveDB(); res.json({ ok: true });
});

// Bulletin read receipt from the Parents screen
app.post('/api/bulletin/:id/read', studentAuth, (req, res) => {
  const n = (db.globalBulletin || []).find(x => x.id === req.params.id);
  if (!n) return res.status(404).json({ error: 'Note not found' });
  n.readBy = n.readBy || {};
  n.readBy[req.user.email] = Date.now();
  saveDB(); res.json({ ok: true });
});

app.post('/api/reward', studentAuth, seasonGate, (req, res) => {
  req.user.rewards = req.user.rewards || [];
  req.user.rewards.push(req.body || {});
  saveDB(); res.json({ ok: true });
});

app.post('/api/address', studentAuth, (req, res) => {
  req.user.certificateAddress = req.body || {};
  saveDB(); res.json({ ok: true });
});

// Parent/champion pinged a message (thread itself syncs via /api/progress).
app.post('/api/message', studentAuth, (req, res) => {
  // `from` says who in the family wrote it ('parent' | 'child'); older portals omit it.
  const who = ((req.body || {}).from === 'child') ? 'child' : 'parent';
  db.notifications.push({ type: 'message', email: req.user.email, name: req.user.playerName,
    from: who,
    text: ((req.body || {}).text || '').slice(0, 2000), ts: Date.now() });
  if (db.notifications.length > 500) db.notifications = db.notifications.slice(-500);
  saveDB(); res.json({ ok: true });
});

// ─── PASSWORD RESET ───────────────────────────────────────────────────────
app.post('/api/forgot-password', async (req, res) => {
  const em = ((req.body || {}).email || '').trim().toLowerCase();
  res.json({ ok: true }); // always OK — never reveal whether an account exists
  const u = db.users[em]; if (!u) return;
  const tok = crypto.randomBytes(24).toString('hex');
  db.resets[tok] = { email: em, exp: Date.now() + 1000 * 60 * 60 }; saveDB();
  const link = (PORTAL_URL ? PORTAL_URL : '') + '#reset=' + tok;
  await sendEmail(em, 'Reset your Inner Champion Academy password',
    brandEmail('Reset your password',
      `<p>Hi! A password reset was requested for ${u.playerName}'s account.</p>
       <p>${PORTAL_URL ? `<a href="${link}" style="background:#3A2E7C;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;">Reset password</a>` : `Your reset code is: <b>${tok}</b>`}</p>
       <p>This ${PORTAL_URL ? 'link' : 'code'} expires in 1 hour. If you didn't ask for this, you can ignore this email.</p>`));
});

app.post('/api/reset-password', async (req, res) => {
  const { token: tok, password } = req.body || {};
  const r = db.resets[tok];
  if (!r || r.exp < Date.now()) return res.status(400).json({ error: 'That reset link is invalid or expired' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  db.users[r.email].passwordHash = await bcrypt.hash(password, 10);
  delete db.resets[tok]; saveDB();
  res.json({ ok: true });
  sendEmail(r.email, 'Your Inner Champion Academy password was changed',
    brandEmail('Password changed', '<p>Your portal password was just changed. If this wasn\'t you, reply to this email right away.</p>'));
});

// ─── ADMIN ────────────────────────────────────────────────────────────────
app.post('/api/admin/login', (req, res) => {
  const em = ((req.body || {}).email || '').trim().toLowerCase();
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return res.status(500).json({ error: 'Admin login not configured (set ADMIN_EMAIL and ADMIN_PASSWORD)' });
  if (em !== ADMIN_EMAIL || (req.body || {}).password !== ADMIN_PASSWORD)
    return res.status(401).json({ error: 'Email or password is incorrect' });
  res.json({ token: sign({ email: em, role: 'admin' }) });
});

// Admin creates a champion account directly (share the credentials with the family)
app.post('/api/admin/students', adminAuth, async (req, res) => {
  const { playerName, email, password, timezone } = req.body || {};
  const em = (email || '').trim().toLowerCase();
  if (!playerName || !em || !password) return res.status(400).json({ error: 'Missing name, email, or password' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (db.users[em]) return res.status(409).json({ error: 'An account with that email already exists' });
  // Which organization this athlete joins (their season clock comes from it)
  const wantOrg = String((req.body || {}).org || '').trim();
  if (wantOrg && !db.orgs[wantOrg]) return res.status(400).json({ error: 'That organization does not exist' });
  // Which level this champion starts on. Coach sets it at enrolment, because
  // an athlete arriving after two rounds of ICA does not belong on Level I.
  // Falls back to the organization's own default, then Level I.
  const wantLevel = Number((req.body || {}).level);
  const startLevel = LEVELS.includes(wantLevel)
    ? wantLevel
    : orgDefaultLevel(wantOrg || defaultOrgId());
  db.users[em] = {
    email: em, playerName, timezone: timezone || 'America/Los_Angeles',
    passwordHash: await bcrypt.hash(password, 10),
    createdAt: new Date().toISOString(), createdByAdmin: true, status: 'active',
    org: wantOrg || defaultOrgId(), level: startLevel,
    currentDay: 1, completedDays: [], streak: 0, dayActivities: [], rewards: [],
    startDate: new Date().toISOString().split('T')[0],
    dailyDashboard: {}, chatThread: [],
    assignedHouseTask: '', parentBulletin: []
  };
  saveDB();
  res.json({ ok: true, email: em, level: startLevel });
  {
    const t = tpl('welcome',
      'Welcome to the Inner Champion Academy Portal!',
      `<p>Your champion's portal account is ready.</p>
       <p><b>Website:</b> {{portal}}<br><b>Email:</b> {{email}}<br><b>Temporary password:</b> {{password}}</p>
       <p>Log in together and set up your first day — daily tasks, journal, class RSVPs, and messages with Coach are all inside.</p>`,
      { name: playerName, email: em, password, portal: PORTAL_URL || 'the ICA portal' });
    sendEmail(em, t.subject, brandEmail('Welcome, ' + playerName + '!', t.body));
  }
});

// Roster with per-student summary
app.get('/api/admin/students', adminAuth, (req, res) => {
  const today = new Date().toLocaleDateString('en-CA');
  const students = Object.values(db.users).map(u => {
    const d = (u.dailyDashboard || {})[today] || {};
    const tasksDone = Object.values(d.tasks || {}).filter(Boolean).length;
    const thread = u.chatThread || [];
    const last = thread[thread.length - 1];
    const org = orgFor(u);
    return {
      email: u.email, playerName: u.playerName, timezone: u.timezone,
      // Where this athlete's organization meets and what kind of program it
      // is, carried on the row itself so the roster can filter by program type
      // without a second lookup.
      org: orgIdFor(u), orgName: (org && org.name) || '',
      orgLocation: orgLocationOf(org), orgTypes: orgTypesOf(org),
      seasonDay: seasonDayFor(u),
      status: u.status || 'active', notes: u.notes || '', birthYear: u.birthYear || null,
      createdAt: u.createdAt, lastSeen: u.lastSeen || u.lastLogin || u.createdAt,
      currentDay: u.currentDay, streak: u.streak,
      todayColor: d.color || null, todayWin: String(d.win || '').trim() || null,
      todayScreen: d.screen || null, todayTasksDone: tasksDone, todayBreath: d.breath || 0,
      todayJournal: !!(d.journal || '').trim(), affirmDone: (d.affirm || 0) >= 3,
      subjects: (u.dailyDashboard && u.dailyDashboard._subjects) || [],
      rsvps: (u.dailyDashboard && u.dailyDashboard._rsvps) || {},
      rsvpAnswered: (u.dailyDashboard && u.dailyDashboard._rsvpAnswered) || {},
      archived: !!db.msgMeta.archived[u.email],
      rewardsCount: (u.rewards || []).length,
      assignedHouseTask: u.assignedHouseTask || '',
      lastMessage: last ? { from: last.from, text: last.text, date: last.date } : null,
      unread: last ? last.from === 'parent' && !u.adminReadTs || (last && last.from === 'parent' && (u.adminReadTs || 0) < (thread.length)) : false,
      threadLen: thread.length
    };
  });
  // Each organization keeps its own season day; the orgs summary rides along so
  // the dashboard can render its filters without a second call. seasonStart /
  // seasonDay stay here for older dashboards.
  saveDB();   // reading the roster heals any athlete whose org went missing
  res.json({ students, notifications: db.notifications.slice(-50).reverse(), attendance: db.attendance || {},
    orgs: orgsSummary(), defaultOrgId: defaultOrgId(),
    seasonStart: seasonStartStr(), seasonDay: seasonDayNow(), seasonDays: SEASON_DAYS });
});

// Full student detail
app.get('/api/admin/students/:email', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  u.adminReadTs = (u.chatThread || []).length; saveDB();
  res.json({ student: Object.assign(publicUser(u), { org: orgIdFor(u), orgName: (orgFor(u) || {}).name || '',
      orgLocation: orgLocationOf(orgFor(u)), orgTypes: orgTypesOf(orgFor(u)), seasonDay: seasonDayFor(u) }),
    orgs: orgsSummary(), defaultOrgId: defaultOrgId() });
});

// Set per-student fields (house task, etc.)
app.put('/api/admin/students/:email', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const allowed = ['assignedHouseTask', 'playerName', 'status', 'notes', 'birthYear'];
  const taskChanged = ('assignedHouseTask' in (req.body || {})) && req.body.assignedHouseTask && req.body.assignedHouseTask !== u.assignedHouseTask;
  for (const k of allowed) if (k in (req.body || {})) u[k] = req.body[k];
  saveDB(); res.json({ ok: true });
  if (taskChanged && u.notifyEmail !== false) {
    const t = tpl('houseTask', "Today's house task for {{name}}",
      `<p>Coach posted a house task for {{name}}:</p>
       <p style="background:#F8E8A6;padding:12px 16px;border-radius:8px;"><b>{{task}}</b></p>
       <p>It's waiting in the After School section of My Day.</p>`,
      { name: u.playerName, task: req.body.assignedHouseTask });
    sendEmail(u.email, t.subject, brandEmail("Today's house task", t.body));
  }
});

// Change the email on an account (it is also the login, so the record moves)
app.put('/api/admin/students/:email/email', adminAuth, async (req, res) => {
  const oldEm = (req.params.email || '').toLowerCase();
  const newEm = (((req.body || {}).email) || '').trim().toLowerCase();
  const u = db.users[oldEm];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  if (!newEm || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(newEm)) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (newEm === oldEm) return res.status(400).json({ error: 'That is already the email on file' });
  if (db.users[newEm]) return res.status(409).json({ error: 'Another champion already uses that email' });

  // move the record, keeping every bit of history
  u.email = newEm;
  u.previousEmails = (u.previousEmails || []).concat([{ email: oldEm, changedAt: new Date().toISOString() }]);
  db.users[newEm] = u;
  delete db.users[oldEm];

  // carry attendance marks across
  for (const key of Object.keys(db.attendance || {})) {
    if (db.attendance[key] && db.attendance[key][oldEm]) {
      delete db.attendance[key][oldEm];
      db.attendance[key][newEm] = true;
    }
  }
  // ...and calendar invites, bulletin read receipts, archive flag + folders
  for (const ev of (db.calendarEvents || [])) ev.attendees = (ev.attendees || []).map(e => e === oldEm ? newEm : e);
  for (const n of (db.globalBulletin || [])) if (n.readBy && n.readBy[oldEm]) { n.readBy[newEm] = n.readBy[oldEm]; delete n.readBy[oldEm]; }
  if (db.msgMeta.archived[oldEm]) { db.msgMeta.archived[newEm] = true; delete db.msgMeta.archived[oldEm]; }
  for (const f of db.msgMeta.folders) f.members = (f.members || []).map(e => e === oldEm ? newEm : e);
  saveDB();
  res.json({ ok: true, email: newEm });

  const newPw = (req.body || {}).password;
  const t = tpl('emailChanged', 'Your Inner Champion Academy login email was updated',
    `<p>Hi! The login email for <b>{{name}}</b> was updated by Coach.</p>
     <p><b>Website:</b> {{portal}}<br><b>New login email:</b> {{email}}</p>
     <p>Use this address from now on. Your password has not changed{{pwnote}}.</p>`,
    { name: u.playerName, email: newEm, portal: PORTAL_URL || 'the ICA portal', pwnote: newPw ? ' — unless Coach sent you a new one separately' : '' });
  sendEmail(newEm, t.subject, brandEmail('Your login email was updated', t.body));
});

// Reply into a family's thread
app.post('/api/admin/students/:email/message', adminAuth, async (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const text = ((req.body || {}).text || '').slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'Empty message' });
  u.chatThread = u.chatThread || [];
  u.chatThread.push({ from: 'admin', to: ((req.body || {}).to === 'child' ? 'child' : 'parent'), text, date: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) });
  u.adminReadTs = u.chatThread.length;
  saveDB();
  if ((req.body || {}).email !== false && u.notifyEmail !== false && (req.body || {}).to !== 'child') {
    const t = tpl('coachMessage', 'New message from Coach — Inner Champion Academy',
      `<p>{{message}}</p><p>Reply any time in the Parents section of the portal.</p>`,
      { name: u.playerName, message: text });
    await sendEmail(u.email, t.subject, brandEmail('New message from Coach', t.body));
  }
  res.json({ ok: true });
});

// Send one message into several family threads at once (parents only)
app.post('/api/admin/message-group', adminAuth, async (req, res) => {
  const emails = ((req.body || {}).emails || []).map(e => String(e).toLowerCase());
  const text = (((req.body || {}).text) || '').slice(0, 2000);
  const alsoEmail = (req.body || {}).email !== false;
  if (!emails.length) return res.status(400).json({ error: 'Pick at least one family' });
  if (!text) return res.status(400).json({ error: 'Write a message first' });
  const stamp = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let delivered = 0, mailed = 0;
  for (const em of emails) {
    const u = db.users[em];
    if (!u) continue;
    u.chatThread = u.chatThread || [];
    u.chatThread.push({ from: 'admin', to: ((req.body || {}).to === 'child' ? 'child' : 'parent'), text, date: stamp, group: true });
    u.adminReadTs = u.chatThread.length;
    delivered++;
    if (alsoEmail && u.notifyEmail !== false && ((req.body||{}).to !== 'child')) {
      const t = tpl('coachMessage', 'New message from Coach — Inner Champion Academy',
        `<p>{{message}}</p><p>Reply any time in the Parents section of the portal.</p>`,
        { name: u.playerName, message: text });
      if (await sendEmail(u.email, t.subject, brandEmail('New message from Coach', t.body))) mailed++;
    }
  }
  saveDB();
  res.json({ ok: true, delivered, mailed });
});

// Bulletin: post to all families (optionally email it)
app.post('/api/admin/bulletin', adminAuth, async (req, res) => {
  const text = ((req.body || {}).text || '').slice(0, 4000);
  if (!text) return res.status(400).json({ error: 'Empty note' });
  const note = { id: newId('b'), text, date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), ts: Date.now(), emailed: false, readBy: {} };
  let sent = 0;
  if ((req.body || {}).email !== false) {
    for (const u of Object.values(db.users)) {
      if (u.notifyEmail === false) continue;
      const t = tpl('bulletin', 'ICA Parent Bulletin — note from Coach', `<p>{{message}}</p>`, { name: u.playerName, message: text });
      if (await sendEmail(u.email, t.subject, brandEmail('Parent Bulletin', t.body))) sent++;
    }
    note.emailed = sent > 0;
  }
  db.globalBulletin = db.globalBulletin || [];
  db.globalBulletin.unshift(note);
  // Keep up to 100 notes. Notes are only removed by Coach (after every parent has read them).
  db.globalBulletin = db.globalBulletin.slice(0, 100);
  saveDB();
  res.json({ ok: true, emailed: note.emailed, sent, id: note.id });
});

// Bulletin list with read receipts. "Active parents" = one per active champion account.
function activeEmails() { return Object.values(db.users).filter(u => (u.status || 'active') === 'active').map(u => u.email); }
function bulletinSummary(n) {
  const active = activeEmails();
  const readBy = n.readBy || {};
  const read = active.filter(e => readBy[e]);
  return { id: n.id, text: n.text, date: n.date, ts: n.ts, emailed: n.emailed,
    readCount: read.length, activeCount: active.length, readBy: read,
    pending: active.filter(e => !readBy[e]), canDelete: read.length >= active.length };
}
app.get('/api/admin/bulletin', adminAuth, (req, res) => {
  res.json({ bulletins: (db.globalBulletin || []).slice().sort((a, b) => (b.ts || 0) - (a.ts || 0)).map(bulletinSummary) });
});
// Deleting is only allowed once 100% of active parents confirmed they read it.
app.delete('/api/admin/bulletin/:id', adminAuth, (req, res) => {
  const i = (db.globalBulletin || []).findIndex(x => x.id === req.params.id);
  if (i === -1) return res.status(404).json({ error: 'Note not found' });
  const sum = bulletinSummary(db.globalBulletin[i]);
  if (!sum.canDelete) return res.status(409).json({ error: 'Waiting on ' + sum.pending.length + ' of ' + sum.activeCount + ' parents to confirm they have read this note.' });
  db.globalBulletin.splice(i, 1);
  saveDB(); res.json({ ok: true });
});

// Roll call: mark who actually attended a class. key = 'YYYY-MM-DD|slotId'
app.put('/api/admin/attendance', adminAuth, (req, res) => {
  const { key, email, present } = req.body || {};
  if (!key || !email) return res.status(400).json({ error: 'Missing key or email' });
  db.attendance = db.attendance || {};
  db.attendance[key] = db.attendance[key] || {};
  if (present) db.attendance[key][email.toLowerCase()] = true;
  else delete db.attendance[key][email.toLowerCase()];
  saveDB(); res.json({ ok: true });
});

// Season prep reminder (shown in the dashboard, emailable to the coach)
app.get('/api/admin/season-reminder', adminAuth, (req, res) => {
  const now = new Date();
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = last - now.getDate();
  res.json({
    daysLeftInMonth: daysLeft,
    due: daysLeft <= 7,
    dismissedFor: db.seasonReminderDismissed || null,
    monthKey: now.getFullYear() + '-' + (now.getMonth() + 1)
  });
});
app.post('/api/admin/season-reminder', adminAuth, async (req, res) => {
  const body = req.body || {};
  if (body.dismiss) { db.seasonReminderDismissed = body.monthKey || null; saveDB(); return res.json({ ok: true, dismissed: true }); }
  const to = ADMIN_EMAIL;
  const ok = await sendEmail(to, 'Time to prep the next ICA season',
    brandEmail('Next season prep',
      `<p>The month is nearly over — time to plan the next 8–16 weeks of Inner Champion Academy classes.</p>
       <ul>
         <li>Choose the next 8-week mobility topic</li>
         <li>Refresh the 3 yoga drills for the month</li>
         <li>Update journal prompts for the new curriculum</li>
         <li>Confirm class times and post the live class links</li>
         <li>Open registration and message current families</li>
       </ul>`));
  res.json({ ok: true, emailed: ok, to });
});

// Email diagnostics for the admin dashboard
app.get('/api/admin/email-status', adminAuth, (req, res) => {
  res.json({
    hasKey: !!process.env.RESEND_API_KEY,
    from: process.env.FROM_EMAIL || 'ICA <onboarding@resend.dev>',
    usingSharedSender: !process.env.FROM_EMAIL,
    replyTo: process.env.REPLY_TO || 'kolina@heartofourfuturefoundation.com',
    portalUrl: PORTAL_URL || null,
    lastEmail
  });
});

app.post('/api/admin/email-test', adminAuth, async (req, res) => {
  const to = ((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Enter an email address to test' });
  const ok = await sendEmail(to, 'ICA test email',
    brandEmail('Test email', '<p>If you can read this, your Inner Champion Academy emails are working. 🎉</p>'));
  res.json({ ok, lastEmail });
});

// ── JOURNEY REPORT + RESET ────────────────────────────────────────────────
function buildReport(u, includeDates) {
  const filterSet = Array.isArray(includeDates) && includeDates.length ? new Set(includeDates) : null;
  const dash = u.dailyDashboard || {};
  const dayKeys = Object.keys(dash).filter(k => /^\d{4}-/.test(k)).sort();
  const journals = [];
  let taskTicks = 0, colorDays = 0, affirmDays = 0, breathMins = 0, breathDays = 0;
  for (const k of dayKeys) {
    const d = dash[k] || {};
    if (d.breath) { breathMins += d.breath; breathDays++; }
    taskTicks += Object.values(d.tasks || {}).filter(Boolean).length;
    if (d.color || String(d.win || '').trim()) colorDays++;   // `win` replaced `color`; count either
    if ((d.affirm || 0) >= 3) affirmDays++;
    if (((d.journal || '').trim() || (d.learned || '').trim() || String(d.win || '').trim()) && (!filterSet || filterSet.has(k)))
      journals.push({ date: k, journal: (d.journal || '').trim(), learned: (d.learned || '').trim(), color: d.color || null, win: String(d.win || '').trim() });
  }
  // class attendance
  let confirmed = 0, attended = 0;
  for (const key of Object.keys(u.dailyDashboard && u.dailyDashboard._rsvps || {})) confirmed++;
  for (const key of Object.keys(db.attendance || {})) if ((db.attendance[key] || {})[u.email]) attended++;
  const rewards = u.rewards || [];
  const esc = t => String(t == null ? '' : t).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));

  const html = `
    <p><b>${esc(u.playerName)}</b> — Inner Champion Academy journey report<br>
    <span style="color:#6B6780">Started ${u.startDate || (u.createdAt || '').split('T')[0]} · report generated ${new Date().toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'})}</span></p>
    <table style="width:100%;border-collapse:collapse;margin:18px 0;font-size:14px">
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Days completed</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${(u.completedDays || []).length} of 62</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Longest streak</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${u.streak || 0} days</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Daily tasks checked off</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${taskTicks}</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Days affirmation said ×3</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${affirmDays}</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Breathwork / meditation</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${breathMins} min across ${breathDays} days</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">School check-ins</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${colorDays}</b></td></tr>
      <tr><td style="padding:7px 0;border-bottom:1px solid #EEEBFA">Classes attended / confirmed</td><td align="right" style="padding:7px 0;border-bottom:1px solid #EEEBFA"><b>${attended} / ${confirmed}</b></td></tr>
      <tr><td style="padding:7px 0">Rewards earned</td><td align="right" style="padding:7px 0"><b>${rewards.length}</b></td></tr>
    </table>
    <h3 style="color:#3A2E7C;font-size:15px;letter-spacing:.08em;text-transform:uppercase;margin:22px 0 8px">Rewards &amp; reflections</h3>
    ${rewards.length ? rewards.map(r => `<p style="margin:0 0 10px"><b>${esc(r.reward)}</b> <span style="color:#6B6780">· ${esc(r.weekOrPhase)}</span>${r.reflection ? `<br><i>"${esc(r.reflection)}"</i>` : ''}</p>`).join('') : '<p style="color:#6B6780">None recorded.</p>'}
    <h3 style="color:#3A2E7C;font-size:15px;letter-spacing:.08em;text-transform:uppercase;margin:22px 0 8px">Journal &amp; check-ins</h3>
    ${journals.length ? journals.map(j => `<p style="margin:0 0 10px"><b style="color:#6B6780;font-size:12px">${j.date}</b>${j.win ? `<br>Win of the day: ${esc(j.win)}` : ''}${j.learned ? `<br>Learned: ${esc(j.learned)}` : ''}${j.journal ? `<br><i>${esc(j.journal)}</i>` : ''}</p>`).join('') : '<p style="color:#6B6780">None recorded.</p>'}
    <p style="margin-top:24px">Every word above was written by ${esc(u.playerName)}. Keep this — it's the record of who they were becoming.</p>`;
  return { html, stats: { breathMins, breathDays, daysCompleted: (u.completedDays || []).length, streak: u.streak || 0, taskTicks, affirmDays, colorDays, attended, confirmed, rewards: rewards.length, journalEntries: journals.length } };
}

app.get('/api/admin/students/:email/entries', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const dash = u.dailyDashboard || {};
  const entries = Object.keys(dash).filter(k => /^\d{4}-/.test(k)).sort().reverse().map(k => {
    const d = dash[k] || {};
    return {
      date: k,
      journal: (d.journal || '').trim(),
      learned: (d.learned || '').trim(),
      win: String(d.win || '').trim(),
      screen: d.screen || null,
      subjLearned: d.subjLearned || {},
      color: d.color || null,
      breath: d.breath || 0,
      tasksDone: Object.values(d.tasks || {}).filter(Boolean).length,
      affirm: (d.affirm || 0) >= 3
    };
  }).filter(e => e.journal || e.learned || e.win || e.color || e.breath || e.tasksDone || e.screen);
  const messages = (u.chatThread || []).filter(m => m.from === 'parent');
  const reflections = (u.rewards || []).filter(r => (r.reflection || '').trim())
    .map(r => ({ reward: r.reward, weekOrPhase: r.weekOrPhase, reflection: r.reflection, date: r.date }));
  res.json({ entries, messages, reflections });
});

app.get('/api/admin/students/:email/report', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const r = buildReport(u);
  res.json({ html: r.html, stats: r.stats, reportSentAt: u.reportSentAt || null });
});

app.post('/api/admin/students/:email/report', adminAuth, async (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const r = buildReport(u, (req.body || {}).include);
  const note = ((req.body || {}).note || '').trim();
  const body = (note ? `<p>${note.replace(/\n/g, '<br>')}</p>` : '') + r.html;
  const ok = await sendEmail(u.email, u.playerName + "'s Inner Champion Academy journey report",
    brandEmail(u.playerName + "'s journey", body));
  u.reportSentAt = new Date().toISOString();
  saveDB();
  res.json({ ok: true, emailed: ok, reportSentAt: u.reportSentAt });
});

// Admin-only: archive the finished journey and start a fresh 62 days
app.post('/api/admin/students/:email/reset', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  if (!u.reportSentAt && !(req.body || {}).force)
    return res.status(409).json({ error: 'No journey report has been sent yet. Send the report first, or confirm to reset anyway.' });
  const dash = u.dailyDashboard || {};
  u.archives = u.archives || [];
  u.archives.push({
    endedAt: new Date().toISOString(), startDate: u.startDate,
    completedDays: u.completedDays || [], streak: u.streak || 0,
    rewards: u.rewards || [], dayActivities: u.dayActivities || [],
    dailyDashboard: dash, reportSentAt: u.reportSentAt || null
  });
  if (u.archives.length > 6) u.archives = u.archives.slice(-6);
  // fresh journey; keep the family's classes, RSVP habits and message thread
  u.currentDay = 1; u.completedDays = []; u.streak = 0; u.dayActivities = []; u.rewards = [];
  u.startDate = new Date().toISOString().split('T')[0];
  u.reportSentAt = null;
  u.dailyDashboard = { _subjects: dash._subjects || [], _rsvps: dash._rsvps || {} };
  saveDB();
  res.json({ ok: true, round: u.archives.length + 1 });
});

// Nudge families to confirm their class attendance in the portal
app.post('/api/admin/rsvp-reminder', adminAuth, async (req, res) => {
  const only = (req.body || {}).email ? [(req.body.email || '').toLowerCase()] : null;
  let sent = 0, skipped = 0;
  for (const u of Object.values(db.users)) {
    if (only && !only.includes(u.email)) continue;
    if ((u.status || 'active') !== 'active' || u.notifyEmail === false) { skipped++; continue; }
    const t = tpl('rsvpReminder', 'Please confirm this week\'s classes — Inner Champion Academy',
      `<p>Hi! A quick reminder to open the portal with {{name}} and tap <b>"I'll be there"</b> on the classes they plan to attend this week.</p>
       <p>Confirming their own classes is part of the practice — it teaches responsibility and it helps Coach plan each session.</p>
       <p><b>Portal:</b> {{portal}} → tap <b>📅 Schedule</b></p>`,
      { name: u.playerName, portal: PORTAL_URL || 'the ICA portal' });
    if (await sendEmail(u.email, t.subject, brandEmail('Confirm your classes', t.body))) sent++;
  }
  res.json({ ok: true, sent, skipped });
});

// Portal content config: task lists, drills, prompts, live-class links (admin-editable)
app.get('/api/admin/config', adminAuth, (req, res) => res.json({
  config: Object.assign({}, db.portalConfig || {}, { seasonStart: seasonStartStr() }),
  seasonDay: seasonDayNow(), seasonDays: SEASON_DAYS }));
app.put('/api/admin/config', adminAuth, async (req, res) => {
  const prev = db.portalConfig || {};
  const body = Object.assign({}, req.body || {});
  // The shared season start drives EVERY champion's day number, so a bad
  // value is rejected rather than quietly moving the whole Academy.
  if ('seasonStart' in body) {
    if (!isSeasonDate(body.seasonStart))
      return res.status(400).json({ error: 'seasonStart must be a real date in YYYY-MM-DD form (e.g. 2026-09-04).' });
  }
  db.portalConfig = Object.assign({}, prev, body);
  if (!isSeasonDate(db.portalConfig.seasonStart)) db.portalConfig.seasonStart = DEFAULT_SEASON_START;
  saveDB(); res.json({ ok: true, seasonStart: db.portalConfig.seasonStart, seasonDay: seasonDayNow() });
  // Tell families when a live class link is newly posted or changed
  const links = [];
  if (body.growingLink && body.growingLink !== prev.growingLink) links.push(['🧠 Growing Our Brain', body.growingLink, 'creative meditation + creative work']);
  if (body.movingLink && body.movingLink !== prev.movingLink) links.push(['🤸 Moving Our Body', body.movingLink, 'live class · Saturdays & Sundays 7:00 AM PST']);
  if (!links.length) return;
  const html = links.map(l => `<p><b>${l[0]}</b><br><span style="color:#6B6780">${l[2]}</span><br><a href="${l[1]}">${l[1]}</a></p>`).join('');
  for (const u of Object.values(db.users)) {
    if (u.notifyEmail === false) continue;
    await sendEmail(u.email, 'Live class link posted — Inner Champion Academy',
      brandEmail('Join us live', html + '<p>The buttons are also at the top of My Day in the portal.</p>'));
  }
});

// PTA link for everyone
app.put('/api/admin/pta', adminAuth, async (req, res) => {
  const link = ((req.body || {}).link || '').trim();
  const changed = link && link !== db.ptaLink;
  db.ptaLink = link;
  saveDB(); res.json({ ok: true });
  if (!changed) return;
  for (const u of Object.values(db.users)) {
    if (u.notifyEmail === false) continue;
    await sendEmail(u.email, 'PTA meeting link — Inner Champion Academy',
      brandEmail('Friday PTA meeting',
        `<p>Here's the link for our next PTA meeting (every other Friday, 9:00 AM PST):</p>
         <p><a href="${link}">${link}</a></p>
         <p>It's also in the Parents section of the portal.</p>`));
  }
});

// Admin resets a family's password directly
app.post('/api/admin/students/:email/reset-password', adminAuth, async (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const pw = (req.body || {}).password;
  if (!pw || pw.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  u.passwordHash = await bcrypt.hash(pw, 10); saveDB();
  res.json({ ok: true });
  const t = tpl('passwordChanged', 'Your Inner Champion Academy login was updated',
    `<p>Hi! The portal password for <b>{{name}}</b> was just updated by Coach.</p>
     <p><b>Website:</b> {{portal}}<br><b>Email:</b> {{email}}<br><b>New password:</b> {{password}}</p>
     <p>Log in any time to pick up where your champion left off.</p>`,
    { name: u.playerName, email: u.email, password: pw, portal: PORTAL_URL || 'the ICA portal' });
  sendEmail(u.email, t.subject, brandEmail('Your login was updated', t.body));
});

// ══════════════════════════════════════════════════════════════════════════
// ORGANIZATIONS (admin)  —  each one runs its own 62-day season
// ══════════════════════════════════════════════════════════════════════════
app.get('/api/admin/orgs', adminAuth, (req, res) => {
  saveDB();   // reading heals any athlete whose org went missing
  res.json({ orgs: orgsSummary(), defaultOrgId: defaultOrgId(), seasonDays: SEASON_DAYS });
});

app.post('/api/admin/orgs', adminAuth, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Name the organization' });
  let seasonStart = '';
  if ('seasonStart' in b && b.seasonStart !== '' && b.seasonStart != null) {
    if (!isSeasonDate(b.seasonStart))
      return res.status(400).json({ error: 'seasonStart must be a real date in YYYY-MM-DD form (e.g. 2026-09-04), or empty until you know it.' });
    seasonStart = b.seasonStart;
  }
  // An unknown program type is rejected before anything is created.
  const t = normalizeOrgTypes('types' in b ? b.types : []);
  if (!t.ok) return res.status(400).json({ error: orgTypesError(t.bad) });
  const location = cleanOrgLocation('location' in b ? b.location : '');
  const base = slugOrgId(b.id || name);
  if (!base) return res.status(400).json({ error: 'That name has no letters or numbers to make an id from' });
  let id = base, n = 2;
  while (db.orgs[id]) id = (base + '-' + n++).slice(0, 40);
  const dl = LEVELS.includes(Number(b.defaultLevel)) ? Number(b.defaultLevel) : 1;
  db.orgs[id] = { id, name, location, types: t.types, seasonStart, seasonDays: SEASON_DAYS, defaultLevel: dl, active: true, createdAt: new Date().toISOString() };
  saveDB();
  res.json({ ok: true, org: orgSummary(db.orgs[id]), defaultOrgId: defaultOrgId() });
});

app.put('/api/admin/orgs/:id', adminAuth, (req, res) => {
  const o = db.orgs[req.params.id];
  if (!o) return res.status(404).json({ error: 'Organization not found' });
  const b = req.body || {};
  // A bad date would move a whole school's day number, so it is rejected
  // outright and NOTHING on the record changes.
  if ('seasonStart' in b) {
    if (b.seasonStart === '' || b.seasonStart === null) { /* clear → pre-season */ }
    else if (!isSeasonDate(b.seasonStart))
      return res.status(400).json({ error: 'seasonStart must be a real date in YYYY-MM-DD form (e.g. 2026-09-04), or empty to clear it.' });
  }
  // Same rule for program types: an unknown type is refused and NOTHING on the
  // record changes — not the name, not the date, not the other types.
  let newTypes = null;
  if ('types' in b) {
    const t = normalizeOrgTypes(b.types);
    if (!t.ok) return res.status(400).json({ error: orgTypesError(t.bad) });
    newTypes = t.types;
  }
  if ('name' in b) {
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Name the organization' });
    o.name = name;
  }
  if ('seasonStart' in b) o.seasonStart = isSeasonDate(b.seasonStart) ? b.seasonStart : '';
  if ('location' in b) o.location = cleanOrgLocation(b.location);
  if (newTypes) o.types = newTypes;
  if ('active' in b) o.active = !!b.active;
  if ('seasonDays' in b && Number(b.seasonDays) > 0) o.seasonDays = Math.min(366, Math.round(Number(b.seasonDays)));
  if ('defaultLevel' in b) {
    const n = Number(b.defaultLevel);
    if (!LEVELS.includes(n)) return res.status(400).json({ error: 'Starting level must be 1, 2 or 3' });
    o.defaultLevel = n;   // only affects champions enrolled from now on
  }
  saveDB();
  res.json({ ok: true, org: orgSummary(o) });
});

// ─── PLACE A WHOLE GROUP AT ONCE (v6) ───────────────────────────────────
// ICA has already run two rounds, so most of the current roster does not
// belong on Level I. This sets the level for a list of champions, or for a
// whole organization, in one move. It never touches anything else on the
// account — not a day, not a journal entry, not a reward.
app.put('/api/admin/students-level', adminAuth, (req, res) => {
  const b = req.body || {};
  const n = Number(b.level);
  if (!LEVELS.includes(n)) return res.status(400).json({ error: 'Level must be 1, 2 or 3' });
  let targets = [];
  if (Array.isArray(b.emails) && b.emails.length) {
    targets = b.emails.map(e => String(e || '').toLowerCase()).filter(e => db.users[e]);
  } else if (b.org) {
    if (!db.orgs[b.org]) return res.status(400).json({ error: 'That organization does not exist' });
    targets = Object.values(db.users)
      .filter(u => (u.status || 'active') === 'active' && (typeof u.org === 'string' ? u.org : defaultOrgId()) === b.org)
      .map(u => u.email);
  } else {
    return res.status(400).json({ error: 'Send either a list of emails or an organization' });
  }
  if (!targets.length) return res.status(400).json({ error: 'No champions matched' });
  for (const em of targets) db.users[em].level = n;
  saveDB();
  res.json({ ok: true, level: n, moved: targets.length, emails: targets });
});

// Deleting an organization never deletes an athlete: everyone in it moves to
// the default org, keeping every day, journal entry and reward they earned.
app.delete('/api/admin/orgs/:id', adminAuth, (req, res) => {
  const id = req.params.id;
  const o = db.orgs[id];
  if (!o) return res.status(404).json({ error: 'Organization not found' });
  if (id === defaultOrgId())
    return res.status(409).json({ error: 'This is the default organization — every athlete without an org lands here, so it cannot be deleted. Make another organization the default first.' });
  const to = defaultOrgId();
  let moved = 0;
  for (const u of Object.values(db.users)) {
    if ((typeof u.org === 'string' ? u.org : '') === id) { u.org = to; moved++; }
  }
  delete db.orgs[id];
  // any product→org routing that pointed here stops pointing at a ghost
  for (const k of Object.keys(db.signupOrgMap || {})) if (db.signupOrgMap[k] === id) delete db.signupOrgMap[k];
  saveDB();
  res.json({ ok: true, moved, movedTo: to, movedToName: (db.orgs[to] || {}).name || to });
});

// Move one athlete between organizations (their season day follows the org)
app.put('/api/admin/students/:email/org', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const id = String((req.body || {}).org || '').trim();
  if (!id || !db.orgs[id]) return res.status(400).json({ error: 'Pick an organization that exists' });
  u.org = id;
  saveDB();
  res.json({ ok: true, email: u.email, org: id, orgName: db.orgs[id].name, seasonDay: seasonDayFor(u) });
});

// ══════════════════════════════════════════════════════════════════════════
// SQUARESPACE / ZAPIER SUBSCRIPTION → ACCOUNT + WELCOME EMAIL
//
// POST /api/signup/subscription          (NOT behind adminAuth)
// Auth: header `x-ica-signup-secret: <SIGNUP_SECRET>` OR `?secret=...`
// (Zapier and Make cannot always set headers). SIGNUP_SECRET lives in Railway
// Variables; with it unset, every call is rejected.
// ══════════════════════════════════════════════════════════════════════════
// Readable temp password: no 0/O/1/l/I, so a parent can retype it off a phone.
const PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function tempPassword(len) {
  const n = Math.max(12, len || 14);
  const limit = Math.floor(256 / PW_ALPHABET.length) * PW_ALPHABET.length;   // reject bias
  let out = '';
  while (out.length < n) {
    for (const byte of crypto.randomBytes(n * 2)) {
      if (byte >= limit) continue;
      out += PW_ALPHABET[byte % PW_ALPHABET.length];
      if (out.length >= n) break;
    }
  }
  return out;
}
function signupSecretOk(req) {
  const want = process.env.SIGNUP_SECRET || '';
  if (!want) return false;
  const got = String(req.headers['x-ica-signup-secret'] || (req.query || {}).secret || '');
  if (!got) return false;
  const a = Buffer.from(got), b = Buffer.from(want);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}
function firstString(list) {
  for (const v of list) if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}
function signupEmail(b) {
  const ba = b.billingAddress || b.billing_address || {};
  return firstString([b.email, b.customerEmail, b.customer_email, ba.email]).toLowerCase();
}
function signupName(b, em) {
  const ba = b.billingAddress || b.billing_address || {};
  const joined = [ba.firstName || ba.first_name || '', ba.lastName || ba.last_name || ''].join(' ');
  return (firstString([b.name, b.playerName, b.player_name, b.customerName, b.customer_name, joined])
    || String(em).split('@')[0] || 'Champion').slice(0, 80);
}
// An exact org id wins; then productName/sku through the coach-editable map;
// then the default organization. Nobody ever lands nowhere.
function signupOrg(b) {
  const direct = String(b.org || '').trim();
  if (direct && db.orgs[direct]) return direct;
  const map = db.signupOrgMap || {};
  for (const k of ['productName', 'product_name', 'product', 'sku', 'productId', 'product_id']) {
    const v = b[k];
    if (typeof v !== 'string' || !v.trim()) continue;
    const hit = map[v.trim().toLowerCase()];
    if (hit && db.orgs[hit]) return hit;
  }
  return defaultOrgId();
}

app.post('/api/signup/subscription', async (req, res) => {
  if (!signupSecretOk(req)) return res.status(401).json({ error: 'Not authorised' });
  const b = req.body || {};
  const em = signupEmail(b);
  if (!em || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return res.status(400).json({ error: 'An email address is required' });
  const orderId = (b.orderId == null ? '' : String(b.orderId)).trim().slice(0, 120);
  const name = signupName(b, em);
  const org = signupOrg(b);
  const stamp = typeof b.timestamp === 'string' ? b.timestamp.slice(0, 40) : null;
  try {
    // Replay guard: Squarespace and Zapier both retry, so the same order only
    // ever creates one account.
    db.seenOrders = Array.isArray(db.seenOrders) ? db.seenOrders : [];
    if (orderId && db.seenOrders.indexOf(orderId) !== -1) return res.json({ ok: true, created: false, duplicate: true });
    if (orderId) {
      db.seenOrders.push(orderId);
      if (db.seenOrders.length > 2000) db.seenOrders = db.seenOrders.slice(-2000);
    }
    // Already a family here: no duplicate account, and NEVER a fresh set of
    // credentials by email — that would hand anyone who knows the address a
    // working login. Coach sees it in the signups list instead.
    if (db.users[em]) {
      pushNotification({ type: 'signup-existing', email: em, name, org, orderId: orderId || null, timestamp: stamp, ts: Date.now() });
      saveDB();
      return res.json({ ok: true, created: false });
    }
    const pw = tempPassword(14);
    db.users[em] = {
      email: em, playerName: name, timezone: DEFAULT_TZ,
      passwordHash: await bcrypt.hash(pw, 10),
      createdAt: new Date().toISOString(), createdBySignup: true, status: 'active',
      org, level: orgDefaultLevel(org),
      signup: { orderId: orderId || null, timestamp: stamp, productName: firstString([b.productName, b.product_name, b.product, b.sku]) || null },
      currentDay: 1, completedDays: [], streak: 0, dayActivities: [], rewards: [],
      startDate: new Date().toISOString().split('T')[0],
      dailyDashboard: {}, chatThread: [],
      assignedHouseTask: '', parentBulletin: []
    };
    pushNotification({ type: 'signup', email: em, name, org, orderId: orderId || null, timestamp: stamp, ts: Date.now() });
    saveDB();

    // An email that will not send must never fail the webhook — Squarespace
    // would retry forever and the account already exists.
    let emailed = false, why = null;
    try {
      const t = tpl('welcome',
        'Welcome to the Inner Champion Academy Portal!',
        `<p>Your champion's portal account is ready.</p>
         <p><b>Website:</b> {{portal}}<br><b>Email:</b> {{email}}<br><b>Temporary password:</b> {{password}}</p>
         <p>Log in together and set up your first day — daily tasks, journal, class RSVPs, and messages with Coach are all inside.</p>`,
        { name, email: em, password: pw, portal: PORTAL_URL || 'the ICA portal' });
      emailed = await sendEmail(em, t.subject, brandEmail('Welcome, ' + name + '!', t.body));
      if (!emailed) why = (lastEmail && lastEmail.error) || 'the email was not accepted';
    } catch (e) { why = e.message; }
    if (!emailed) console.error('SIGNUP: account created for', em, 'but the welcome email did not send ::', why);
    res.json({ ok: true, created: true, emailed, org });
  } catch (e) {
    console.error('signup webhook failed:', e.message);
    res.status(500).json({ error: 'Signup could not be processed' });
  }
});

// Recent Squarespace signups + the product→org routing map
app.get('/api/admin/signups', adminAuth, (req, res) => {
  const signups = (db.notifications || [])
    .filter(n => n && (n.type === 'signup' || n.type === 'signup-existing'))
    .slice(-100).reverse()
    .map(n => Object.assign({}, n, { orgName: (db.orgs[n.org] || {}).name || n.org || '' }));
  res.json({ signups, map: db.signupOrgMap || {},
    endpoint: '/api/signup/subscription',
    secretConfigured: !!process.env.SIGNUP_SECRET,   // the secret itself is never sent
    orgs: orgsSummary(), defaultOrgId: defaultOrgId() });
});

app.put('/api/admin/signup-map', adminAuth, (req, res) => {
  const map = (req.body || {}).map;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return res.status(400).json({ error: 'Send { map: { "product name": "orgId" } }' });
  const next = {};
  for (const k of Object.keys(map)) {
    const key = String(k || '').trim().toLowerCase().slice(0, 120);
    const val = String(map[k] || '').trim();
    if (!key) continue;
    if (!db.orgs[val]) return res.status(400).json({ error: '"' + key + '" points at an organization that does not exist: ' + val });
    next[key] = val;
  }
  db.signupOrgMap = next;
  saveDB();
  res.json({ ok: true, map: db.signupOrgMap });
});

// ─── CALENDAR EVENTS (admin CRUD) ─────────────────────────────────────────
// null until the first event is saved; the dashboard offers to import the old
// weekly rhythm (keeping the old slot ids so existing RSVPs + roll call carry over).
app.get('/api/admin/events', adminAuth, (req, res) => res.json({ events: db.calendarEvents, types: EVENT_TYPES }));
app.post('/api/admin/events', adminAuth, (req, res) => {
  const list = Array.isArray((req.body || {}).events) ? req.body.events : [req.body || {}];   // bulk import or single
  const made = [];
  for (const b of list) {
    const r = cleanEvent(b);
    if (r.error) return res.status(400).json({ error: r.error });
    if ((db.calendarEvents || []).some(e => e.id === r.ev.id)) r.ev.id = newId('ev');
    made.push(r.ev);
  }
  db.calendarEvents = (db.calendarEvents || []).concat(made);
  saveDB(); res.json({ ok: true, events: made });
});
app.put('/api/admin/events/:id', adminAuth, (req, res) => {
  const i = (db.calendarEvents || []).findIndex(e => e.id === req.params.id);
  if (i === -1) return res.status(404).json({ error: 'Event not found' });
  const r = cleanEvent(req.body, db.calendarEvents[i]);
  if (r.error) return res.status(400).json({ error: r.error });
  db.calendarEvents[i] = r.ev;
  saveDB(); res.json({ ok: true, event: r.ev });
});
// ?date=YYYY-MM-DD removes a single occurrence of a recurring event; otherwise the whole event.
app.delete('/api/admin/events/:id', adminAuth, (req, res) => {
  const i = (db.calendarEvents || []).findIndex(e => e.id === req.params.id);
  if (i === -1) return res.status(404).json({ error: 'Event not found' });
  const one = String(req.query.date || '');
  if (one) { const ev = db.calendarEvents[i]; ev.skip = Array.from(new Set((ev.skip || []).concat([one]))); }
  else db.calendarEvents.splice(i, 1);
  saveDB(); res.json({ ok: true });
});

// ─── ZOOM (stub — no Zoom API connected yet) ──────────────────────────────
// To go live: create a Zoom "Server-to-Server OAuth" app, add ZOOM_ACCOUNT_ID,
// ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET in Railway Variables, then replace the body of
// createZoomMeeting() with: get a token from https://zoom.us/oauth/token
// (grant_type=account_credentials) and POST https://api.zoom.us/v2/users/me/meetings.
// Return { join_url }. The dashboard already calls this endpoint and fills the link in.
async function createZoomMeeting(/* { topic, date, start, end } */) {
  return null;   // ← the one line to swap: return the real meeting object here
}
app.post('/api/admin/zoom/meeting', adminAuth, async (req, res) => {
  const configured = !!(process.env.ZOOM_ACCOUNT_ID && process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET);
  const m = configured ? await createZoomMeeting(req.body || {}) : null;
  if (m && m.join_url) return res.json({ ok: true, configured: true, joinUrl: m.join_url });
  res.status(501).json({ ok: false, configured,
    error: configured ? 'Zoom keys are set but createZoomMeeting() is still the stub — finish it in server.js.'
                      : 'Zoom is not connected. Paste the meeting link from Zoom by hand, or add ZOOM_* keys in Railway.' });
});

// ─── MESSAGE EDIT / DELETE (Coach's own messages only) ────────────────────
function adminMsgAt(req, res) {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) { res.status(404).json({ error: 'Student not found' }); return null; }
  const i = Number(req.params.idx), m = (u.chatThread || [])[i];
  if (!m) { res.status(404).json({ error: 'Message not found' }); return null; }
  if (m.from !== 'admin') { res.status(403).json({ error: "Only Coach's own messages can be edited or deleted" }); return null; }
  // Optional guard against editing the wrong bubble if the thread moved underneath us
  const expect = (req.body && req.body.expectText) || req.query.expectText;
  if (expect && expect !== m.text) { res.status(409).json({ error: 'This thread changed — refresh and try again' }); return null; }
  return { u, i, m };
}
app.put('/api/admin/students/:email/message/:idx', adminAuth, (req, res) => {
  const r = adminMsgAt(req, res); if (!r) return;
  const text = (((req.body || {}).text) || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'Empty message' });
  r.u.chatEdits = r.u.chatEdits || {};
  r.u.chatEdits[msgSig(r.m)] = text;
  r.m.text = text; r.m.edited = true; r.m.editedAt = new Date().toISOString();
  saveDB(); res.json({ ok: true });
});
app.delete('/api/admin/students/:email/message/:idx', adminAuth, (req, res) => {
  const r = adminMsgAt(req, res); if (!r) return;
  r.u.chatTombstones = (r.u.chatTombstones || []).concat([msgSig(r.m)]).slice(-500);
  r.u.chatThread.splice(r.i, 1);
  r.u.adminReadTs = r.u.chatThread.length;
  saveDB(); res.json({ ok: true });
});

// ─── THREAD ARCHIVE + FOLDERS (admin-only organisation) ───────────────────
app.get('/api/admin/msg-meta', adminAuth, (req, res) => res.json({ archived: db.msgMeta.archived, folders: db.msgMeta.folders }));
app.put('/api/admin/threads/:email/archive', adminAuth, (req, res) => {
  const em = (req.params.email || '').toLowerCase();
  if (!db.users[em]) return res.status(404).json({ error: 'Student not found' });
  if ((req.body || {}).archived === false) delete db.msgMeta.archived[em]; else db.msgMeta.archived[em] = true;
  saveDB(); res.json({ ok: true });
});
app.post('/api/admin/folders', adminAuth, (req, res) => {
  const name = (((req.body || {}).name) || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Name the folder' });
  const f = { id: newId('f'), name, pinned: !!(req.body || {}).pinned, members: [], createdAt: new Date().toISOString() };
  db.msgMeta.folders.push(f);
  saveDB(); res.json({ ok: true, folder: f });
});
app.put('/api/admin/folders/:id', adminAuth, (req, res) => {
  const f = db.msgMeta.folders.find(x => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'Folder not found' });
  const b = req.body || {};
  if ('name' in b && String(b.name).trim()) f.name = String(b.name).trim().slice(0, 60);
  if ('pinned' in b) f.pinned = !!b.pinned;
  if (Array.isArray(b.members)) f.members = Array.from(new Set(b.members.map(e => String(e).toLowerCase())));
  if (b.email) {   // toggle one conversation in/out
    const em = String(b.email).toLowerCase();
    f.members = (f.members || []).filter(e => e !== em);
    if (b.member !== false) f.members.push(em);
  }
  saveDB(); res.json({ ok: true, folder: f });
});
app.delete('/api/admin/folders/:id', adminAuth, (req, res) => {
  const before = db.msgMeta.folders.length;
  db.msgMeta.folders = db.msgMeta.folders.filter(x => x.id !== req.params.id);
  if (db.msgMeta.folders.length === before) return res.status(404).json({ error: 'Folder not found' });
  saveDB(); res.json({ ok: true });   // conversations themselves are untouched
});

// ══════════════════════════════════════════════════════════════════════════
// WEEKLY READINESS EVALUATION (LEVEL I) + FRIDAY PROGRESS EMAIL  (v4)
//
// Six categories, each scored 5 / 3 / 1:
//   Attendance & Punctuality  AUTO  (class confirmations + roll call)
//   Effort & Engagement       COACH
//   Emotional Regulation      COACH
//   Coachability              COACH
//   Habit Accountability      AUTO  (daily submissions in the game)
//   Peer Respect              COACH
// Stored on the user as user.evals['YYYY-Www'] — NEVER sent to a student.
// ══════════════════════════════════════════════════════════════════════════

// ─── WEEK IDS (weeks start SUNDAY, in America/Los_Angeles) ────────────────
const LA_TZ = 'America/Los_Angeles';
function dayNum(key) { const p = String(key).split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]) / 86400000; }
function keyOfDayNum(n) { return new Date(n * 86400000).toISOString().slice(0, 10); }
function dowOfKey(key) { return new Date(String(key) + 'T00:00:00Z').getUTCDay(); }   // 0 = Sunday
function addDaysKey(key, n) { return keyOfDayNum(dayNum(key) + n); }
// "today" and the clock, as Coach's own wall time in Las Vegas / Pacific
function laNow(when) {
  const base = when || new Date();
  const key = base.toLocaleDateString('en-CA', { timeZone: LA_TZ });
  const hm = base.toLocaleString('en-US', { timeZone: LA_TZ, hour12: false, hour: '2-digit', minute: '2-digit' });
  const t = hm.trim().split(':').map(Number);
  return { key, dow: dowOfKey(key), hour: (t[0] || 0) % 24, minute: t[1] || 0 };
}
function laToday() { return laNow().key; }
function weekStartKey(key) { return addDaysKey(key, -dowOfKey(key)); }                 // the Sunday
function firstSundayOf(year) { const j = year + '-01-01'; return addDaysKey(j, (7 - dowOfKey(j)) % 7); }
// weekId(date) = YYYY + '-W' + 2-digit week number, week starting Sunday
function weekIdFromKey(key) {
  const ws = weekStartKey(key);
  const year = Number(ws.slice(0, 4));
  const w = 1 + Math.round((dayNum(ws) - dayNum(firstSundayOf(year))) / 7);
  return year + '-W' + (w < 10 ? '0' : '') + w;
}
function weekId(date) { return weekIdFromKey(date instanceof Date ? laNow(date).key : (date || laToday())); }
function weekStartFromId(id) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(id || ''));
  if (!m) return null;
  const w = Number(m[2]);
  if (w < 1 || w > 53) return null;
  return addDaysKey(firstSundayOf(Number(m[1])), (w - 1) * 7);
}
function currentWeekId() { return weekIdFromKey(laToday()); }
function weekDateKeys(ws) { const out = []; for (let i = 0; i < 7; i++) out.push(addDaysKey(ws, i)); return out; }
function prettyDate(key) {
  return new Date(key + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
}
function weekLabel(ws) { return prettyDate(ws) + ' – ' + prettyDate(addDaysKey(ws, 6)); }

// ─── AUTO SCORING ─────────────────────────────────────────────────────────
// Same recurrence maths the dashboard calendar uses, so "expected classes"
// means exactly what Coach sees on the calendar.
function eventOccursOn(ev, key) {
  if (!ev || !ev.date || key < ev.date) return false;
  if (ev.until && key > ev.until) return false;
  if ((ev.skip || []).indexOf(key) !== -1) return false;
  if (!ev.recur || ev.recur === 'none') return key === ev.date;
  const startDow = dowOfKey(ev.date);
  const days = (ev.days && ev.days.length) ? ev.days : [startDow];
  if (days.indexOf(dowOfKey(key)) === -1) return false;
  if (ev.recur === 'biweekly') {
    const weeks = Math.floor((dayNum(key) - (dayNum(ev.date) - startDow)) / 7);
    if (weeks % 2 !== 0) return false;
  }
  return true;
}
// How many ticks make a day's task list "done"? Whatever Coach published.
function requiredTaskCount() {
  const cfg = db.portalConfig || {};
  const n = ['tasksMorn', 'tasksAfter', 'tasksEven'].reduce((s, k) => s + ((cfg[k] || []).length || 0), 0);
  return n > 0 ? n : 6;    // no config saved yet → the spec's fallback
}
// Class occurrences that belonged to THIS champion in the week (PTA is a
// parents' meeting, so it never counts against a child's attendance).
// Only classes that have ALREADY occurred count — a Friday-evening class can
// never be an "absence" in the Friday-morning report.
function occurrencesForUserInWeek(u, ws) {
  const out = [];
  if (!Array.isArray(db.calendarEvents)) return out;
  const today = laToday();
  for (const date of weekDateKeys(ws)) {
    if (date > today) continue;
    for (const ev of db.calendarEvents) {
      if (!ev || ev.type === 'PTA MEETING') continue;
      if (!eventIsFor(ev, u.email)) continue;
      if (!eventOccursOn(ev, date)) continue;
      out.push({ key: date + '|' + ev.id, date, ev });
    }
  }
  return out.sort((a, b) => (a.date + (a.ev.start || '')).localeCompare(b.date + (b.ev.start || '')));
}
function dayIsComplete(d, need) {
  const ticks = Object.values((d || {}).tasks || {}).filter(Boolean).length;
  return !!String((d || {}).win || '').trim() && !!((d || {}).screen && d.screen.locked === true) && ticks >= need;
}
// scoreWeek(user, weekStart) — the two AUTO categories, plus the raw counts
// so the dashboard can show Coach why the score came out that way.
function scoreWeek(u, ws) {
  const dash = u.dailyDashboard || {};
  const rsvps = dash._rsvps || {};
  const occ = occurrencesForUserInWeek(u, ws);
  const expected = occ.length;
  let attended = 0, confirmed = 0;
  const classes = occ.map(o => {
    const was = !!((db.attendance || {})[o.key] || {})[u.email];
    const conf = rsvps[o.key] === true;
    if (was) attended++;
    if (conf) confirmed++;
    return { key: o.key, date: o.date, title: o.ev.title || o.ev.type, start: o.ev.start || '', attended: was, confirmed: conf };
  });
  const missed = Math.max(0, expected - attended);
  let attendance = 5, attendanceNote = null;
  if (expected === 0) { attendance = 5; attendanceNote = 'no classes scheduled'; }
  else if (missed === 0 && confirmed >= expected) attendance = 5;          // perfect + confirmed in advance
  else if (missed >= 2) attendance = 1;                                     // frequent absences
  else attendance = 3;                                                      // one absence, or came without confirming

  const need = requiredTaskCount();
  let completeDays = 0, submittedDays = 0, taskTicks = 0, screenMins = 0, journalDays = 0;
  for (const date of weekDateKeys(ws)) {
    const d = dash[date] || {};
    const ticks = Object.values(d.tasks || {}).filter(Boolean).length;
    taskTicks += ticks;
    if ((d.screen || {}).mins) screenMins += Number(d.screen.mins) || 0;
    if (String(d.journal || '').trim()) journalDays++;
    if (String(d.win || '').trim() || ticks || (d.screen && d.screen.locked)) submittedDays++;
    if (dayIsComplete(d, need)) completeDays++;
  }
  const habit = completeDays >= 5 ? 5 : (completeDays >= 2 ? 3 : 1);
  return { attendance, habit, attendanceNote, expected, attended, confirmed, missed,
    classes, completeDays, submittedDays, taskTicks, screenMins, journalDays, taskTarget: need };
}

const COACH_FIELDS = ['effort', 'emotional', 'coachability', 'peer'];
function blankEval() { return { effort: null, emotional: null, coachability: null, peer: null, coachNote: '', scoredAt: null }; }
// Only the coach-entered fields come out of storage — the AUTO scores are
// always recomputed live, so a frozen send-time copy can never shadow them.
function evalFor(u, week) {
  const stored = ((u.evals || {})[week]) || {};
  const ev = blankEval();
  for (const f of COACH_FIELDS) ev[f] = [1, 3, 5].includes(stored[f]) ? stored[f] : null;
  ev.coachNote = String(stored.coachNote || '');
  ev.scoredAt = stored.scoredAt || null;
  return ev;
}
function evalTotal(ev, auto) {
  let total = (auto ? (auto.attendance || 0) + (auto.habit || 0) : 0);
  let scored = auto ? 2 : 0;
  for (const f of COACH_FIELDS) if (ev[f]) { total += ev[f]; scored++; }
  return { total, scoredCategories: scored, maxTotal: 30 };
}
function evalRow(u, week, ws) {
  const ev = evalFor(u, week);
  const auto = scoreWeek(u, ws);
  const t = evalTotal(ev, auto);
  return Object.assign({
    email: u.email, playerName: u.playerName || u.email, status: u.status || 'active',
    weeklySentFor: u.weeklySentFor || null,
    sentAt: ((u.evals || {})[week] || {}).sentAt || null
  }, ev, t, { attendance: auto.attendance, habit: auto.habit, auto });
}

// ─── ADMIN: EVALUATIONS ───────────────────────────────────────────────────
app.get('/api/admin/evaluations', adminAuth, (req, res) => {
  const week = weekStartFromId(req.query.week) ? String(req.query.week) : currentWeekId();
  const ws = weekStartFromId(week);
  const students = Object.values(db.users).map(u => evalRow(u, week, ws))
    .sort((a, b) => (a.playerName || '').localeCompare(b.playerName || '', undefined, { sensitivity: 'base' }));
  res.json({ week, weekStart: ws, weekEnd: addDaysKey(ws, 6), weekLabel: weekLabel(ws),
    currentWeek: currentWeekId(), maxTotal: 30, taskTarget: requiredTaskCount(), students });
});

app.put('/api/admin/evaluations/:email', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Student not found' });
  const b = req.body || {};
  const week = weekStartFromId(b.week) ? String(b.week) : currentWeekId();
  const ws = weekStartFromId(week);
  u.evals = u.evals || {};
  const ev = Object.assign(blankEval(), u.evals[week] || {});
  for (const f of COACH_FIELDS) {
    if (!(f in b)) continue;
    const v = b[f] === null || b[f] === '' ? null : Number(b[f]);
    if (v !== null && ![1, 3, 5].includes(v)) return res.status(400).json({ error: 'Scores must be 5, 3, 1 — or left unscored' });
    ev[f] = v;
  }
  if ('coachNote' in b) ev.coachNote = String(b.coachNote || '').slice(0, 2000);
  ev.scoredAt = new Date().toISOString();
  u.evals[week] = ev;
  saveDB();
  res.json({ ok: true, week, student: evalRow(u, week, ws) });
});


// ─── WHAT THEY ACTUALLY TICKED (v6) ─────────────────────────────────────
// The weekly report shows the checklist BY NAME, not just a count: a parent
// should be able to see that their child did the yin flow on Tuesday, not
// merely that "4 things" were ticked.
function taskNameMap() {
  const cfg = db.portalConfig || {};
  const map = {};
  for (const key of ['tasksMorn', 'tasksAfter', 'tasksEven', 'drills']) {
    for (const t of (cfg[key] || [])) if (t && t.id) map[t.id] = t.label || t.title || t.name || t.id;
  }
  return map;
}
function practiceNameMap(u) {
  const L = (db.academy && db.academy.levels && db.academy.levels[levelOf(u)]) || {};
  const map = {};
  for (const slot of TASK_SLOTS) for (const t of ((L.tasks || {})[slot] || [])) if (t.id) map[t.id] = t.title;
  return map;
}
// Returns the titles a champion ticked on one day, across both lists.
function checklistDone(u, d, names, practices) {
  const out = [];
  for (const id of Object.keys(d.tasks || {})) if (d.tasks[id]) out.push(names[id] || id);
  for (const id of Object.keys(d.videos || {})) if (d.videos[id]) out.push(practices[id] || id);
  return out;
}
// Classes this champion signed up for in this week that Coach has NOT yet
// confirmed by roll call. Confirming roll call is what releases the week.
function unconfirmedClassesInWeek(u, ws) {
  const out = [];
  for (const o of occurrencesForUserInWeek(u, ws)) {
    const ev = o.ev || {};
    const signed = (ev.signups || {})[o.date + '|' + u.email];
    if (!signed) continue;
    const slot = ((db.rollcall || {})[o.date] || {})[ev.id] || {};
    if (!slot._confirmedAt) out.push({ date: o.date, title: ev.title || ev.type });
  }
  return out;
}

// ─── WEEKLY PROGRESS EMAIL (student-facing — NO evaluation data) ──────────
function esc(t) { return String(t == null ? '' : t).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])); }
function buildWeeklyDigest(u, ws) {
  const dash = u.dailyDashboard || {};
  const subjects = dash._subjects || [];
  const need = requiredTaskCount();
  const auto = scoreWeek(u, ws);
  const rows = [];
  const names = taskNameMap(), practices = practiceNameMap(u);
  for (const date of weekDateKeys(ws)) {
    const d = dash[date] || {};
    const ticks = Object.values(d.tasks || {}).filter(Boolean).length
                + Object.values(d.videos || {}).filter(Boolean).length;
    const doneList = checklistDone(u, d, names, practices);
    const learned = d.subjLearned || {};
    const learnedList = Object.keys(learned).filter(k => String(learned[k] || '').trim())
      .map(k => ({ name: (subjects.find(s => s.id === k) || {}).name || 'Class', text: String(learned[k]).trim() }));
    const win = String(d.win || '').trim();
    const journal = String(d.journal || '').trim();
    const legacy = String(d.learned || '').trim();
    if (!win && !ticks && !journal && !legacy && !learnedList.length && !doneList.length && !(d.screen && (d.screen.mins || d.screen.locked))) continue;
    rows.push({ date, win, ticks, journal, legacy, learnedList, doneList,
      levelExtra: String(d.levelExtra || '').trim(),
      screen: d.screen || null, breath: d.breath || 0, affirm: (d.affirm || 0) >= 3 });
  }
  const cell = 'padding:7px 0;border-bottom:1px solid #EEEBFA';
  const dayHtml = rows.length ? rows.map(r => `
    <div style="margin:0 0 14px;padding:0 0 12px;border-bottom:1px solid #EEEBFA">
      <div style="font-family:Arial;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#6B6780">${esc(prettyDate(r.date))}</div>
      ${r.win ? `<div style="margin-top:4px"><b style="color:#3A2E7C">Win of the day:</b> ${esc(r.win)}</div>` : ''}
      ${r.screen ? `<div style="margin-top:3px"><b style="color:#3A2E7C">Screen time:</b> ${esc(r.screen.mins || 0)} min${r.screen.locked ? ' · locked in ✅' : ' · not locked in yet'}</div>` : ''}
      <div style="margin-top:3px"><b style="color:#3A2E7C">Tasks &amp; habits:</b> ${r.ticks >= need ? r.ticks + ' ticked ✅' : r.ticks + ' of ' + need + ' ticked'}${r.affirm ? ' · affirmation ×3' : ''}${r.breath ? ' · ' + esc(r.breath) + ' min breathwork' : ''}</div>
      ${r.doneList.length ? `<div style="margin-top:3px"><b style="color:#3A2E7C">Checklist completed:</b><br>${r.doneList.map(t => '• ' + esc(t)).join('<br>')}</div>` : ''}
      ${r.learnedList.length ? `<div style="margin-top:3px"><b style="color:#3A2E7C">What I learned:</b><br>${r.learnedList.map(l => '• ' + esc(l.name) + ' — ' + esc(l.text)).join('<br>')}</div>` : ''}
      ${r.levelExtra ? `<div style="margin-top:3px"><b style="color:#3A2E7C">Level question:</b> <i>${esc(r.levelExtra)}</i></div>` : ''}
      ${r.legacy ? `<div style="margin-top:3px"><b style="color:#3A2E7C">Learned:</b> ${esc(r.legacy)}</div>` : ''}
      ${r.journal ? `<div style="margin-top:3px"><b style="color:#3A2E7C">Journal:</b> <i>${esc(r.journal)}</i></div>` : ''}
    </div>`).join('') : '<p style="color:#6B6780">No daily submissions were saved this week.</p>';

  const classHtml = auto.classes.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px">${auto.classes.map(c => `
      <tr><td style="${cell}">${esc(prettyDate(c.date))} · ${esc(c.title)}</td>
          <td align="right" style="${cell}"><b>${c.attended ? 'attended' : (c.confirmed ? 'confirmed, not marked present' : 'missed')}</b></td></tr>`).join('')}
    </table>` : '<p style="color:#6B6780">No classes were scheduled this week.</p>';

  const subjHtml = subjects.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px">${subjects.map(s => `
      <tr><td style="${cell}">${esc(s.name)}</td><td align="right" style="${cell}"><b>${esc(s.grade || '—')}</b>${s.hw ? ' <span style="color:#6B6780">· ' + esc(s.hw) + (s.hwDone ? ' ✅' : '') + '</span>' : ''}</td></tr>`).join('')}
    </table>` : '';

  const body = `
    <p>Here's everything ${esc(u.playerName)} saved in the portal this week — <b>${esc(weekLabel(ws))}</b>.</p>
    <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:14px">
      <tr><td style="${cell}">Days with a submission</td><td align="right" style="${cell}"><b>${auto.submittedDays} of 7</b></td></tr>
      <tr><td style="${cell}">Tasks checked off</td><td align="right" style="${cell}"><b>${auto.taskTicks}</b></td></tr>
      <tr><td style="${cell}">Journal entries</td><td align="right" style="${cell}"><b>${auto.journalDays}</b></td></tr>
      <tr><td style="${cell}">Screen time logged</td><td align="right" style="${cell}"><b>${auto.screenMins} min</b></td></tr>
      <tr><td style="${cell}">Classes attended</td><td align="right" style="${cell}"><b>${auto.attended} of ${auto.expected}</b></td></tr>
      <tr><td style="padding:7px 0">Game day</td><td align="right" style="padding:7px 0"><b>${seasonDayFor(u) === null ? 'Season starts soon' : 'Day ' + esc(seasonDayFor(u))} · ${esc(u.streak || 0)}-day streak</b></td></tr>
    </table>
    <h3 style="color:#3A2E7C;font-size:15px;letter-spacing:.08em;text-transform:uppercase;margin:22px 0 8px">Day by day</h3>
    ${dayHtml}
    <h3 style="color:#3A2E7C;font-size:15px;letter-spacing:.08em;text-transform:uppercase;margin:22px 0 8px">Classes this week</h3>
    ${classHtml}
    ${subjHtml ? `<h3 style="color:#3A2E7C;font-size:15px;letter-spacing:.08em;text-transform:uppercase;margin:22px 0 8px">School subjects</h3>${subjHtml}` : ''}
    <p style="margin-top:22px;color:#6B6780;font-size:13px">This is a progress recap, not a discussion — nothing to reply to and nothing to fix.
    Read it together, celebrate the wins, and keep going. If you need Coach, use the Parents section of the portal.</p>`;
  return { subject: (u.playerName || 'Your champion') + "'s ICA weekly progress report", html: brandEmail('This week in the Academy', body), rows: rows.length, auto };
}

// Send (or preview) the Friday recap. force = ignore the already-sent guard.
async function sendWeeklyReports(opts) {
  const o = opts || {};
  const ws = o.weekStart || weekStartKey(laToday());
  const week = weekIdFromKey(ws);
  const only = o.only ? String(o.only).toLowerCase() : null;
  const results = [];
  for (const u of Object.values(db.users)) {
    if (only && u.email !== only) continue;
    const digest = buildWeeklyDigest(u, ws);
    const row = { email: u.email, playerName: u.playerName, days: digest.rows, subject: digest.subject, sent: false, skipped: null };
    if (o.preview) row.html = digest.html;
    if ((u.status || 'active') !== 'active') row.skipped = 'account is not active';
    else if (u.notifyEmail === false) row.skipped = 'family turned email notifications off';
    else if (!o.force && u.weeklySentFor === week) row.skipped = 'already sent for ' + week;
    else if (!o.force) {
      // Coach confirms roll call first. A report that went out before the
      // register was taken would tell a parent their child missed a class
      // they were actually at — so the week waits instead.
      const pend = unconfirmedClassesInWeek(u, ws);
      if (pend.length) row.skipped = 'roll call not confirmed yet for ' + pend.map(x => x.date).join(', ');
    }
    if (o.preview) { results.push(row); continue; }
    if (row.skipped) { results.push(row); continue; }
    // Freeze the auto scores into the record for this week (coach-only data).
    u.evals = u.evals || {};
    const ev = Object.assign(blankEval(), u.evals[week] || {});
    ev.attendance = digest.auto.attendance;
    ev.habit = digest.auto.habit;
    if (digest.auto.attendanceNote) ev.attendance_note = digest.auto.attendanceNote;
    const t = evalTotal(ev, digest.auto);
    ev.total = t.total; ev.maxTotal = t.maxTotal; ev.sentAt = new Date().toISOString();
    u.evals[week] = ev;
    row.sent = await sendEmail(u.email, digest.subject, digest.html);
    if (row.sent) u.weeklySentFor = week;
    else row.skipped = (lastEmail && lastEmail.error) || 'email was not accepted';
    results.push(row);
  }
  if (!o.preview) {
    db.weeklyLast = { at: new Date().toISOString(), week,
      sent: results.filter(r => r.sent).length, skipped: results.filter(r => !r.sent).length, trigger: o.trigger || 'manual' };
    saveDB();
  }
  return { week, weekStart: ws, weekLabel: weekLabel(ws), results,
    sent: results.filter(r => r.sent).length, skipped: results.filter(r => !r.sent).length };
}

// Coach's button: preview or send this week's reports now.
app.post('/api/admin/weekly-report/run', adminAuth, async (req, res) => {
  const b = req.body || {};
  const ws = weekStartFromId(b.week) || weekStartKey(laToday());
  try {
    const out = await sendWeeklyReports({ weekStart: ws, only: b.email || null, force: !!b.force, preview: !!b.preview, trigger: 'admin' });
    res.json(Object.assign({ ok: true, preview: !!b.preview, lastEmail }, out));
  } catch (e) { res.status(500).json({ error: e.message || 'Weekly report failed' }); }
});

// ─── SCHEDULER: Fridays 08:00 America/Los_Angeles (no new npm deps) ───────
// Ticks every 5 minutes, compares Coach's local Pacific time, and relies on
// user.weeklySentFor so a tick inside the same hour can never double-send.
let weeklyTickBusy = false;
async function weeklyTick() {
  if (weeklyTickBusy) return;
  weeklyTickBusy = true;
  try {
    const t = laNow();
    if (t.dow === 5 && t.hour === 8) {
      const week = weekIdFromKey(weekStartKey(t.key));
      const due = Object.values(db.users).some(u => (u.status || 'active') === 'active' && u.notifyEmail !== false && u.weeklySentFor !== week);
      if (due) {
        const out = await sendWeeklyReports({ trigger: 'schedule' });
        console.log('Weekly progress reports (' + out.week + '): sent ' + out.sent + ', skipped ' + out.skipped);
      }
    }
  } catch (e) { console.error('weekly report tick failed:', e.message); }
  finally { weeklyTickBusy = false; }
}
setInterval(weeklyTick, 5 * 60 * 1000);
setTimeout(weeklyTick, 60 * 1000);   // also check a minute after boot/redeploy


// ============================================================
// ACADEMY v6 ROUTES
// ============================================================

// ─── CLASS SIGN-UP (the champion puts their own name down) ───────────────
// RSVP answers "am I coming to this one?". Sign-up is the child claiming a
// seat in a class Coach has opened. Both are kept: roll call reads sign-ups.
app.post('/api/class/signup', studentAuth, seasonGate, (req, res) => {
  const { eventId, date, on } = req.body || {};
  const ev = (db.calendarEvents || []).find(e => e.id === eventId);
  if (!ev) return res.status(404).json({ error: 'That class is not on the calendar' });
  if (!eventIsFor(ev, req.user.email)) return res.status(403).json({ error: 'That class is not open to you' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return res.status(400).json({ error: 'Missing class date' });
  ev.signups = ev.signups || {};
  const key = date + '|' + req.user.email;
  if (on === false) delete ev.signups[key];
  else ev.signups[key] = { email: req.user.email, name: req.user.playerName, at: Date.now() };
  saveDB();
  res.json({ ok: true, signedUp: !!ev.signups[key] });
});

// What this champion has signed up for (the portal marks the calendar).
app.get('/api/class/signups', studentAuth, (req, res) => {
  const out = [];
  for (const ev of (db.calendarEvents || [])) {
    for (const k of Object.keys(ev.signups || {})) {
      if (k.endsWith('|' + req.user.email)) out.push({ eventId: ev.id, date: k.split('|')[0] });
    }
  }
  res.json({ signups: out });
});

// ─── REWARD CLEARANCE (a parent records the date they delivered it) ──────
// A reward is not cleared by being earned. It clears when a parent writes
// down the day they actually gave it — which is what Coach reviews on Friday.
app.post('/api/reward/fulfill', studentAuth, seasonGate, (req, res) => {
  const { index, date, note } = req.body || {};
  const i = Number(index);
  const list = req.user.rewards = req.user.rewards || [];
  if (!Number.isInteger(i) || i < 0 || i >= list.length) return res.status(400).json({ error: 'No such reward' });
  if (date === null || date === '') { list[i].fulfilledOn = ''; list[i].fulfilledNote = ''; saveDB(); return res.json({ ok: true, cleared: false }); }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return res.status(400).json({ error: 'Please enter the date you gave the reward' });
  const today = new Date().toISOString().slice(0, 10);
  if (date > today) return res.status(400).json({ error: "That date is in the future — enter the day you actually gave it" });
  list[i].fulfilledOn = date;
  list[i].fulfilledNote = String(note || '').slice(0, 300);
  list[i].fulfilledAt = Date.now();
  pushNotification({ type: 'reward-cleared', email: req.user.email, name: req.user.playerName,
    text: (list[i].name || list[i].title || 'Reward') + ' — given on ' + date, ts: Date.now() });
  saveDB();
  res.json({ ok: true, cleared: true });
});

// ─── ADMIN · LEVELS AND PROMPTS ──────────────────────────────────────────
app.get('/api/admin/academy', adminAuth, (req, res) => {
  res.json({ levels: db.academy.levels, slots: TASK_SLOTS, week: isoWeekKey(new Date()) });
});

// Replace one level's prompt library, word list, or task videos. Only the
// keys sent are touched, so saving tasks never wipes the prompts.
app.put('/api/admin/academy/:level', adminAuth, (req, res) => {
  const n = Number(req.params.level);
  if (!LEVELS.includes(n)) return res.status(400).json({ error: 'Level must be 1, 2 or 3' });
  const L = db.academy.levels[n];
  const b = req.body || {};
  if ('prompts' in b) L.prompts = (Array.isArray(b.prompts) ? b.prompts : []).map(x => String(x || '').slice(0, 400)).filter(Boolean).slice(0, 120);
  if ('words' in b)   L.words   = (Array.isArray(b.words) ? b.words : []).map(x => String(x || '').slice(0, 40)).filter(Boolean).slice(0, 120);
  if ('tasks' in b)   L.tasks   = cleanTaskSet(b.tasks);
  saveDB();
  res.json({ ok: true, level: n, levels: db.academy.levels });
});

// Level 3's prompt for one week. Coach writes these week by week.
app.put('/api/admin/academy/3/weekly/:week', adminAuth, (req, res) => {
  const wk = String(req.params.week || '');
  if (!/^\d{4}-W\d{2}$/.test(wk)) return res.status(400).json({ error: 'Week must look like 2026-W45' });
  const text = String((req.body || {}).prompt || '').slice(0, 400);
  const L = db.academy.levels[3];
  L.weekly = L.weekly || {};
  if (text) L.weekly[wk] = text; else delete L.weekly[wk];
  saveDB();
  res.json({ ok: true, week: wk, weekly: L.weekly });
});

// Move a champion between levels. Only Coach can do this.
app.put('/api/admin/students/:email/level', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Champion not found' });
  const n = Number((req.body || {}).level);
  if (!LEVELS.includes(n)) return res.status(400).json({ error: 'Level must be 1, 2 or 3' });
  u.level = n; saveDB();
  res.json({ ok: true, email: u.email, level: n });
});

// ─── ADMIN · ROLL CALL ───────────────────────────────────────────────────
// Who was actually in the room. Confirming roll call is the gate: a progress
// report for the week is not sent until Coach has confirmed that week.
app.get('/api/admin/rollcall/:date/:eventId', adminAuth, (req, res) => {
  const d = String(req.params.date || ''), id = String(req.params.eventId || '');
  const ev = (db.calendarEvents || []).find(e => e.id === id);
  if (!ev) return res.status(404).json({ error: 'Class not found' });
  const signed = Object.values(ev.signups || {}).filter(x => {
    const k = d + '|' + x.email; return (ev.signups || {})[k];
  });
  const marks = ((db.rollcall || {})[d] || {})[id] || {};
  const roster = Object.values(db.users)
    .filter(u => (u.status || 'active') === 'active' && eventIsFor(ev, u.email))
    .map(u => ({ email: u.email, name: u.playerName, org: u.org, level: levelOf(u),
                 signedUp: !!(ev.signups || {})[d + '|' + u.email],
                 mark: marks[u.email] || '' }))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  res.json({ date: d, event: { id: ev.id, title: ev.title, type: ev.type, start: ev.start, end: ev.end },
             roster, signedCount: signed.length, confirmed: !!(((db.rollcall || {})[d] || {})[id] || {})._confirmedAt });
});

app.put('/api/admin/rollcall/:date/:eventId', adminAuth, (req, res) => {
  const d = String(req.params.date || ''), id = String(req.params.eventId || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Bad date' });
  const ev = (db.calendarEvents || []).find(e => e.id === id);
  if (!ev) return res.status(404).json({ error: 'Class not found' });
  db.rollcall[d] = db.rollcall[d] || {};
  const slot = db.rollcall[d][id] = db.rollcall[d][id] || {};
  const marks = (req.body || {}).marks || {};
  for (const em of Object.keys(marks)) {
    const v = marks[em];
    if (v === 'present' || v === 'absent' || v === 'late') slot[em.toLowerCase()] = v;
    else delete slot[em.toLowerCase()];
  }
  if ((req.body || {}).confirm) { slot._confirmedAt = Date.now(); slot._confirmedWeek = isoWeekKey(d); }
  if ((req.body || {}).confirm === false) delete slot._confirmedAt;
  saveDB();
  res.json({ ok: true, confirmed: !!slot._confirmedAt });
});

// Everything Coach still has to confirm, newest first — the Friday to-do list.
app.get('/api/admin/rollcall-pending', adminAuth, (req, res) => {
  const out = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const ev of (db.calendarEvents || [])) {
    const dates = new Set(Object.keys(ev.signups || {}).map(k => k.split('|')[0]));
    for (const d of dates) {
      if (d > today) continue;
      const slot = ((db.rollcall || {})[d] || {})[ev.id] || {};
      if (!slot._confirmedAt) out.push({ date: d, eventId: ev.id, title: ev.title, type: ev.type,
        signups: Object.keys(ev.signups || {}).filter(k => k.startsWith(d + '|')).length });
    }
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  res.json({ pending: out.slice(0, 100) });
});

// ─── ADMIN · REWARDS AWAITING CLEARANCE ──────────────────────────────────
// The Friday parent meeting, in one list: every reward a champion has earned
// that no parent has yet recorded as given.
app.get('/api/admin/rewards-pending', adminAuth, (req, res) => {
  const out = [];
  for (const u of Object.values(db.users)) {
    if ((u.status || 'active') !== 'active') continue;
    (u.rewards || []).forEach((r, i) => {
      if (r.fulfilledOn) return;
      out.push({ email: u.email, name: u.playerName, org: u.org, index: i,
                 reward: r.name || r.title || r.reward || 'Reward',
                 kind: r.kind || r.type || '', earnedAt: r.at || r.ts || r.earnedAt || null });
    });
  }
  out.sort((a, b) => (b.earnedAt || 0) - (a.earnedAt || 0));
  res.json({ pending: out });
});

// Coach can record a clearance on a family's behalf during the Friday meeting.
app.post('/api/admin/students/:email/reward/:index/fulfill', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Champion not found' });
  const i = Number(req.params.index);
  const list = u.rewards || [];
  if (!Number.isInteger(i) || i < 0 || i >= list.length) return res.status(400).json({ error: 'No such reward' });
  const date = String((req.body || {}).date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Enter the date it was given' });
  list[i].fulfilledOn = date;
  list[i].fulfilledNote = String((req.body || {}).note || '').slice(0, 300);
  list[i].fulfilledBy = 'coach';
  list[i].fulfilledAt = Date.now();
  saveDB();
  res.json({ ok: true });
});


// ─── THE DOOR · GET-TO-KNOW-ME SURVEY (v7) ──────────────────────────────
// A champion answers this once per season. Until they do, the Academy door
// stays shut — which is the point: you say who you are before you walk in.
app.post('/api/survey', studentAuth, seasonGate, (req, res) => {
  const tz = req.user.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz));
  if (!s) return res.status(400).json({ error: 'The Academy is between seasons right now.' });
  const qs = questionsOf(s);
  if (!qs.length) return res.status(400).json({ error: 'This season has no door questions yet.' });
  const body = (req.body || {}).answers || {};
  const answers = {};
  for (const q of qs) answers[q.id] = String(body[q.id] || '').slice(0, 1200).trim();
  const missing = qs.filter(q => !answers[q.id]).map(q => q.id);
  if (missing.length) return res.status(400).json({ error: 'Please answer every question', missing });
  req.user.surveys = req.user.surveys || {};
  req.user.surveys[s.id] = {
    seasonId: s.id, seasonName: s.name, answers,
    // The questions as they were when this champion answered. Coach can
    // rewrite the form afterwards and these answers still read correctly.
    questions: qs.map(q => ({ id: q.id, label: q.label })),
    completedAt: Date.now(), completedOn: today
  };
  pushNotification({ type: 'survey', email: req.user.email, name: req.user.playerName,
    text: s.name + ' survey completed', ts: Date.now() });
  saveDB();
  res.json({ ok: true, season: s.id });
});

// A champion can look back at what they wrote in an earlier season.
app.get('/api/survey/history', studentAuth, (req, res) => {
  const out = [];
  for (const id of SEASON_IDS) {
    const a = (req.user.surveys || {})[id];
    if (a) out.push({ seasonId: id, seasonName: a.seasonName || id, completedOn: a.completedOn,
                      answers: a.answers, questions: a.questions || questionsOf(db.year.seasons[id]) });
  }
  res.json({ surveys: out });
});

// ─── ADMIN · THE ACADEMY YEAR ───────────────────────────────────────────
app.get('/api/admin/seasons', adminAuth, (req, res) => {
  const today = tzDateKey(new Date(), DEFAULT_TZ);
  const live = seasonOnDate(today, nowHHMM(DEFAULT_TZ));
  res.json({
    seasons: SEASON_IDS.map(id => {
      const s = db.year.seasons[id];
      return Object.assign({}, s, {
        days: seasonDayCount(s),
        weeks: seasonWeekCount(s) || (s.start && s.end ? Math.max(1, Math.ceil(seasonDayCount(s) / 7)) : 0),
        live: !!(live && live.id === id)
      });
    }),
    today, liveSeason: live ? live.id : null
  });
});

app.put('/api/admin/seasons/:id', adminAuth, (req, res) => {
  const id = String(req.params.id || '');
  if (!SEASON_IDS.includes(id)) return res.status(400).json({ error: 'Unknown season' });
  const b = req.body || {};
  const cur = db.year.seasons[id];
  if (('start' in b) && b.start && !isSeasonDate(b.start)) return res.status(400).json({ error: 'Start date must look like 2026-11-23' });
  if (('end' in b) && b.end && !isSeasonDate(b.end)) return res.status(400).json({ error: 'End date must look like 2027-01-27' });
  if (('startTime' in b) && b.startTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.startTime)))
    return res.status(400).json({ error: 'Opening time must look like 06:00' });
  const merged = Object.assign({}, cur, b);
  if (merged.start && merged.end && merged.end < merged.start)
    return res.status(400).json({ error: 'The season ends before it starts' });
  // Two seasons cannot cover the same day, or a champion would be in both.
  if (merged.start && merged.end) {
    for (const other of SEASON_IDS) {
      if (other === id) continue;
      const o = db.year.seasons[other];
      if (!o.start || !o.end) continue;
      if (merged.start <= o.end && o.start <= merged.end)
        return res.status(400).json({ error: 'Those dates overlap ' + o.name + ' (' + o.start + ' to ' + o.end + ')' });
    }
  }
  db.year.seasons[id] = cleanSeason(merged, SEED_SEASONS[id]);
  saveDB();
  res.json({ ok: true, season: db.year.seasons[id] });
});


// Rewrite one season's door questions on their own. Kept separate from the
// season save so changing the form can never disturb the dates or the words.
app.put('/api/admin/seasons/:id/questions', adminAuth, (req, res) => {
  const id = String(req.params.id || '');
  if (!SEASON_IDS.includes(id)) return res.status(400).json({ error: 'Unknown season' });
  const qs = cleanQuestions((req.body || {}).questions);
  db.year.seasons[id].questions = qs;
  saveDB();
  // Answers already given are untouched — they stay filed under their own
  // question IDs, and each one remembers the wording it was asked with.
  res.json({ ok: true, questions: qs });
});

// Copy one season's door questions onto another, so Coach does not retype
// a form that is mostly the same.
app.post('/api/admin/seasons/:id/questions/copy-from/:src', adminAuth, (req, res) => {
  const id = String(req.params.id || ''), src = String(req.params.src || '');
  if (!SEASON_IDS.includes(id) || !SEASON_IDS.includes(src)) return res.status(400).json({ error: 'Unknown season' });
  db.year.seasons[id].questions = cleanQuestions(
    questionsOf(db.year.seasons[src]).map(q => ({ label: q.label, hint: q.hint, type: q.type })));
  saveDB();
  res.json({ ok: true, questions: db.year.seasons[id].questions });
});

// Every champion's answers for one season — who they want to become, what
// they are afraid of, and the chore they chose.
app.get('/api/admin/surveys/:season', adminAuth, (req, res) => {
  const id = String(req.params.season || '');
  if (!SEASON_IDS.includes(id)) return res.status(400).json({ error: 'Unknown season' });
  const done = [], waiting = [];
  for (const u of Object.values(db.users)) {
    if ((u.status || 'active') !== 'active') continue;
    const a = (u.surveys || {})[id];
    const row = { email: u.email, name: u.playerName, org: u.org, level: levelOf(u) };
    if (a && a.completedAt) done.push(Object.assign(row, { completedOn: a.completedOn, answers: a.answers,
      // what this champion was actually asked, which may predate an edit
      questions: a.questions || null }));
    else waiting.push(row);
  }
  done.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  waiting.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  res.json({ season: db.year.seasons[id], questions: questionsOf(db.year.seasons[id]), done, waiting });
});


// ─── BINGO ROUTES (v8) ──────────────────────────────────────────────────

// SPIN. The champion draws one of the eight for this week. Once drawn it is
// theirs for the week — the wheel is a moment of chance, not a way to keep
// rerolling until the easy card comes up.
app.post('/api/bingo/draw', studentAuth, seasonGate, (req, res) => {
  const tz = req.user.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz));
  if (!s) return res.status(400).json({ error: 'No season is running' });
  const week = Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99);
  const cards = cardsForWeek(week);
  if (!cards.length) return res.status(400).json({ error: 'No cards set for this week yet' });
  const key = bingoKey(s.id, week);
  req.user.bingo = req.user.bingo || {};
  if (req.user.bingo[key]) {
    // Already drawn. Hand back the same card rather than a second one.
    return res.json({ ok: true, alreadyDrawn: true, bingo: bingoPublic(req.user, s, week) });
  }
  const pick = cards[Math.floor(Math.random() * cards.length)];
  req.user.bingo[key] = { cardId: pick.id, marks: {}, marksBy: {}, drawnAt: Date.now(), week, seasonId: s.id };
  saveDB();
  res.json({ ok: true, index: cards.findIndex(c => c.id === pick.id), bingo: bingoPublic(req.user, s, week) });
});

// TICK A SQUARE. A champion cannot tick their own card: `by` must be the
// parent, and Coach has her own route. That is the integrity of the thing —
// a square means somebody watched it happen.
app.post('/api/bingo/check', studentAuth, seasonGate, (req, res) => {
  const tz = req.user.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz));
  if (!s) return res.status(400).json({ error: 'No season is running' });
  const week = Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99);
  const out = applyBingoMark(req.user, s, week, req.body, 'parent');
  if (out.error) return res.status(400).json({ error: out.error });
  saveDB();
  res.json({ ok: true, bingo: out.bingo, awarded: out.awarded });
});

// Shared by the parent route and Coach's, so the two can never drift apart.
function applyBingoMark(u, s, week, body, who) {
  const st = (u.bingo || {})[bingoKey(s.id, week)];
  if (!st) return { error: 'No card has been drawn for this week yet' };
  const i = Number((body || {}).index);
  if (!Number.isInteger(i) || i < 0 || i >= BINGO_SIZE * BINGO_SIZE) return { error: 'No such square' };
  const on = (body || {}).on !== false;
  st.marks = st.marks || {}; st.marksBy = st.marksBy || {};
  if (on) { st.marks[i] = true; st.marksBy[i] = { who, at: Date.now() }; }
  else { delete st.marks[i]; delete st.marksBy[i]; }

  // Pay out. Each prize lands once per card, so un-ticking and re-ticking a
  // square cannot be farmed for rewards.
  const awarded = [];
  const lines = completedLines(st.marks);
  if (lines > 0 && !st.lineRewardAt) {
    st.lineRewardAt = Date.now();
    u.rewards = u.rewards || [];
    u.rewards.push({ name: 'Bingo line — ' + (BINGO_POOLS[week] ? BINGO_POOLS[week].word : 'Week ' + week),
      kind: 'atomic', source: 'bingo-line', week, seasonId: s.id, at: Date.now(), fulfilledOn: '', fulfilledNote: '' });
    awarded.push('line');
    pushNotification({ type: 'bingo-line', email: u.email, name: u.playerName,
      text: 'got a bingo line in week ' + week, ts: Date.now() });
  }
  if (isBlackout(st.marks) && !st.blackoutRewardAt) {
    st.blackoutRewardAt = Date.now();
    u.rewards = u.rewards || [];
    u.rewards.push({ name: 'BLACKOUT — ' + (BINGO_POOLS[week] ? BINGO_POOLS[week].word : 'Week ' + week),
      kind: 'universal', source: 'bingo-blackout', week, seasonId: s.id, at: Date.now(), fulfilledOn: '', fulfilledNote: '' });
    awarded.push('blackout');
    pushNotification({ type: 'bingo-blackout', email: u.email, name: u.playerName,
      text: 'BLACKOUT in week ' + week, ts: Date.now() });
  }
  return { bingo: bingoPublic(u, s, week), awarded };
}

// Every card for a week, so the wheel can show what it is spinning between.
app.get('/api/bingo/cards', studentAuth, seasonGate, (req, res) => {
  const tz = req.user.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz));
  if (!s) return res.json({ cards: [] });
  const week = Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99);
  res.json({ week, cards: cardsForWeek(week).map(c => ({ id: c.id, n: c.n, word: c.word })) });
});

// ─── ADMIN · COACH TICKS, AND EDITS THE CARDS ───────────────────────────
app.get('/api/admin/bingo/:email', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Champion not found' });
  const tz = u.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz)) || seasonOnDate(today);
  if (!s) return res.json({ bingo: null });
  const week = Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99);
  res.json({ week, season: s.name, bingo: bingoPublic(u, s, week) });
});

app.post('/api/admin/bingo/:email/check', adminAuth, (req, res) => {
  const u = db.users[(req.params.email || '').toLowerCase()];
  if (!u) return res.status(404).json({ error: 'Champion not found' });
  const tz = u.timezone || DEFAULT_TZ;
  const today = tzDateKey(new Date(), tz);
  const s = seasonOnDate(today, nowHHMM(tz)) || seasonOnDate(today);
  if (!s) return res.status(400).json({ error: 'No season is running' });
  const week = Math.min(seasonWeekFor(s, today), seasonWeekCount(s) || 99);
  const out = applyBingoMark(u, s, week, req.body, 'coach');
  if (out.error) return res.status(400).json({ error: out.error });
  saveDB();
  res.json({ ok: true, bingo: out.bingo, awarded: out.awarded });
});

// The eight cards for a week, for Coach to read or rewrite.
app.get('/api/admin/bingo-cards/:week', adminAuth, (req, res) => {
  const w = Number(req.params.week);
  if (!(w >= 1 && w <= 26)) return res.status(400).json({ error: 'Bad week' });
  const P = BINGO_POOLS[w] || {};
  res.json({ week: w, size: BINGO_SIZE, cards: cardsForWeek(w),
             strands: { lesson: P.lesson || [], athlete: P.athlete || [], leader: P.leader || [] },
             pool: [].concat(P.lesson || [], P.athlete || [], P.leader || []) });
});

app.put('/api/admin/bingo-cards/:week', adminAuth, (req, res) => {
  const w = Number(req.params.week);
  if (!(w >= 1 && w <= 26)) return res.status(400).json({ error: 'Bad week' });
  const list = Array.isArray((req.body || {}).cards) ? req.body.cards : null;
  if (!list) return res.status(400).json({ error: 'Send the cards' });
  const n = BINGO_DRAWN;
  const clean = list.slice(0, 12).map((c, i) => ({
    id: String(c.id || ('w' + w + 'c' + (i + 1))).slice(0, 24),
    n: i + 1,
    word: String(c.word || '').slice(0, 40),
    mind: String(c.mind || '').slice(0, 40),
    squares: (Array.isArray(c.squares) ? c.squares : []).slice(0, n)
      .map(x => String(x || '').slice(0, 160))
  })).filter(c => c.squares.length === n);
  if (!clean.length) return res.status(400).json({ error: 'Every card needs exactly ' + n + ' squares' });
  db.bingo.weeks[w] = clean;
  saveDB();
  res.json({ ok: true, cards: clean });
});

// Put a week's cards back to the ones that ship with the season.
app.post('/api/admin/bingo-cards/:week/reset', adminAuth, (req, res) => {
  const w = Number(req.params.week);
  if (!(w >= 1 && w <= 8)) return res.status(400).json({ error: 'Bad week' });
  db.bingo.weeks[w] = buildCardsForWeek(w);
  saveDB();
  res.json({ ok: true, cards: db.bingo.weeks[w] });
});

app.get('/', (req, res) => res.json({ ok: true, service: 'ICA backend v8',
  // booleans only — never the values themselves. Lets Coach confirm setup at a glance.
  email: !!process.env.RESEND_API_KEY, signup: !!process.env.SIGNUP_SECRET }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('ICA backend v2 listening on ' + PORT));
