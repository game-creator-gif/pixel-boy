const MODES = new Set(['snake', 'tetris']);
const POLL_OPTIONS = new Set(['pacman', 'galaga', 'pinball']);
const POLL_ENDS_AT = Date.parse('2027-01-12T22:00:00Z');
const submissionTimes = new Map();
let referralTableReady = false;
let scoreSessionTableReady = false;

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

async function body(request) {
  const text = await request.text();
  if (text.length > 96000) throw new Error('Request body too large');
  return JSON.parse(text || '{}');
}

async function state(db, key, fallback) {
  const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}

async function saveState(db, key, value) {
  await db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, JSON.stringify(value)).run();
}

async function ensureReferralTable(db) {
  if (referralTableReady) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS referrals (visitor_hash TEXT PRIMARY KEY, referrer_id TEXT NOT NULL, created_at TEXT NOT NULL, claimed_at TEXT)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals(referrer_id, claimed_at)').run();
  if (!(await state(db, 'referralsTableMigrated', false))) {
    const legacy = await state(db, 'referrals', []);
    for (const entry of legacy) {
      if (!entry || !/^[A-Za-z0-9-]{16,64}$/.test(String(entry.referrerId || '')) || !/^[a-f0-9]{64}$/.test(String(entry.visitorHash || ''))) continue;
      await db.prepare('INSERT OR IGNORE INTO referrals (visitor_hash, referrer_id, created_at, claimed_at) VALUES (?, ?, ?, ?)')
        .bind(entry.visitorHash, entry.referrerId, entry.date || new Date().toISOString(), entry.claimedAt || null).run();
    }
    await saveState(db, 'referralsTableMigrated', true);
  }
  referralTableReady = true;
}

async function ensureScoreSessionTable(db) {
  if (scoreSessionTableReady) return;
  await db.prepare('CREATE TABLE IF NOT EXISTS score_sessions (run_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, mode TEXT NOT NULL, started_at INTEGER NOT NULL, start_level INTEGER NOT NULL DEFAULT 1, used_at INTEGER)').run();
  const columns = await db.prepare('PRAGMA table_info(score_sessions)').all();
  if (!columns.results.some((column) => column.name === 'start_level')) {
    await db.prepare('ALTER TABLE score_sessions ADD COLUMN start_level INTEGER NOT NULL DEFAULT 1').run();
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS score_sessions_profile_idx ON score_sessions(profile_id, mode, started_at)').run();
  scoreSessionTableReady = true;
}

function scoreWithinRunLimits(mode, score, meta, elapsedMs, startLevel) {
  if (elapsedMs < 1000 || elapsedMs > 6 * 60 * 60 * 1000) return false;
  if (mode === 'snake') {
    if (meta < 1 || meta > 9 || meta !== startLevel) return false;
    const stepMs = Math.max(45, 225 - (meta - 1) * 21);
    const maximum = Math.min(3000, Math.floor(elapsedMs / stepMs) * 10 + 10);
    return score <= maximum;
  }
  if (meta < startLevel || meta > Math.min(999, startLevel + Math.floor(elapsedMs / 1000) + 1)) return false;
  const maximum = Math.min(1_000_000_000, meta * meta * 2000 + 5000, 5000 + Math.floor(elapsedMs / 1000) * 3000);
  return score <= maximum;
}

async function validStoredProfileSecret(db, profileId, secret) {
  if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId) || !/^[A-Za-z0-9-]{32,80}$/.test(secret)) return false;
  const profiles = await state(db, 'profiles', {});
  const expected = profiles[profileId]?.secretHash;
  return Boolean(expected) && expected === await hash(secret);
}

async function readScores(db) {
  return { snake: await readCollection(db, 'scores:snake'), tetris: await readCollection(db, 'scores:tetris') };
}

async function readCollection(db, key) {
  const rows = await db.prepare('SELECT key, value FROM app_state WHERE key = ? OR key LIKE ? ORDER BY key')
    .bind(key, `${key}:%`).all();
  return rows.results.flatMap((row) => JSON.parse(row.value));
}

