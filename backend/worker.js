const ALLOWED_ORIGINS = new Set([
  'https://till-g03.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000'
]);

const VOTE_LABELS = { game: 'Ein Spiel im Chaosministerium', radio: 'Ein eigenes Bibi-Radio', map: 'Eine Karte der Republik' };
const PARTY_LABELS = { cook: 'Kochpartei', tekk: 'Hardtekk-Fraktion', rest: 'Partei der Pause' };
// Botschaft: only SHA-256 hashes of the private tokens live in code.
const BOTSCHAFT_TOKEN_HASHES = {
  '915c4464b60b3381b637320d2991240182f23abeedadf58463e49332cd752f16': 'bibi',
  '0ba6061af19d7f0a00cae59c15a1e7d9f6a8b6f9b99507e1355359b0deef2f68': 'klappi'
};

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function botschaftSender(request) {
  const token = request.headers.get('x-botschaft-token') || '';
  if (!token) return null;
  return BOTSCHAFT_TOKEN_HASHES[await sha256Hex(token)] || null;
}

async function ensureBotschaft(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS botschaft_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`).run();
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin) ? origin : 'https://till-g03.github.io',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-botschaft-token',
    'Vary': 'Origin'
  };
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(request) }
  });
}

function clean(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validDeviceId(value) {
  return /^[a-zA-Z0-9-]{16,80}$/.test(String(value || ''));
}

function containsLink(value) {
  return /(https?:\/\/|www\.)/i.test(value);
}

async function addEvent(db, kind, text) {
  await db.prepare('INSERT INTO events(kind,text) VALUES(?,?)').bind(kind, text).run();
}

async function adjustState(db, { treasury = 0, approval = 0, mood = 0, chaos = 0 } = {}) {
  await db.prepare(`
    UPDATE republic_state SET
      treasury = treasury + ?,
      approval = MAX(0, MIN(100, approval + ?)),
      mood = MAX(0, MIN(100, mood + ?)),
      chaos = MAX(0, MIN(100, chaos + ?))
    WHERE id = 1
  `).bind(treasury, approval, mood, chaos).run();
}

async function getState(db) {
  const [state, citizens, votes, parties, guestbook, events, latestDecree] = await Promise.all([
    db.prepare('SELECT treasury,approval,mood,chaos FROM republic_state WHERE id=1').first(),
    db.prepare('SELECT name,law,passport_number,created_at FROM citizens ORDER BY created_at DESC LIMIT 20').all(),
    db.prepare('SELECT choice,COUNT(*) AS count FROM votes GROUP BY choice').all(),
    db.prepare('SELECT party,COUNT(*) AS count FROM party_members GROUP BY party').all(),
    db.prepare('SELECT name,message,created_at FROM guestbook ORDER BY id DESC LIMIT 30').all(),
    db.prepare('SELECT kind,text,created_at FROM events ORDER BY id DESC LIMIT 30').all(),
    db.prepare('SELECT number,text,created_at FROM decrees ORDER BY number DESC LIMIT 1').first()
  ]);

  const citizenCount = await db.prepare('SELECT COUNT(*) AS count FROM citizens').first();
  return {
    state,
    citizenCount: citizenCount.count,
    citizens: citizens.results,
    votes: Object.fromEntries(votes.results.map(row => [row.choice, row.count])),
    parties: Object.fromEntries(parties.results.map(row => [row.party, row.count])),
    guestbook: guestbook.results,
    events: events.results,
    latestDecree
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(request) });

    try {
      if (request.method === 'GET' && url.pathname === '/api/state') {
        return json(request, await getState(env.DB));
      }

      if (request.method === 'GET' && url.pathname === '/api/botschaft/health') {
        return json(request, { ok: true, service: 'botschaft-republik-bibi' });
      }

      if (url.pathname === '/api/botschaft/messages' && (request.method === 'GET' || request.method === 'POST')) {
        const sender = await botschaftSender(request);
        if (!sender) return json(request, { error: 'Ungültiger Botschafts-Token' }, 401);
        await ensureBotschaft(env.DB);
        if (request.method === 'GET') {
          const rows = await env.DB.prepare(
            'SELECT id,sender,body,created_at FROM botschaft_messages ORDER BY id DESC LIMIT 50'
          ).all();
          return json(request, { messages: rows.results.reverse() });
        }
        const body = await request.json().catch(() => ({}));
        const text = clean(body.body, 2000);
        if (text.length < 1) return json(request, { error: 'Leere Nachricht' }, 400);
        const inserted = await env.DB.prepare(
          'INSERT INTO botschaft_messages(sender,body) VALUES(?,?)'
        ).bind(sender, text).run();
        const message = await env.DB.prepare(
          'SELECT id,sender,body,created_at FROM botschaft_messages WHERE id=?'
        ).bind(inserted.meta.last_row_id).first();
        return json(request, { message }, 201);
      }

      if (request.method !== 'POST') return json(request, { error: 'Nicht gefunden' }, 404);
      const body = await request.json().catch(() => ({}));
      if (!validDeviceId(body.deviceId)) return json(request, { error: 'Ungültige Geräte-ID' }, 400);

      if (url.pathname === '/api/citizens') {
        const name = clean(body.name, 40);
        const law = clean(body.law, 180);
        if (name.length < 2 || law.length < 5 || containsLink(name + law)) {
          return json(request, { error: 'Bitte Name und Gesetzesvorschlag ohne Links eingeben.' }, 400);
        }
        const existing = await env.DB.prepare('SELECT * FROM citizens WHERE device_id=?').bind(body.deviceId).first();
        if (existing) return json(request, { citizen: existing, state: await getState(env.DB) });
        const passport = 'BIBI-' + Math.floor(100000 + Math.random() * 900000);
        await env.DB.prepare('INSERT INTO citizens(device_id,name,law,passport_number) VALUES(?,?,?,?)')
          .bind(body.deviceId, name, law, passport).run();
        await addEvent(env.DB, 'citizen', `${name} ist der Republik Bibi beigetreten und schlägt vor: „${law}“`);
        await adjustState(env.DB, { mood: 1 });
        const citizen = await env.DB.prepare('SELECT * FROM citizens WHERE device_id=?').bind(body.deviceId).first();
        return json(request, { citizen, state: await getState(env.DB) }, 201);
      }

      if (url.pathname === '/api/vote') {
        const choice = clean(body.choice, 20);
        if (!VOTE_LABELS[choice]) return json(request, { error: 'Ungültige Stimme' }, 400);
        const existing = await env.DB.prepare('SELECT choice FROM votes WHERE device_id=?').bind(body.deviceId).first();
        await env.DB.prepare(`
          INSERT INTO votes(device_id,choice,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
          ON CONFLICT(device_id) DO UPDATE SET choice=excluded.choice,updated_at=CURRENT_TIMESTAMP
        `).bind(body.deviceId, choice).run();
        if (!existing || existing.choice !== choice) {
          await addEvent(env.DB, 'vote', `Eine Stimme für „${VOTE_LABELS[choice]}“ wurde gezählt.`);
        }
        return json(request, { state: await getState(env.DB) });
      }

      if (url.pathname === '/api/party') {
        const party = clean(body.party, 20);
        if (!PARTY_LABELS[party]) return json(request, { error: 'Ungültige Partei' }, 400);
        const citizen = await env.DB.prepare('SELECT name FROM citizens WHERE device_id=?').bind(body.deviceId).first();
        const existing = await env.DB.prepare('SELECT party FROM party_members WHERE device_id=?').bind(body.deviceId).first();
        await env.DB.prepare(`
          INSERT INTO party_members(device_id,party,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
          ON CONFLICT(device_id) DO UPDATE SET party=excluded.party,updated_at=CURRENT_TIMESTAMP
        `).bind(body.deviceId, party).run();
        if (!existing || existing.party !== party) {
          await addEvent(env.DB, 'party', `${citizen?.name || 'Ein Besucher'} ist der ${PARTY_LABELS[party]} beigetreten.`);
          await adjustState(env.DB, { mood: party === 'rest' ? 1 : 0, chaos: party === 'tekk' ? 1 : 0 });
        }
        return json(request, { state: await getState(env.DB) });
      }

      if (url.pathname === '/api/guestbook') {
        const name = clean(body.name, 40);
        const message = clean(body.message, 280);
        if (name.length < 2 || message.length < 2 || containsLink(name + message)) {
          return json(request, { error: 'Bitte Name und Nachricht ohne Links eingeben.' }, 400);
        }
        const recent = await env.DB.prepare(`
          SELECT COUNT(*) AS count FROM guestbook
          WHERE device_id=? AND created_at >= datetime('now','-1 minute')
        `).bind(body.deviceId).first();
        if (recent.count >= 3) return json(request, { error: 'Kurz durchatmen. Dann darfst du wieder schreiben.' }, 429);
        await env.DB.prepare('INSERT INTO guestbook(device_id,name,message) VALUES(?,?,?)')
          .bind(body.deviceId, name, message).run();
        await addEvent(env.DB, 'guestbook', `${name} hat ins Gästebuch der Republik geschrieben.`);
        return json(request, { state: await getState(env.DB) }, 201);
      }

      if (url.pathname === '/api/decree') {
        const text = clean(body.text, 220);
        if (text.length < 10 || containsLink(text)) return json(request, { error: 'Ungültiges Dekret' }, 400);
        const inserted = await env.DB.prepare('INSERT INTO decrees(text) VALUES(?)').bind(text).run();
        const decree = await env.DB.prepare('SELECT number,text,created_at FROM decrees WHERE number=?').bind(inserted.meta.last_row_id).first();
        await addEvent(env.DB, 'decree', `Dekret Nr. ${String(decree.number).padStart(3,'0')}: ${text}`);
        await adjustState(env.DB, { approval: 0, chaos: 1 });
        return json(request, { decree, state: await getState(env.DB) }, 201);
      }

      if (url.pathname === '/api/pot') {
        const recent = await env.DB.prepare(`
          SELECT COUNT(*) AS count FROM events
          WHERE kind='pot' AND created_at >= datetime('now','-1 minute')
        `).first();
        if (recent.count >= 20) return json(request, { error: 'Der Topf muss kurz abkühlen.' }, 429);
        await adjustState(env.DB, { treasury: 100, mood: 1 });
        await addEvent(env.DB, 'pot', '100 Kochtaler wurden in die Staatskasse eingezahlt.');
        return json(request, { state: await getState(env.DB) });
      }

      return json(request, { error: 'Nicht gefunden' }, 404);
    } catch (error) {
      console.error(error);
      return json(request, { error: 'Die Republik hat gerade Schluckauf.' }, 500);
    }
  }
};
