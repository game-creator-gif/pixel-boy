const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'leaderboards.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const ADMIN_PASSWORD_FILE = path.join(DATA_DIR, 'admin-password.txt');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');
const POLL_FILE = path.join(DATA_DIR, 'poll.json');
const REFERRALS_FILE = path.join(DATA_DIR, 'referrals.json');
const MODES = new Set(['snake', 'tetris']);
const POLL_OPTIONS = new Set(['pacman', 'galaga', 'pinball']);
const POLL_ENDS_AT = Date.parse('2027-01-12T22:00:00Z');
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || 'https://game-creator-gif.github.io').split(',').map((origin) => origin.trim()).filter(Boolean));
const submissionTimes = new Map();
const adminTokens = new Map();
const scoreSessions = new Map();

function scoreWithinRunLimits(mode, score, meta, elapsedMs, startLevel) {
  if (elapsedMs < 1000 || elapsedMs > 6 * 60 * 60 * 1000) return false;
  if (mode === 'snake') {
    if (meta < 1 || meta > 9 || meta !== startLevel) return false;
    const stepMs = Math.max(45, 225 - (meta - 1) * 21);
    return score <= Math.min(3000, Math.floor(elapsedMs / stepMs) * 10 + 10);
  }
  if (meta < startLevel || meta > Math.min(999, startLevel + Math.floor(elapsedMs / 1000) + 1)) return false;
  return score <= Math.min(1_000_000_000, meta * meta * 2000 + 5000, 5000 + Math.floor(elapsedMs / 1000) * 3000);
}

function readAdminData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
    return { banned: Array.isArray(parsed.banned) ? parsed.banned : [], bannedNames: Array.isArray(parsed.bannedNames) ? parsed.bannedNames : [], admins: Array.isArray(parsed.admins) ? parsed.admins : [] };
  } catch { return { banned: [], bannedNames: [], admins: [] }; }
}