async function saveCollection(db, key, values) {
  const statements = [db.prepare('DELETE FROM app_state WHERE key = ? OR key LIKE ?').bind(key, `${key}:%`)];
  const chunkSize = 8;
  for (let start = 0; start < values.length || (start === 0 && values.length === 0); start += chunkSize) {
    const part = values.slice(start, start + chunkSize);
    statements.push(db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
      .bind(`${key}:${String(start / chunkSize).padStart(4, '0')}`, JSON.stringify(part)));
    if (values.length === 0) break;
  }
  await db.batch(statements);
}

async function adminData(db) {
  const data = await state(db, 'admin', {});
  return { banned: Array.isArray(data.banned) ? data.banned : [], bannedNames: Array.isArray(data.bannedNames) ? data.bannedNames : [], admins: Array.isArray(data.admins) ? data.admins : [] };
}

async function isBanned(db, id, name = '') {
  const data = await adminData(db);
  return (Boolean(id) && data.banned.some((entry) => entry.profileId === id))
    || (Boolean(name) && data.bannedNames.includes(String(name).trim().toLocaleLowerCase('en-US')));
}

async function adminIds(db) {
  return new Set((await adminData(db)).admins);
}

async function topPlayers(db, scores, mode) {
  const data = await adminData(db);
  const admins = new Set(data.admins);
  const bannedIds = new Set(data.banned.map((item) => item.profileId));
  const bannedNames = new Set(data.bannedNames);
  const result = [];
  const seen = new Set();
  for (const entry of scores[mode]) {
    if ((entry.profileId && bannedIds.has(entry.profileId))
      || (entry.name && bannedNames.has(String(entry.name).trim().toLocaleLowerCase('en-US')))) continue;
    const key = entry.profileId || `name:${String(entry.name || 'Player').trim().toLocaleLowerCase('en-US')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...entry, admin: admins.has(entry.profileId) });
    if (result.length === 3) break;
  }
  return result;
}

async function nameTaken(db, scores, name, profileId) {
  const normalized = name.toLocaleLowerCase('en-US');
  const profiles = await state(db, 'profiles', {});
  if (Object.entries(profiles).some(([id, profile]) => id !== profileId && String(profile.name || '').toLocaleLowerCase('en-US') === normalized)) return true;
  return [...MODES].some((mode) => scores[mode].some((entry) => entry.profileId !== profileId && String(entry.name || '').toLocaleLowerCase('en-US') === normalized));
}

async function hash(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function validSecret(db, profileId, secret, name, previousName, scores) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9-]{32,80}$/.test(secret)) return false;
  const profiles = await state(db, 'profiles', {});
  const profile = profiles[profileId];
  const secretHash = await hash(secret);
  if (profile?.secretHash) return profile.secretHash === secretHash;
  const entries = [...MODES].flatMap((mode) => scores[mode].filter((entry) => entry.profileId === profileId));
  const legacyNames = [name, previousName].filter(Boolean).map((value) => value.toLowerCase());
  const hasLegacyRecord = entries.some((entry) => legacyNames.includes(String(entry.name || '').toLowerCase()))
    || [...MODES].some((mode) => scores[mode].some((entry) => !entry.profileId && previousName && String(entry.name || '').toLowerCase() === previousName.toLowerCase()));
  if (entries.length && !hasLegacyRecord) return false;
  profiles[profileId] = { name, secretHash, updatedAt: new Date().toISOString() };
  await saveState(db, 'profiles', profiles);
  return true;
}

function limited(request) {
  const key = request.headers.get('cf-connecting-ip') || 'unknown';
  const now = Date.now();
  const recent = (submissionTimes.get(key) || []).filter((time) => now - time < 60000);
  if (recent.length >= 30) return true;
  recent.push(now);
  submissionTimes.set(key, recent);
  return false;
}

function cleanName(value) {
  return String(value || 'Player').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
}

function cleanAvatar(value) {
  return typeof value === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(value) && value.length <= 48000 ? value : '';
}

async function pollCounts(db) {
  const poll = await state(db, 'poll', { votes: [] });
  const counts = { pacman: 0, galaga: 0, pinball: 0 };
  for (const vote of poll.votes || []) {
    if (vote.option === 'galaxy') counts.galaga++;
    else if (POLL_OPTIONS.has(vote.option)) counts[vote.option]++;
  }
  return { counts, total: (poll.votes || []).length };
}

async function verifyAdmin(request, env, db) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const tokens = await state(db, 'adminTokens', {});
  if (!tokens[token] || tokens[token] < Date.now()) {
    delete tokens[token];
    await saveState(db, 'adminTokens', tokens);
    return false;
  }
  return true;
}

function legacyUserId(name) {
  return `legacy-${name}`;
}

function adminEntryMatches(entry, profileId) {
  return entry.profileId
    ? entry.profileId === profileId
    : profileId.startsWith('legacy-') && legacyUserId(cleanName(entry.name).toLowerCase()) === profileId;
}

export async function onRequest({ request, env }) {
  const db = env.DB;
  if (!db) return json({ error: 'Database is not configured' }, 503);
  const url = new URL(request.url);
  try {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

    if (url.pathname === '/api/migrate' && request.method === 'POST') {
      if (!env.MIGRATION_SECRET) return json({ error: 'Migration is disabled' }, 404);
      const supplied = request.headers.get('authorization') || '';
      if ((await hash(supplied)) !== (await hash(`Bearer ${env.MIGRATION_SECRET}`))) return json({ error: 'Unauthorized' }, 401);
      if (await state(db, 'migrationDone', false)) return json({ error: 'Data has already been imported' }, 409);
      const imported = await body(request);
      for (const key of ['scores:snake', 'scores:tetris', 'profiles', 'admin', 'poll', 'referrals']) {
        if (!Object.hasOwn(imported, key)) continue;
        if (key.startsWith('scores:')) await saveCollection(db, key, imported[key]);
        else await saveState(db, key, imported[key]);
      }
      await saveState(db, 'adminTokens', {});
      await saveState(db, 'migrationDone', true);
      return json({ ok: true });
    }

    if (url.pathname === '/api/referrals/claim') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (limited(request)) return json({ error: 'Too many requests; try again in a minute' }, 429);
      const input = await body(request);
      const profileId = String(input.profileId || '');
      const secret = String(input.secret || '');
      if (!(await validStoredProfileSecret(db, profileId, secret))) return json({ error: 'Profile verification failed' }, 403);
      await ensureReferralTable(db);
      const claimed = await db.prepare('UPDATE referrals SET claimed_at = ? WHERE referrer_id = ? AND claimed_at IS NULL RETURNING visitor_hash')
        .bind(new Date().toISOString(), profileId).all();
      const count = claimed.results.length;
      return json({ claimed: count, reward: count * 1000 });
    }

    if (url.pathname === '/api/referrals') {
      const isValidId = (value) => /^[A-Za-z0-9-]{16,64}$/.test(value);
      if (request.method === 'GET') {
        const referrerId = String(url.searchParams.get('referrerId') || '');
        if (!isValidId(referrerId)) return json({ error: 'Invalid referrer ID' }, 400);
        await ensureReferralTable(db);
        const row = await db.prepare('SELECT COUNT(*) AS count FROM referrals WHERE referrer_id = ?').bind(referrerId).first();
        return json({ count: Number(row?.count || 0) });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (limited(request)) return json({ error: 'Too many requests; try again in a minute' }, 429);
      const input = await body(request);
      const referrerId = String(input.referrerId || '');
      const visitorId = String(input.visitorId || '');
      const visitorSecret = String(input.visitorSecret || '');
      if (!isValidId(referrerId) || !isValidId(visitorId)) return json({ error: 'Invalid referral IDs' }, 400);
      if (referrerId === visitorId) return json({ ok: true, selfReferral: true }, 200);
      if (!(await validStoredProfileSecret(db, visitorId, visitorSecret))) return json({ error: 'Create a player profile before this referral counts' }, 403);
      await ensureReferralTable(db);
      const visitorHash = await hash(visitorId);
      const result = await db.prepare('INSERT OR IGNORE INTO referrals (visitor_hash, referrer_id, created_at) VALUES (?, ?, ?)')
        .bind(visitorHash, referrerId, new Date().toISOString()).run();
      const row = await db.prepare('SELECT COUNT(*) AS count FROM referrals WHERE referrer_id = ?').bind(referrerId).first();
      return json({ ok: true, alreadyReferred: !result.meta.changes, count: Number(row?.count || 0) }, result.meta.changes ? 201 : 200);
    }

    if (url.pathname === '/api/poll') {
      if (request.method === 'GET') return json({ error: 'Poll results are admin-only' }, 403);
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (Date.now() >= POLL_ENDS_AT) return json({ error: 'Voting is closed' }, 410);
      const input = await body(request);
      const option = String(input.option || '');
      const voterId = String(input.voterId || '').slice(0, 80);
      if (!POLL_OPTIONS.has(option) || !/^[A-Za-z0-9-]{16,80}$/.test(voterId)) return json({ error: 'Invalid poll vote' }, 400);
      if (limited(request)) return json({ error: 'Too many requests; try again in a minute' }, 429);
      const poll = await state(db, 'poll', { votes: [] });
      const voterHash = await hash(voterId);
      if ((poll.votes || []).some((vote) => vote.voterHash === voterHash)) return json({ ok: true, alreadyVoted: true });
      poll.votes = poll.votes || [];
      poll.votes.push({ voterHash, option, date: new Date().toISOString() });
      await saveState(db, 'poll', poll);
      return json({ ok: true, alreadyVoted: false }, 201);
    }

    if (url.pathname === '/api/leaderboard') {
      const mode = url.searchParams.get('mode');
      if (!MODES.has(mode)) return json({ error: 'mode must be snake or tetris' }, 400);
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
      return json(await topPlayers(db, await readScores(db), mode));
    }

    if (url.pathname === '/api/messages') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (limited(request)) return json({ error: 'Too many requests; try again in a minute' }, 429);
      const input = await body(request);
      const profileId = String(input.profileId || '');
      const secret = String(input.secret || '');
      if (!(await validStoredProfileSecret(db, profileId, secret))) return json({ error: 'Create or sync your player profile first' }, 403);
      const profiles = await state(db, 'profiles', {});
      const messages = await state(db, 'messages', []);
      if (input.action === 'inbox') {
        const received = messages.filter((message) => message.recipientId === profileId).slice(-100).reverse();
        return json({ messages: received });
      }
      const recipientId = String(input.recipientId || '');
      const text = String(input.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 180);
      if (!/^[A-Za-z0-9-]{16,64}$/.test(recipientId) || recipientId === profileId) return json({ error: 'Invalid message recipient' }, 400);
      if (!text) return json({ error: 'Write a message first' }, 400);
      if (!profiles[recipientId]) return json({ error: 'This player is not available for messages' }, 404);
      if (await isBanned(db, profileId, profiles[profileId]?.name || '')) return json({ error: 'This player is banned' }, 403);
      messages.push({ recipientId, senderId: profileId, senderName: cleanName(profiles[profileId]?.name), text, createdAt: new Date().toISOString() });
      await saveState(db, 'messages', messages.slice(-5000));
      return json({ ok: true }, 201);
    }

    if (url.pathname === '/api/admin/login') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      const { password, profileId } = await body(request);
      const expected = env.PIXELBOY_ADMIN_PASSWORD || '';
      if (!expected) return json({ error: 'Admin password is not configured on the game server' }, 503);
      const suppliedHash = await hash(String(password || ''));
      const expectedHash = await hash(expected);
      if (suppliedHash !== expectedHash) return json({ error: 'Incorrect password' }, 401);
      if (typeof profileId === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(profileId)) {
        const data = await adminData(db);
        if (!data.admins.includes(profileId)) { data.admins.push(profileId); await saveState(db, 'admin', data); }
      }
      const tokens = await state(db, 'adminTokens', {});
      const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
      tokens[token] = Date.now() + 8 * 60 * 60 * 1000;
      await saveState(db, 'adminTokens', tokens);
      return json({ ok: true, token });
    }

    if (url.pathname.startsWith('/api/admin/')) {
      if (!(await verifyAdmin(request, env, db))) return json({ error: 'Admin login required' }, 401);
      if (url.pathname === '/api/admin/poll') {
        if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
        return json(await pollCounts(db));
      }
      if (url.pathname === '/api/admin/users') {
        if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
        const users = new Map();
        const profiles = await state(db, 'profiles', {});
        for (const [profileId, profile] of Object.entries(profiles)) users.set(profileId, { profileId, name: profile.name || 'Player', avatar: '', banned: await isBanned(db, profileId) });
        const scores = await readScores(db);
        for (const mode of MODES) for (const entry of scores[mode]) {
          const id = entry.profileId || legacyUserId(cleanName(entry.name).toLowerCase());
          const user = users.get(id) || { profileId: id, name: entry.name || 'Player', avatar: entry.avatar || '', banned: await isBanned(db, entry.profileId || '', entry.name), legacy: !entry.profileId };
          if (Number(entry.score) > Number(user.score || 0)) user.score = entry.score;
          users.set(id, user);
        }
        return json([...users.values()].sort((a, b) => a.name.localeCompare(b.name)));
      }
      if (url.pathname === '/api/admin/reset-player-scores') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        const input = await body(request);
        const profileId = String(input.profileId || '').slice(0, 64);
        if (!(/^[A-Za-z0-9-]{16,64}$/.test(profileId) || (profileId.startsWith('legacy-') && profileId.length <= 64 && !/[\u0000-\u001f]/.test(profileId)))) return json({ error: 'Invalid player ID' }, 400);
        const scores = await readScores(db);
        let removed = 0;
        for (const mode of MODES) {
          const remaining = scores[mode].filter((entry) => !adminEntryMatches(entry, profileId));
          removed += scores[mode].length - remaining.length;
          if (remaining.length !== scores[mode].length) {
            scores[mode] = remaining;
            await saveCollection(db, `scores:${mode}`, remaining);
          }
        }
        return json({ ok: true, removed });
      }
      if (url.pathname === '/api/admin/rename-player') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        const input = await body(request);
        const profileId = String(input.profileId || '').slice(0, 64);
        const name = cleanName(input.name);
        if (!(/^[A-Za-z0-9-]{16,64}$/.test(profileId) || (profileId.startsWith('legacy-') && profileId.length <= 64 && !/[\u0000-\u001f]/.test(profileId)))) return json({ error: 'Invalid player ID' }, 400);
        const scores = await readScores(db);
        const targetExists = [...MODES].some((mode) => scores[mode].some((entry) => adminEntryMatches(entry, profileId)));
        const profiles = await state(db, 'profiles', {});
        if (!targetExists && !profiles[profileId]) return json({ error: 'Player not found' }, 404);
        const legacyNameBefore = profileId.startsWith('legacy-')
          ? [...MODES].flatMap((mode) => scores[mode]).find((entry) => adminEntryMatches(entry, profileId))?.name
          : '';
        const collisionInProfiles = Object.entries(profiles).some(([id, profile]) => id !== profileId && String(profile.name || '').toLowerCase() === name.toLowerCase());
        const collisionInScores = [...MODES].some((mode) => scores[mode].some((entry) => !adminEntryMatches(entry, profileId) && String(entry.name || '').toLowerCase() === name.toLowerCase()));
        if (collisionInProfiles || collisionInScores) return json({ error: 'This player name is already taken' }, 409);
        if (profiles[profileId]) {
          profiles[profileId] = { ...profiles[profileId], name, adminRenamedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          await saveState(db, 'profiles', profiles);
        }
        let updated = 0;
        for (const mode of MODES) {
          let modeUpdated = false;
          for (const entry of scores[mode]) {
            if (!adminEntryMatches(entry, profileId) || entry.name === name) continue;
            entry.name = name;
            updated++;
            modeUpdated = true;
          }
          if (modeUpdated) await saveCollection(db, `scores:${mode}`, scores[mode]);
        }
        const admin = await adminData(db);
        if (profileId.startsWith('legacy-')) {
          if (legacyNameBefore) {
            const oldName = cleanName(legacyNameBefore).toLowerCase();
            if (admin.bannedNames.includes(oldName)) {
              admin.bannedNames = admin.bannedNames.filter((item) => item !== oldName);
              admin.bannedNames.push(name.toLowerCase());
              await saveState(db, 'admin', admin);
            }
          }
        }
        return json({ ok: true, updated, name });
      }
      if (url.pathname === '/api/admin/ban') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        const input = await body(request);
        const profileId = String(input.profileId || '').slice(0, 64);
        const data = await adminData(db);
        if (profileId.startsWith('legacy-')) {
          const scores = await readScores(db);
          const entry = [...MODES].flatMap((mode) => scores[mode]).find((score) => !score.profileId && legacyUserId(cleanName(score.name).toLowerCase()) === profileId);
          if (!entry) return json({ error: 'Legacy player not found' }, 404);
          const name = cleanName(entry.name).toLocaleLowerCase('en-US');
          data.bannedNames = data.bannedNames.filter((item) => item !== name);
          if (input.banned) data.bannedNames.push(name);
        } else {
          if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return json({ error: 'Invalid profile ID' }, 400);
          data.banned = data.banned.filter((item) => item.profileId !== profileId);
          if (input.banned) data.banned.push({ profileId, date: new Date().toISOString() });
        }
        await saveState(db, 'admin', data);
        return json({ ok: true, banned: Boolean(input.banned) });
      }
      return json({ error: 'Not found' }, 404);
    }

    if (url.pathname === '/api/profile') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      const input = await body(request);
      const profileId = String(input.profileId || '').slice(0, 64);
      const secret = String(input.secret || '');
      let name = cleanName(input.name);
      const previousName = String(input.previousName || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16);
      const avatar = cleanAvatar(input.avatar);
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return json({ error: 'Invalid profile ID' }, 400);
      if (limited(request)) return json({ error: 'Too many updates; try again in a minute' }, 429);
      const profiles = await state(db, 'profiles', {});
      const storedProfile = profiles[profileId];
      const staleAdminName = Boolean(storedProfile?.adminRenamedAt && name === previousName && name !== storedProfile.name);
      if (staleAdminName) name = cleanName(storedProfile.name);
      const scores = await readScores(db);
      if (await isBanned(db, profileId, name)) return json({ error: 'This player is banned' }, 403);
      if (await nameTaken(db, scores, name, profileId)) return json({ error: 'This player name is already taken' }, 409);
      if (!(await validSecret(db, profileId, secret, name, previousName, scores))) return json({ error: 'Profile verification failed; reload the game and try again' }, 403);
      profiles[profileId] = { ...(profiles[profileId] || {}), name, updatedAt: new Date().toISOString() };
      if (!staleAdminName) delete profiles[profileId].adminRenamedAt;
      await saveState(db, 'profiles', profiles);
      let updated = 0;
      for (const mode of MODES) for (const entry of scores[mode]) {
        const matches = entry.profileId === profileId || (!entry.profileId && previousName && entry.name === previousName);
        if (!matches) continue;
        if (entry.profileId === profileId && entry.name === name && entry.avatar === avatar) continue;
        entry.profileId = profileId; entry.name = name; entry.avatar = avatar; updated++;
      }
      if (updated) for (const mode of MODES) await saveCollection(db, `scores:${mode}`, scores[mode]);
      return json({ ok: true, updated, name });
    }

    if (url.pathname === '/api/scores/session') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      if (limited(request)) return json({ error: 'Too many requests; try again in a minute' }, 429);
      const input = await body(request);
      const mode = input.mode;
      const profileId = String(input.profileId || '');
      const secret = String(input.secret || '');
      let name = cleanName(input.name);
      const startLevel = Number(input.level);
      if (!MODES.has(mode) || !/^[A-Za-z0-9-]{16,64}$/.test(profileId) || !Number.isInteger(startLevel) || startLevel < 1 || startLevel > 9) return json({ error: 'Invalid score session' }, 400);
      const scores = await readScores(db);
      const profiles = await state(db, 'profiles', {});
      name = cleanName(profiles[profileId]?.name || name);
      if (await isBanned(db, profileId, name)) return json({ error: 'This player is banned' }, 403);
      if (!(await validSecret(db, profileId, secret, name, '', scores))) return json({ error: 'Profile verification failed' }, 403);
      await ensureScoreSessionTable(db);
      await db.prepare('DELETE FROM score_sessions WHERE started_at < ?').bind(Date.now() - 24 * 60 * 60 * 1000).run();
      const runId = crypto.randomUUID();
      await db.prepare('INSERT INTO score_sessions (run_id, profile_id, mode, started_at, start_level, used_at) VALUES (?, ?, ?, ?, ?, NULL)')
        .bind(runId, profileId, mode, Date.now(), startLevel).run();
      return json({ runId }, 201);
    }

    if (url.pathname === '/api/scores') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
      const input = await body(request);
      const mode = input.mode;
      const score = Number(input.score);
      const meta = Number(input.meta);
      let name = cleanName(input.name);
      const avatar = cleanAvatar(input.avatar);
      const profileId = String(input.profileId || '').slice(0, 64);
      const secret = String(input.secret || '');
      const runId = String(input.runId || '');
      if (!MODES.has(mode) || !Number.isSafeInteger(score) || score < 1 || score > 1_000_000_000 || !Number.isSafeInteger(meta) || meta < 1 || meta > 999) return json({ error: 'Invalid score entry' }, 400);
      if (limited(request)) return json({ error: 'Too many scores; try again in a minute' }, 429);
      if (!/^[A-Za-z0-9-]{16,64}$/.test(profileId)) return json({ error: 'Invalid profile ID' }, 400);
      const scores = await readScores(db);
      const profiles = await state(db, 'profiles', {});
      name = cleanName(profiles[profileId]?.name || name);
      if (await isBanned(db, profileId, name)) return json({ error: 'This player is banned' }, 403);
      if (await nameTaken(db, scores, name, profileId)) return json({ error: 'This player name is already taken' }, 409);
      if (!(await validSecret(db, profileId, secret, name, '', scores))) return json({ error: 'Profile verification failed; reload the game and try again' }, 403);
      await ensureScoreSessionTable(db);
      const run = await db.prepare('SELECT profile_id, mode, started_at, start_level, used_at FROM score_sessions WHERE run_id = ?').bind(runId).first();
      const elapsedMs = Date.now() - Number(run?.started_at || 0);
      if (!run || run.profile_id !== profileId || run.mode !== mode || run.used_at || !scoreWithinRunLimits(mode, score, meta, elapsedMs, Number(run.start_level))) return json({ error: 'Score rejected by server verification' }, 403);
      const consumed = await db.prepare('UPDATE score_sessions SET used_at = ? WHERE run_id = ? AND used_at IS NULL RETURNING run_id')
        .bind(Date.now(), runId).first();
      if (!consumed) return json({ error: 'Score session has already been used' }, 409);
      profiles[profileId] = { ...(profiles[profileId] || {}), name, updatedAt: new Date().toISOString() };
      await saveState(db, 'profiles', profiles);
      scores[mode].push({ name, avatar, score, meta, profileId, date: new Date().toISOString() });
      scores[mode].sort((a, b) => b.score - a.score || b.meta - a.meta || a.date.localeCompare(b.date));
      scores[mode] = scores[mode].slice(0, 100);
      await saveCollection(db, `scores:${mode}`, scores[mode]);
      return json({ ok: true, leaderboard: await topPlayers(db, scores, mode) }, 201);
    }

    return json({ error: 'Not found' }, 404);
  } catch (error) {
    return json({ error: error.message || 'Invalid request' }, 400);
  }
}