function writeAdminData(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ADMIN_FILE, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function isBanned(profileId, name = '') {
  const data = readAdminData();
  return (Boolean(profileId) && data.banned.some((entry) => entry.profileId === profileId))
    || (Boolean(name) && data.bannedNames.includes(String(name).trim().toLocaleLowerCase('en-US')));
}

function legacyUserId(name) {
  return `legacy-${crypto.createHash('sha256').update(String(name || '').trim().toLocaleLowerCase('en-US')).digest('hex').slice(0, 48)}`;
}

function adminEntryMatches(entry, profileId) {
  return entry.profileId
    ? entry.profileId === profileId
    : profileId.startsWith('legacy-') && legacyUserId(entry.name) === profileId;
}

function isAdminProfile(profileId) {
  return Boolean(profileId) && readAdminData().admins.includes(profileId);
}

function topPlayers(scores, mode) {
  const seen = new Set();
  return scores[mode].filter((entry) => {
    if (isBanned(entry.profileId, entry.name)) return false;
    const key = entry.profileId || `name:${String(entry.name || 'Player').trim().toLocaleLowerCase('en-US')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3).map((entry) => ({ ...entry, admin: isAdminProfile(entry.profileId) }));
}

function hasAdminAccess(request) {
  const token = String(request.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const expires = adminTokens.get(token);
  if (!expires || expires < Date.now()) { adminTokens.delete(token); return false; }
  return true;
}

function nameTaken(scores, name, profileId) {
  const normalized = name.toLocaleLowerCase('en-US');
  let profiles = {};
  try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
  if (Object.entries(profiles).some(([id, profile]) => id !== profileId && String(profile.name || '').toLocaleLowerCase('en-US') === normalized)) return true;
  return [...MODES].some((mode) => scores[mode].some((entry) => entry.profileId !== profileId && String(entry.name || '').toLocaleLowerCase('en-US') === normalized));
}

function saveProfileName(profileId, name, secret) {
  let profiles = {};
  try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
  const secretHash = crypto.createHash('sha256').update(secret).digest('hex');
  profiles[profileId] = { ...(profiles[profileId] || {}), name, secretHash, updatedAt: new Date().toISOString() };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PROFILES_FILE, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');
}

function validProfileSecret(profileId, secret, name, previousName, scores) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9-]{32,80}$/.test(secret)) return false;
  let profiles = {};
  try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
  const profile = profiles[profileId];
  const secretHash = crypto.createHash('sha256').update(secret).digest('hex');
  if (profile?.secretHash) return crypto.timingSafeEqual(Buffer.from(profile.secretHash), Buffer.from(secretHash));
  const entries = [...MODES].flatMap((mode) => scores[mode].filter((entry) => entry.profileId === profileId));
  const legacyNames = [name, previousName].filter(Boolean).map((value) => value.toLowerCase());
  const hasLegacyRecord = entries.some((entry) => legacyNames.includes(String(entry.name || '').toLowerCase()))
    || [...MODES].some((mode) => scores[mode].some((entry) => !entry.profileId && previousName && String(entry.name || '').toLowerCase() === previousName.toLowerCase()));
  if (profile?.secretHash || (entries.length && !hasLegacyRecord)) return false;
  saveProfileName(profileId, name, secret);
  return true;
}

function readScores() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { snake: Array.isArray(parsed.snake) ? parsed.snake : [], tetris: Array.isArray(parsed.tetris) ? parsed.tetris : [] };
  } catch {
    return { snake: [], tetris: [] };
  }
}

function writeScores(scores) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporaryFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, `${JSON.stringify(scores, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryFile, DATA_FILE);
}

function readReferrals() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REFERRALS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function writeReferrals(referrals) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(REFERRALS_FILE, JSON.stringify(referrals, null, 2), 'utf8');
}

function validReferralProfileSecret(profileId, secret) {
  if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId) || !/^[A-Za-z0-9-]{32,80}$/.test(secret)) return false;
  let profiles = {};
  try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
  const expected = profiles[profileId]?.secretHash || '';
  const actual = crypto.createHash('sha256').update(secret).digest('hex');
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

function readPoll() {
  try {
    const parsed = JSON.parse(fs.readFileSync(POLL_FILE, 'utf8'));
    return { votes: Array.isArray(parsed.votes) ? parsed.votes : [] };
  } catch { return { votes: [] }; }
}

function pollCounts(votes) {
  const counts = { pacman: 0, galaga: 0, pinball: 0 };
  for (const vote of votes) {
    if (vote.option === 'galaxy') counts.galaga++;
    else if (POLL_OPTIONS.has(vote.option)) counts[vote.option]++;
  }
  return counts;
}

function writePoll(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(POLL_FILE, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function rateLimitKey(request) {
  return request.headers['cf-connecting-ip'] || request.socket.remoteAddress || 'unknown';
}

function allowSubmission(request) {
  const now = Date.now();
  const key = rateLimitKey(request);
  const recent = (submissionTimes.get(key) || []).filter((timestamp) => now - timestamp < 60_000);
  if (recent.length >= 30) return false;
  recent.push(now);
  submissionTimes.set(key, recent);
  return true;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 96000) {
        reject(new Error('Request body too large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); }
    });
    request.on('error', reject);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const origin = request.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    return response.end();
  }

  if (url.pathname === '/api/referrals/claim') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many updates; try again in a minute' });
    try {
      const body = await readBody(request);
      const profileId = String(body.profileId || '');
      const secret = String(body.secret || '');
      if (!validReferralProfileSecret(profileId, secret)) return sendJson(response, 403, { error: 'Profile verification failed' });
      const referrals = readReferrals();
      const pending = referrals.filter((entry) => entry.referrerId === profileId && !entry.claimedAt);
      const claimedAt = new Date().toISOString();
      pending.forEach((entry) => { entry.claimedAt = claimedAt; });
      if (pending.length) writeReferrals(referrals);
      return sendJson(response, 200, { claimed: pending.length, reward: pending.length * 1000 });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid referral claim' }); }
  }

  if (url.pathname === '/api/referrals') {
    const isValidId = (value) => /^[A-Za-z0-9-]{16,64}$/.test(value);
    if (request.method === 'GET') {
      const referrerId = String(url.searchParams.get('referrerId') || '');
      if (!isValidId(referrerId)) return sendJson(response, 400, { error: 'Invalid referrer ID' });
      return sendJson(response, 200, { count: readReferrals().filter((entry) => entry.referrerId === referrerId).length });
    }
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many updates; try again in a minute' });
    try {
      const body = await readBody(request);
      const referrerId = String(body.referrerId || '');
      const visitorId = String(body.visitorId || '');
      const visitorSecret = String(body.visitorSecret || '');
      if (!isValidId(referrerId) || !isValidId(visitorId)) return sendJson(response, 400, { error: 'Invalid referral IDs' });
      if (referrerId === visitorId) return sendJson(response, 200, { ok: true, selfReferral: true });
      if (!validReferralProfileSecret(visitorId, visitorSecret)) return sendJson(response, 403, { error: 'Create a player profile before this referral counts' });
      const referrals = readReferrals();
      const visitorHash = crypto.createHash('sha256').update(visitorId).digest('hex');
      const existing = referrals.find((entry) => entry.visitorHash === visitorHash);
      if (!existing) {
        referrals.push({ referrerId, visitorHash, date: new Date().toISOString() });
        writeReferrals(referrals);
      }
      return sendJson(response, existing ? 200 : 201, { ok: true, alreadyReferred: Boolean(existing), count: referrals.filter((entry) => entry.referrerId === referrerId).length });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid referral' }); }
  }

  if (url.pathname === '/api/poll') {
    if (request.method === 'GET') return sendJson(response, 403, { error: 'Poll results are admin-only' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    if (Date.now() >= POLL_ENDS_AT) return sendJson(response, 410, { error: 'Voting is closed' });
    try {
      const body = await readBody(request);
      const option = String(body.option || '');
      const voterId = String(body.voterId || '').slice(0, 80);
      if (!POLL_OPTIONS.has(option) || !/^[A-Za-z0-9-]{16,80}$/.test(voterId)) return sendJson(response, 400, { error: 'Invalid poll vote' });
      if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many requests; try again in a minute' });
      const data = readPoll();
      const voterHash = crypto.createHash('sha256').update(voterId).digest('hex');
      if (data.votes.some((vote) => vote.voterHash === voterHash)) return sendJson(response, 200, { ok: true, alreadyVoted: true });
      data.votes.push({ voterHash, option, date: new Date().toISOString() });
      writePoll(data);
      return sendJson(response, 201, { ok: true, alreadyVoted: false });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid request' }); }
  }

  if (url.pathname === '/api/leaderboard') {
    const mode = url.searchParams.get('mode');
    if (!MODES.has(mode)) return sendJson(response, 400, { error: 'mode must be snake or tetris' });
    const scores = readScores();
    if (request.method === 'GET') return sendJson(response, 200, topPlayers(scores, mode));
    return sendJson(response, 405, { error: 'Method not allowed' });
  }

  if (url.pathname === '/api/messages') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many requests; try again in a minute' });
    try {
      const input = await readBody(request);
      const profileId = String(input.profileId || '');
      const secret = String(input.secret || '');
      if (!validReferralProfileSecret(profileId, secret)) return sendJson(response, 403, { error: 'Create or sync your player profile first' });
      let profiles = {};
      try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
      let messages = [];
      try { messages = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'messages.json'), 'utf8')); } catch {}
      if (input.action === 'inbox') return sendJson(response, 200, { messages: messages.filter((item) => item.recipientId === profileId).slice(-100).reverse() });
      const recipientId = String(input.recipientId || '');
      const text = String(input.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 180);
      if (!/^[A-Za-z0-9-]{16,64}$/.test(recipientId) || recipientId === profileId) return sendJson(response, 400, { error: 'Invalid message recipient' });
      if (!text) return sendJson(response, 400, { error: 'Write a message first' });
      if (!profiles[recipientId]) return sendJson(response, 404, { error: 'This player is not available for messages' });
      if (isBanned(profileId, profiles[profileId]?.name || '')) return sendJson(response, 403, { error: 'This player is banned' });
      messages.push({ recipientId, senderId: profileId, senderName: profiles[profileId]?.name || 'Player', text, createdAt: new Date().toISOString() });
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'messages.json'), `${JSON.stringify(messages.slice(-5000), null, 2)}\n`, 'utf8');
      return sendJson(response, 201, { ok: true });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid message' }); }
  }

  if (url.pathname === '/api/admin/login') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const { password, profileId } = await readBody(request);
      const expectedPassword = process.env.PIXELBOY_ADMIN_PASSWORD || (fs.existsSync(ADMIN_PASSWORD_FILE) ? fs.readFileSync(ADMIN_PASSWORD_FILE, 'utf8').trim() : '');
      if (!expectedPassword) return sendJson(response, 503, { error: 'Admin password is not configured on the game server' });
      if (typeof password !== 'string' || password.length !== expectedPassword.length || !crypto.timingSafeEqual(Buffer.from(password), Buffer.from(expectedPassword))) return sendJson(response, 401, { error: 'Incorrect password' });
      if (typeof profileId === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(profileId)) {
        const data = readAdminData();
        if (!data.admins.includes(profileId)) { data.admins.push(profileId); writeAdminData(data); }
      }
      const token = crypto.randomBytes(32).toString('hex');
      adminTokens.set(token, Date.now() + 8 * 60 * 60 * 1000);
      return sendJson(response, 200, { ok: true, token });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid request' }); }
  }

  if (url.pathname === '/api/admin/users') {
    if (!hasAdminAccess(request)) return sendJson(response, 401, { error: 'Admin login required' });
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed' });
    const users = new Map();
    try {
      const profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
      for (const [profileId, profile] of Object.entries(profiles)) users.set(profileId, { profileId, name: profile.name || 'Player', avatar: '', banned: isBanned(profileId) });
    } catch {}
    const scores = readScores();
    for (const mode of MODES) for (const entry of scores[mode]) {
      if (!entry.profileId) {
        const legacyId = legacyUserId(entry.name);
        const legacyUser = users.get(legacyId) || { profileId: legacyId, name: entry.name || 'Player', avatar: entry.avatar || '', banned: isBanned('', entry.name), legacy: true };
        if (Number(entry.score) > Number(legacyUser.score || 0)) legacyUser.score = entry.score;
        users.set(legacyId, legacyUser);
        continue;
      }
      const user = users.get(entry.profileId) || { profileId: entry.profileId, name: entry.name || 'Player', avatar: entry.avatar || '', banned: isBanned(entry.profileId) };
      if (Number(entry.score) > Number(user.score || 0)) user.score = entry.score;
      users.set(entry.profileId, user);
    }
    return sendJson(response, 200, [...users.values()].sort((a, b) => a.name.localeCompare(b.name)));
  }

  if (url.pathname === '/api/admin/reset-player-scores') {
    if (!hasAdminAccess(request)) return sendJson(response, 401, { error: 'Admin login required' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const input = await readBody(request);
      const profileId = String(input.profileId || '').slice(0, 64);
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return sendJson(response, 400, { error: 'Invalid player ID' });
      const scores = readScores();
      let removed = 0;
      for (const mode of MODES) {
        const remaining = scores[mode].filter((entry) => !adminEntryMatches(entry, profileId));
        removed += scores[mode].length - remaining.length;
        if (remaining.length !== scores[mode].length) scores[mode] = remaining;
      }
      if (removed) writeScores(scores);
      return sendJson(response, 200, { ok: true, removed });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Could not reset scores' }); }
  }

  if (url.pathname === '/api/admin/rename-player') {
    if (!hasAdminAccess(request)) return sendJson(response, 401, { error: 'Admin login required' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const input = await readBody(request);
      const profileId = String(input.profileId || '').slice(0, 64);
      const name = String(input.name || 'Player').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return sendJson(response, 400, { error: 'Invalid player ID' });
      const scores = readScores();
      const profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
      const targetExists = [...MODES].some((mode) => scores[mode].some((entry) => adminEntryMatches(entry, profileId))) || Boolean(profiles[profileId]);
      if (!targetExists) return sendJson(response, 404, { error: 'Player not found' });
      const legacyNameBefore = profileId.startsWith('legacy-')
        ? [...MODES].flatMap((mode) => scores[mode]).find((entry) => adminEntryMatches(entry, profileId))?.name
        : '';
      const profileCollision = Object.entries(profiles).some(([id, profile]) => id !== profileId && String(profile.name || '').toLowerCase() === name.toLowerCase());
      const scoreCollision = [...MODES].some((mode) => scores[mode].some((entry) => !adminEntryMatches(entry, profileId) && String(entry.name || '').toLowerCase() === name.toLowerCase()));
      if (profileCollision || scoreCollision) return sendJson(response, 409, { error: 'This player name is already taken' });
      if (profiles[profileId]) {
        profiles[profileId] = { ...profiles[profileId], name, adminRenamedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        fs.writeFileSync(PROFILES_FILE, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8');
      }
      let updated = 0;
      for (const mode of MODES) for (const entry of scores[mode]) {
        if (!adminEntryMatches(entry, profileId) || entry.name === name) continue;
        entry.name = name;
        updated++;
      }
      if (updated) writeScores(scores);
      if (legacyNameBefore) {
        const admin = readAdminData();
        const oldName = String(legacyNameBefore).trim().toLowerCase();
        if (admin.bannedNames.includes(oldName)) {
          admin.bannedNames = admin.bannedNames.filter((item) => item !== oldName);
          admin.bannedNames.push(name.toLowerCase());
          writeAdminData(admin);
        }
      }
      return sendJson(response, 200, { ok: true, updated, name });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Could not rename player' }); }
  }

  if (url.pathname === '/api/admin/poll') {
    if (!hasAdminAccess(request)) return sendJson(response, 401, { error: 'Admin login required' });
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'Method not allowed' });
    const data = readPoll();
    return sendJson(response, 200, { counts: pollCounts(data.votes), total: data.votes.length });
  }

  if (url.pathname === '/api/admin/ban') {
    if (!hasAdminAccess(request)) return sendJson(response, 401, { error: 'Admin login required' });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const body = await readBody(request);
      const profileId = String(body.profileId || '').slice(0, 64);
      const data = readAdminData();
      if (profileId.startsWith('legacy-')) {
        const legacyName = [...MODES].flatMap((mode) => readScores()[mode]).find((entry) => !entry.profileId && legacyUserId(entry.name) === profileId)?.name;
        if (!legacyName) return sendJson(response, 404, { error: 'Legacy player not found' });
        const normalizedName = String(legacyName).trim().toLocaleLowerCase('en-US');
        data.bannedNames = data.bannedNames.filter((name) => name !== normalizedName);
        if (body.banned) data.bannedNames.push(normalizedName);
        writeAdminData(data);
        return sendJson(response, 200, { ok: true, banned: Boolean(body.banned) });
      }
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return sendJson(response, 400, { error: 'Invalid profile ID' });
      data.banned = data.banned.filter((entry) => entry.profileId !== profileId);
      if (body.banned) data.banned.push({ profileId, date: new Date().toISOString() });
      writeAdminData(data);
      return sendJson(response, 200, { ok: true, banned: Boolean(body.banned) });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid request' }); }
  }

  if (url.pathname === '/api/profile') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const profile = await readBody(request);
      const profileId = String(profile.profileId || '').slice(0, 64);
      const secret = String(profile.secret || '');
      let name = String(profile.name || 'Player').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
      const previousName = String(profile.previousName || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16);
      const avatar = typeof profile.avatar === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(profile.avatar) && profile.avatar.length <= 48000 ? profile.avatar : '';
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return sendJson(response, 400, { error: 'Invalid profile ID' });
      if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many updates; try again in a minute' });
      const scores = readScores();
      let profiles = {};
      try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch {}
      const storedProfile = profiles[profileId];
      const staleAdminName = Boolean(storedProfile?.adminRenamedAt && name === previousName && name !== storedProfile.name);
      if (staleAdminName) name = String(storedProfile.name);
      if (isBanned(profileId, name)) return sendJson(response, 403, { error: 'This player is banned' });
      if (nameTaken(scores, name, profileId)) return sendJson(response, 409, { error: 'This player name is already taken' });
      if (!validProfileSecret(profileId, secret, name, previousName, scores)) return sendJson(response, 403, { error: 'Profile verification failed; reload the game and try again' });
      saveProfileName(profileId, name, secret);
      if (!staleAdminName && profiles[profileId]?.adminRenamedAt) {
        const updatedProfiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
        delete updatedProfiles[profileId].adminRenamedAt;
        fs.writeFileSync(PROFILES_FILE, `${JSON.stringify(updatedProfiles, null, 2)}\n`, 'utf8');
      }
      let updated = 0;
      for (const mode of MODES) {
        for (const entry of scores[mode]) {
          const matchesProfile = entry.profileId === profileId;
          const matchesLegacyEntry = !entry.profileId && previousName && entry.name === previousName;
          if (!matchesProfile && !matchesLegacyEntry) continue;
          const changed = entry.profileId !== profileId || entry.name !== name || entry.avatar !== avatar;
          if (!changed) continue;
          entry.profileId = profileId;
          entry.name = name;
          entry.avatar = avatar;
          updated++;
        }
      }
      if (updated) writeScores(scores);
      return sendJson(response, 200, { ok: true, updated, name });
    } catch (error) {
      return sendJson(response, 400, { error: error.message || 'Invalid request' });
    }
  }

  if (url.pathname === '/api/scores/session') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many requests; try again in a minute' });
    try {
      const input = await readBody(request);
      const mode = input.mode;
      const profileId = String(input.profileId || '');
      const secret = String(input.secret || '');
      const name = String(input.name || 'Player').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
      const startLevel = Number(input.level);
      if (!MODES.has(mode) || !/^[A-Za-z0-9-]{16,64}$/.test(profileId) || !Number.isInteger(startLevel) || startLevel < 1 || startLevel > 9) return sendJson(response, 400, { error: 'Invalid score session' });
      const scores = readScores();
      if (isBanned(profileId, name)) return sendJson(response, 403, { error: 'This player is banned' });
      if (!validProfileSecret(profileId, secret, name, '', scores)) return sendJson(response, 403, { error: 'Profile verification failed' });
      const runId = crypto.randomUUID();
      for (const [sessionId, session] of scoreSessions) if (Date.now() - session.startedAt > 24 * 60 * 60 * 1000) scoreSessions.delete(sessionId);
      scoreSessions.set(runId, { profileId, mode, startLevel, startedAt: Date.now(), used: false });
      return sendJson(response, 201, { runId });
    } catch (error) { return sendJson(response, 400, { error: error.message || 'Invalid score session' }); }
  }

  if (url.pathname === '/api/scores') {
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Method not allowed' });
    try {
      const submission = await readBody(request);
      const mode = submission.mode;
      const score = Number(submission.score);
      const meta = Number(submission.meta);
      let name = String(submission.name || 'Player').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
      const avatar = typeof submission.avatar === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(submission.avatar) && submission.avatar.length <= 48000 ? submission.avatar : '';
      const profileId = String(submission.profileId || '').slice(0, 64);
      const secret = String(submission.secret || '');
      const runId = String(submission.runId || '');
      if (!MODES.has(mode) || !Number.isSafeInteger(score) || score < 1 || score > 1_000_000_000 || !Number.isSafeInteger(meta) || meta < 1 || meta > 999) {
        return sendJson(response, 400, { error: 'Invalid score entry' });
      }
      if (!allowSubmission(request)) return sendJson(response, 429, { error: 'Too many scores; try again in a minute' });
      const scores = readScores();
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return sendJson(response, 400, { error: 'Invalid profile ID' });
      try {
        const profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
        name = String(profiles[profileId]?.name || name);
      } catch {}
      if (isBanned(profileId, name)) return sendJson(response, 403, { error: 'This player is banned' });
      if (nameTaken(scores, name, profileId)) return sendJson(response, 409, { error: 'This player name is already taken' });
      if (!validProfileSecret(profileId, secret, name, '', scores)) return sendJson(response, 403, { error: 'Profile verification failed; reload the game and try again' });
      const run = scoreSessions.get(runId);
      if (!run || run.used || run.profileId !== profileId || run.mode !== mode || !scoreWithinRunLimits(mode, score, meta, Date.now() - run.startedAt, run.startLevel)) return sendJson(response, 403, { error: 'Score rejected by server verification' });
      run.used = true;
      saveProfileName(profileId, name, secret);
      scores[mode].push({ name, avatar, score, meta, profileId, date: new Date().toISOString() });
      scores[mode].sort((a, b) => b.score - a.score || b.meta - a.meta || a.date.localeCompare(b.date));
      scores[mode] = scores[mode].slice(0, 100);
      writeScores(scores);
      return sendJson(response, 201, { ok: true, leaderboard: topPlayers(scores, mode) });
    } catch (error) {
      return sendJson(response, 400, { error: error.message || 'Invalid request' });
    }
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { error: 'Method not allowed' });
  const relativePath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const filePath = path.resolve(ROOT, `.${relativePath}`);
  if (!filePath.startsWith(`${ROOT}${path.sep}`)) return sendJson(response, 403, { error: 'Forbidden' });
  fs.readFile(filePath, (error, content) => {
    if (error) return sendJson(response, 404, { error: 'Not found' });
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
    response.writeHead(200, { 'Content-Type': types[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    response.end(request.method === 'HEAD' ? undefined : content);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Pixel Boy server is running at http://${HOST}:${PORT}`);
  console.log(`Leaderboard data: ${DATA_FILE}`);
  if (!process.env.PIXELBOY_ADMIN_PASSWORD && !fs.existsSync(ADMIN_PASSWORD_FILE)) console.log(`Set the admin password in ${ADMIN_PASSWORD_FILE}`);
});

