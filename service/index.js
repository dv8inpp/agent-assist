require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const { randomUUID, randomBytes } = require('crypto');
const { embed, provider: embeddingsProvider, dimensions: embeddingDims } = require('./embeddings');
const { getSetting, setSetting, setEncryptedSetting, decryptSecret, sendLoginCode, sendTestEmail } = require('./notify');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ASSIST_API_KEY;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const app = express();
// If this ever sits behind NPM/a reverse proxy, req.ip should reflect the
// real client IP (from X-Forwarded-For) rather than the proxy's own -
// needed for the IP allowlist below to work correctly either way.
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

// IP allowlist - if IP_ALLOWLIST is configured (comma-separated IPs or
// CIDR ranges), only those can reach anything below. Applied before
// everything, including the login routes, so an unlisted IP can't even
// attempt to log in. Empty/unset = no restriction (default, non-breaking).
function ipInCidr(ip, cidr) {
  if (!cidr.includes('/')) return ip === cidr;
  const [range, bits] = cidr.split('/');
  const mask = ~(2 ** (32 - Number(bits)) - 1);
  const ipToInt = (addr) => addr.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  try {
    return (ipToInt(ip) & mask) === (ipToInt(range) & mask);
  } catch {
    return false;
  }
}

app.use(async (req, res, next) => {
  try {
    const allowlistRaw = await getSetting(pool, 'IP_ALLOWLIST');
    const allowlist = (allowlistRaw || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowlist.length === 0) return next(); // not configured - no restriction

    const clientIp = (req.ip || '').replace('::ffff:', ''); // normalize IPv4-mapped IPv6
    if (allowlist.some((entry) => ipInCidr(clientIp, entry))) return next();
    return res.status(403).json({ error: 'access denied from this network' });
  } catch (err) {
    console.error('[assist] IP allowlist check failed:', err.message);
    next(); // fail open on an unexpected error - a config bug shouldn't lock everyone out
  }
});

// Health check is intentionally public - no API key required, so the box
// itself and its Postgres connection can be checked without a secret.
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: true });
  } catch (err) {
    res.status(503).json({ ok: false, db: false, error: err.message });
  }
});

// -- Email-code admin login (index.html human UI only - contactcenter's
// server-side proxy keeps using x-api-key, untouched below). These two
// routes must stay public, same as /health, since there's no session yet
// at this point. ---
app.post('/admin/login/request-code', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });

    const allowedRaw = (await getSetting(pool, 'ADMIN_ALLOWED_EMAILS')) || '';
    const allowed = allowedRaw.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (!allowed.includes(email.toLowerCase())) {
      return res.status(403).json({ error: 'this email is not authorized for admin access' });
    }

    // Cooldown: don't let someone (or something automated) spam code
    // requests for the same email - one every 60 seconds is plenty for a
    // real user who mistyped or didn't receive the last one.
    const { rows: recentRows } = await pool.query(
      `SELECT created_at FROM login_codes WHERE email = $1 ORDER BY created_at DESC LIMIT 1`,
      [email.toLowerCase()]
    );
    if (recentRows.length && Date.now() - Number(recentRows[0].created_at) < 60 * 1000) {
      return res.status(429).json({ error: 'please wait a minute before requesting another code' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const now = Date.now();
    // A fresh request replaces any old pending code for this email, rather
    // than accumulating multiple valid codes at once.
    await pool.query('DELETE FROM login_codes WHERE email = $1', [email.toLowerCase()]);
    await pool.query(
      `INSERT INTO login_codes (id, email, code, expires_at, created_at, attempts) VALUES ($1, $2, $3, $4, $5, 0)`,
      [randomUUID(), email.toLowerCase(), code, now + 10 * 60 * 1000, now]
    );
    await sendLoginCode(pool, email, code);
    res.status(202).json({ status: 'code_sent' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/login/verify-code', async (req, res) => {
  try {
    const { email, code } = req.body;
    if (!email || !code) return res.status(400).json({ error: 'email and code required' });

    const { rows } = await pool.query(
      `SELECT * FROM login_codes WHERE email = $1 ORDER BY created_at DESC LIMIT 1`,
      [email.toLowerCase()]
    );
    const row = rows[0];
    if (!row) return res.status(401).json({ error: 'invalid code' });
    if (Date.now() > Number(row.expires_at)) {
      await pool.query('DELETE FROM login_codes WHERE email = $1', [email.toLowerCase()]);
      return res.status(401).json({ error: 'code expired, please request a new one' });
    }
    if (row.attempts >= 5) {
      await pool.query('DELETE FROM login_codes WHERE email = $1', [email.toLowerCase()]);
      return res.status(429).json({ error: 'too many incorrect attempts - please request a new code' });
    }
    if (code !== row.code) {
      await pool.query('UPDATE login_codes SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      return res.status(401).json({ error: 'invalid code' });
    }

    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    await pool.query(
      `INSERT INTO admin_sessions (token, email, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
      [token, email.toLowerCase(), now + 12 * 60 * 60 * 1000, now]
    );
    await pool.query('DELETE FROM login_codes WHERE email = $1', [email.toLowerCase()]);
    res.json({ token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Everything below requires the API key. This is the real security
// boundary now that this service is reachable via a public domain
// (assist.greychain.net) rather than just LAN-only.
//
// The active key comes from the database (settings.API_KEY, encrypted)
// once one has been set via the Rotate API Key action - until then, it
// falls back to ASSIST_API_KEY from .env, so nothing breaks on first
// deploy or on any existing integration (e.g. contactcenter's proxy)
// before a rotation ever happens.
async function getActiveApiKey() {
  const stored = await getSetting(pool, 'API_KEY');
  if (stored) {
    try {
      return decryptSecret(stored);
    } catch (err) {
      console.error('[assist] failed to decrypt stored API key, falling back to .env:', err.message);
    }
  }
  return API_KEY; // .env fallback
}

app.use(async (req, res, next) => {
  try {
    const activeKey = await getActiveApiKey();
    if (activeKey && req.headers['x-api-key'] === activeKey) return next();
  } catch (err) {
    console.error('[assist] API key check failed:', err.message);
  }

  const sessionToken = req.headers['x-session-token'];
  if (sessionToken) {
    try {
      const { rows } = await pool.query('SELECT * FROM admin_sessions WHERE token = $1', [sessionToken]);
      const row = rows[0];
      if (row && Date.now() <= Number(row.expires_at)) return next();
    } catch { /* falls through to 401 below */ }
  }
  return res.status(401).json({ error: 'unauthorized' });
});

// -- Recommend endpoint + feedback (Phase 2) --
app.use(require('./recommend')(pool));
app.use(require('./generate')({ pool, embedAndStore, assembleKnowledgeContent }));

// Best-effort embed + store. Never throws - if embeddings aren't
// configured yet (no API key/credit), the article/case is still saved
// without a vector, and just won't show up in retrieval until this is
// re-run later (see /kb/:id/reembed below for backfilling one at a time).
async function embedAndStore(table, id, text) {
  try {
    const vector = await embed(text, 'passage');
    const vectorLiteral = `[${vector.join(',')}]`;
    await pool.query(`UPDATE ${table} SET embedding = $1::vector WHERE id = $2`, [vectorLiteral, id]);
    return true;
  } catch (err) {
    console.error(`[assist] embedding failed for ${table}/${id}:`, err.message);
    return false;
  }
}

// ---- KB Articles ----

app.get('/kb', async (req, res) => {
  try {
    const { category, categoryId, status = 'published', search, sort = 'updated_desc' } = req.query;
    const conditions = ['a.status = $1'];
    const params = [status];
    if (categoryId) {
      // Selecting a parent category also shows articles filed under any of
      // its subcategories, not just ones tagged with the parent itself.
      params.push(categoryId);
      conditions.push(
        `(a.category_id = $${params.length} OR a.category_id IN (SELECT id FROM categories WHERE parent_id = $${params.length}))`
      );
    } else if (category) {
      // Legacy free-text filter, kept for articles that predate the
      // categories table and were never assigned a category_id.
      params.push(category);
      conditions.push(`a.category = $${params.length}`);
    }
    if (search) {
      // Combine exact substring matching (ILIKE) with trigram fuzzy
      // matching (% operator, pg_trgm) so typos/near-misses still surface -
      // e.g. searching "moniter" still finds "monitor". Same approach
      // already used in recommend.js's local KB pre-check.
      params.push(`%${search}%`, search);
      conditions.push(
        `(a.title ILIKE $${params.length - 1} OR a.body ILIKE $${params.length - 1} ` +
        `OR a.title % $${params.length} OR a.body % $${params.length})`
      );
    }
    const sortMap = {
      updated_desc: 'a.updated_at DESC',
      updated_asc: 'a.updated_at ASC',
      title_asc: 'a.title ASC',
      title_desc: 'a.title DESC',
      id_asc: 'a.id ASC',
    };
    const orderBy = sortMap[sort] || sortMap.updated_desc;
    const { rows } = await pool.query(
      `SELECT a.id, a.title, a.category, a.category_id, a.source, a.status, a.created_at, a.updated_at,
              (a.embedding IS NOT NULL) AS has_embedding,
              c.name AS category_name, p.name AS parent_category_name
       FROM kb_articles a
       LEFT JOIN categories c ON a.category_id = c.id
       LEFT JOIN categories p ON c.parent_id = p.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${orderBy}`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Distinct categories currently in use, for populating the filter dropdown -
// avoids the frontend hardcoding a category list that drifts from reality.
// (Legacy free-text categories - kept for backward compatibility. New
// articles should use the hierarchical /categories endpoints below.)
app.get('/kb/categories', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT category FROM kb_articles WHERE status = 'published' AND category IS NOT NULL ORDER BY category`
    );
    res.json(rows.map((r) => r.category));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Categories (hierarchical - parent/child) ----

app.get('/categories', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, parent_id FROM categories ORDER BY parent_id NULLS FIRST, name`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/categories', async (req, res) => {
  try {
    const { name, parentId } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
    if (parentId) {
      const { rows: parentRows } = await pool.query('SELECT id FROM categories WHERE id = $1', [parentId]);
      if (!parentRows.length) return res.status(400).json({ error: 'parent category not found' });
    }
    const { rows } = await pool.query(
      `INSERT INTO categories (name, parent_id) VALUES ($1, $2) RETURNING *`,
      [name.trim(), parentId || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'a category with this name already exists at this level' });
    res.status(500).json({ error: err.message });
  }
});

app.delete('/categories/:id', async (req, res) => {
  try {
    const { rows: childRows } = await pool.query('SELECT id FROM categories WHERE parent_id = $1', [req.params.id]);
    if (childRows.length) return res.status(409).json({ error: 'delete or reassign its subcategories first' });

    const { rows: articleRows } = await pool.query('SELECT id FROM kb_articles WHERE category_id = $1 LIMIT 1', [req.params.id]);
    if (articleRows.length) return res.status(409).json({ error: 'articles are still using this category - reassign them first' });

    const { rows } = await pool.query('DELETE FROM categories WHERE id = $1 RETURNING id', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Knowledge base settings and counts for the contact center's Knowledge base page.
// fallbackSave: what happens to general-knowledge answers (see recommend.js fallbackSaveMode).
app.get('/kb/settings', async (req, res) => {
  try {
    const stored = await getSetting(pool, 'AI_FALLBACK_SAVE');
    const fallbackSave = ['publish', 'review', 'off'].includes(stored) ? stored
      : ((process.env.ASSIST_FALLBACK_SAVE || 'publish').toLowerCase() === 'review' ? 'review' : 'publish');
    const { rows: [counts] } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE status = 'archived')::int AS archived,
              COUNT(*) FILTER (WHERE status = 'published' AND embedding IS NULL)::int AS not_indexed,
              (SELECT COUNT(*)::int FROM agent_knowledge_submissions WHERE status = 'pending') AS pending
         FROM kb_articles`);
    res.json({ fallbackSave, ...counts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/kb/settings', async (req, res) => {
  try {
    const { fallbackSave } = req.body || {};
    if (!['publish', 'review', 'off'].includes(fallbackSave)) return res.status(400).json({ error: 'fallbackSave must be publish, review or off' });
    await setSetting(pool, 'AI_FALLBACK_SAVE', fallbackSave);
    res.json({ fallbackSave });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rename a category or move it under another parent (one level of nesting, like POST)
app.put('/categories/:id', async (req, res) => {
  try {
    const { name, parentId } = req.body || {};
    if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'name is required' });
    if (parentId === req.params.id) return res.status(400).json({ error: 'a category cannot be its own parent' });
    const { rows } = await pool.query(
      `UPDATE categories SET name = COALESCE($1, name), parent_id = CASE WHEN $3 THEN $2 ELSE parent_id END
        WHERE id = $4 RETURNING *`,
      [name !== undefined ? String(name).trim() : null, parentId || null, parentId !== undefined, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    await pool.query('UPDATE kb_articles SET category = $1 WHERE category_id = $2', [rows[0].name, rows[0].id]);
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'a category with this name already exists at this level' });
    res.status(500).json({ error: err.message });
  }
});

app.get('/kb/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM kb_articles WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/kb', async (req, res) => {
  try {
    const { title, body, category, categoryId, source = 'official', status = 'published', submittedByUserId } = req.body;
    if (!title || !body) return res.status(400).json({ error: 'title and body are required' });

    // Mirror the resolved category name into the legacy text column so
    // anything still reading `category` directly (old rows, old code
    // paths) keeps working during the transition to category_id.
    let resolvedCategoryText = category || null;
    if (categoryId) {
      const { rows: catRows } = await pool.query('SELECT name FROM categories WHERE id = $1', [categoryId]);
      if (!catRows.length) return res.status(400).json({ error: 'category not found' });
      resolvedCategoryText = catRows[0].name;
    }

    const id = randomUUID();
    const { rows } = await pool.query(
      `INSERT INTO kb_articles (id, title, body, category, category_id, source, status, submitted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, title, body, resolvedCategoryText, categoryId || null, source, status, submittedByUserId || null]
    );
    const embedded = await embedAndStore('kb_articles', id, `${title}\n\n${body}`);
    res.status(201).json({ ...rows[0], embedded });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/kb/:id', async (req, res) => {
  try {
    const { title, body, category, categoryId, status, reviewedByUserId } = req.body;

    let resolvedCategoryText = category || null;
    if (categoryId) {
      const { rows: catRows } = await pool.query('SELECT name FROM categories WHERE id = $1', [categoryId]);
      if (!catRows.length) return res.status(400).json({ error: 'category not found' });
      resolvedCategoryText = catRows[0].name;
    }

    const { rows } = await pool.query(
      `UPDATE kb_articles SET
        title = COALESCE($1, title),
        body = COALESCE($2, body),
        category = COALESCE($3, category),
        category_id = COALESCE($4, category_id),
        status = COALESCE($5, status),
        reviewed_by_user_id = COALESCE($6, reviewed_by_user_id),
        updated_at = now()
       WHERE id = $7 RETURNING *`,
      [title || null, body || null, resolvedCategoryText, categoryId || null, status || null, reviewedByUserId || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    // Only re-embed if the actual text content changed - a status-only or
    // category-only edit doesn't need a new vector.
    let embedded = null;
    if (title || body) {
      embedded = await embedAndStore('kb_articles', req.params.id, `${rows[0].title}\n\n${rows[0].body}`);
    }
    res.json({ ...rows[0], ...(embedded !== null ? { embedded } : {}) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/kb/:id', async (req, res) => {
  try {
    // Archive, don't hard-delete - keeps history/audit trail intact, matches
    // the design doc's approach for superseded articles.
    const { rows } = await pool.query(
      `UPDATE kb_articles SET status = 'archived', updated_at = now() WHERE id = $1 RETURNING id`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json({ archived: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Embeds every article and case that has no vector yet (or all of them with ?all=1, e.g. after
// switching embedding model). Also runs by itself shortly after startup, so articles saved while
// embeddings were unavailable heal on the next restart.
async function backfillEmbeddings({ all = false } = {}) {
  const done = { kb_articles: 0, resolved_cases: 0, failed: 0 };
  const sets = [
    ['kb_articles', `SELECT id, title || E'\n\n' || body AS text FROM kb_articles WHERE status <> 'archived'`],
    ['resolved_cases', `SELECT id, concat_ws(E'\n', problem_summary, symptoms, diagnosis, actions_taken, resolution) AS text FROM resolved_cases`],
  ];
  for (const [table, sql] of sets) {
    const { rows } = await pool.query(all ? sql : `${sql} ${table === 'kb_articles' ? 'AND' : 'WHERE'} embedding IS NULL`);
    for (const r of rows) {
      if (await embedAndStore(table, r.id, r.text)) done[table] += 1; else done.failed += 1;
    }
  }
  return done;
}

app.post('/kb/reembed-all', async (req, res) => {
  try {
    res.json(await backfillEmbeddings({ all: req.query.all === '1' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manually re-run embedding for one article - useful for backfilling
// articles that were created before embeddings were configured.
app.post('/kb/:id/reembed', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT title, body FROM kb_articles WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    const embedded = await embedAndStore('kb_articles', req.params.id, `${rows[0].title}\n\n${rows[0].body}`);
    res.json({ embedded });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Agent Knowledge Submissions ----

// Assembles structured Title/Symptoms/Steps fields into the same
// Title: / Symptoms: / Steps to resolve: template parseArticleBody
// (in recommend.js) already expects - so anything submitted through the
// structured form promotes cleanly with no guesswork on the read side.
function assembleKnowledgeContent({ title, symptoms, steps }) {
  const stepsBlock = (steps || [])
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s, i) => `${i + 1}. ${s}`)
    .join('\n');
  return `Title: ${title.trim()}\n\nSymptoms: ${symptoms.trim()}\n\nSteps to resolve: ${stepsBlock}`;
}

app.post('/knowledge', async (req, res) => {
  try {
    const { title, symptoms, steps, category, categoryId, submittedByUserId, submittedByName, submittedByPhone, ticketId } = req.body;
    if (!title || !symptoms || !Array.isArray(steps) || steps.filter((s) => s.trim()).length === 0 || !submittedByUserId) {
      return res.status(400).json({
        error: 'title, symptoms, at least one non-empty step, and submittedByUserId are required',
      });
    }

    // Mirror the resolved category name into the legacy text column, same
    // pattern used for kb_articles - keeps anything still reading the free
    // text `category` field correct during the transition to category_id.
    let resolvedCategoryText = category || null;
    if (categoryId) {
      const { rows: catRows } = await pool.query('SELECT name FROM categories WHERE id = $1', [categoryId]);
      if (!catRows.length) return res.status(400).json({ error: 'category not found' });
      resolvedCategoryText = catRows[0].name;
    }

    const content = assembleKnowledgeContent({ title, symptoms, steps });
    const id = randomUUID();
    const { rows } = await pool.query(
      `INSERT INTO agent_knowledge_submissions
        (id, submitted_by_user_id, submitted_by_name, submitted_by_phone, ticket_id, content, category, category_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, submittedByUserId, submittedByName || null, submittedByPhone || null, ticketId || null, content, resolvedCategoryText, categoryId || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Edit a pending submission's content before it's promoted/rejected. Reuses
// the same title/symptoms/steps shape as the initial submission so the
// admin UI's edit form and new-submission form can share a layout. Only
// allowed while still pending - once promoted, edit the resulting kb_article
// via PUT /kb/:id instead.
app.put('/knowledge/:id', async (req, res) => {
  try {
    const { title, symptoms, steps, category } = req.body;
    if (!title || !symptoms || !Array.isArray(steps) || steps.filter((s) => s.trim()).length === 0) {
      return res.status(400).json({ error: 'title, symptoms, and at least one non-empty step are required' });
    }
    const content = assembleKnowledgeContent({ title, symptoms, steps });
    const { rows } = await pool.query(
      `UPDATE agent_knowledge_submissions
       SET content = $1, category = COALESCE($2, category)
       WHERE id = $3 AND status = 'pending'
       RETURNING *`,
      [content, category || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found or already reviewed' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/knowledge/pending', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM agent_knowledge_submissions WHERE status = 'pending' ORDER BY created_at ASC`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/knowledge/:id/promote', async (req, res) => {
  const client = await pool.connect();
  try {
    const { reviewedByUserId, category } = req.body;
    if (!reviewedByUserId) return res.status(400).json({ error: 'reviewedByUserId is required' });

    await client.query('BEGIN');
    const { rows: subRows } = await client.query(
      `SELECT * FROM agent_knowledge_submissions WHERE id = $1 AND status = 'pending'`,
      [req.params.id]
    );
    if (!subRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'not found or already reviewed' });
    }
    const submission = subRows[0];

    // Structured submissions carry a real "Title: ..." line - use it
    // verbatim instead of truncating the whole content blob, which used
    // to produce titles like "Promoted: Title: Can't login Symptoms: ...".
    const titleMatch = submission.content.match(/^title:\s*(.+?)\s*(?:\n|$)/i);
    const articleTitle = titleMatch ? titleMatch[1] : `Promoted: ${submission.content.slice(0, 60)}`;

    const kbId = randomUUID();
    const { rows: kbRows } = await client.query(
      `INSERT INTO kb_articles (id, title, body, category, category_id, source, status, submitted_by_user_id, reviewed_by_user_id)
       VALUES ($1, $2, $3, $4, $5, 'promoted', 'published', $6, $7) RETURNING *`,
      [kbId, articleTitle, submission.content, category || submission.category || null, submission.category_id || null,
        submission.submitted_by_user_id, reviewedByUserId]
    );

    await client.query(
      `UPDATE agent_knowledge_submissions SET status = 'promoted', reviewed_by_user_id = $1, reviewed_at = now() WHERE id = $2`,
      [reviewedByUserId, req.params.id]
    );

    await client.query('COMMIT');

    // Embed after commit, outside the transaction - a slow/failed
    // embedding call shouldn't hold the promote transaction open.
    const embedded = await embedAndStore('kb_articles', kbId, `${kbRows[0].title}\n\n${kbRows[0].body}`);
    res.json({ promoted: true, kbArticle: { ...kbRows[0], embedded } });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post('/knowledge/:id/reject', async (req, res) => {
  try {
    const { reviewedByUserId } = req.body;
    if (!reviewedByUserId) return res.status(400).json({ error: 'reviewedByUserId is required' });
    const { rows } = await pool.query(
      `UPDATE agent_knowledge_submissions SET status = 'rejected', reviewed_by_user_id = $1, reviewed_at = now()
       WHERE id = $2 AND status = 'pending' RETURNING id`,
      [reviewedByUserId, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found or already reviewed' });
    res.json({ rejected: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Admin Settings (SMTP + who's allowed to log in via email code) ----

app.get('/admin/settings', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM settings WHERE key = ANY($1)`,
      [['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_FROM', 'ADMIN_ALLOWED_EMAILS', 'IP_ALLOWLIST']]
    );
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    res.json({
      smtpHost: map.SMTP_HOST || '',
      smtpPort: map.SMTP_PORT || '587',
      smtpSecure: map.SMTP_SECURE === 'true',
      smtpUser: map.SMTP_USER || '',
      smtpFrom: map.SMTP_FROM || '',
      hasPassword: !!(await getSetting(pool, 'SMTP_PASS')), // never return the actual password
      allowedEmails: map.ADMIN_ALLOWED_EMAILS || '',
      ipAllowlist: map.IP_ALLOWLIST || '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/settings', async (req, res) => {
  try {
    const { smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFrom, allowedEmails, ipAllowlist } = req.body;
    const updates = [
      ['SMTP_HOST', smtpHost], ['SMTP_PORT', String(smtpPort || '587')],
      ['SMTP_SECURE', smtpSecure ? 'true' : 'false'], ['SMTP_USER', smtpUser],
      ['SMTP_FROM', smtpFrom], ['ADMIN_ALLOWED_EMAILS', allowedEmails],
      ['IP_ALLOWLIST', ipAllowlist],
    ];
    for (const [key, value] of updates) {
      if (value !== undefined) await setSetting(pool, key, value);
    }
    // SMTP_PASS goes through the encrypted path, separately from the loop
    // above, and only if a new one was actually typed (blank = keep current).
    if (smtpPass) await setEncryptedSetting(pool, 'SMTP_PASS', smtpPass);
    res.json({ saved: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/settings/test-email', async (req, res) => {
  try {
    const { to } = req.body;
    if (!to) return res.status(400).json({ error: 'to address required' });
    await sendTestEmail(pool, to);
    res.json({ sent: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Generates a brand-new API key, stores it (encrypted) as the active one,
// and returns it exactly once - it can never be retrieved again after this
// response, same as most providers' key-rotation UX. Requires the caller
// to already be authenticated (via the current key or a valid session),
// same as every other /admin/settings route.
//
// IMPORTANT: this immediately invalidates the OLD key. Anything still
// configured with the old value (e.g. contactcenter's assist-proxy.js)
// will get 401s until it's updated to the new one.
app.post('/admin/settings/rotate-api-key', async (req, res) => {
  try {
    const newKey = randomBytes(32).toString('hex');
    await setEncryptedSetting(pool, 'API_KEY', newKey);
    res.json({ apiKey: newKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Returns the logged-in identity for the current request, so the admin UI
// can auto-fill "reviewed by" on promote/reject instead of prompting every
// time. Only resolvable for email-code sessions (the token maps to a real
// email); api-key auth is a shared secret with no per-user identity, so
// this returns null and the frontend falls back to a locally-remembered name.
app.get('/admin/me', async (req, res) => {
  const clientIp = (req.ip || '').replace('::ffff:', '');
  const sessionToken = req.headers['x-session-token'];
  if (sessionToken) {
    try {
      const { rows } = await pool.query('SELECT email FROM admin_sessions WHERE token = $1', [sessionToken]);
      if (rows[0]) return res.json({ email: rows[0].email, ip: clientIp });
    } catch { /* fall through to null below */ }
  }
  res.json({ email: null, ip: clientIp });
});

app.listen(PORT, () => {
  console.log(`agent-assist service listening on :${PORT}`);
});

// Fill in any missing vectors once the service is up (see backfillEmbeddings above).
setTimeout(() => {
  backfillEmbeddings()
    .then((d) => { if (d.kb_articles || d.resolved_cases || d.failed) console.log(`[assist] embeddings backfill (${embeddingsProvider}, ${embeddingDims} dims):`, JSON.stringify(d)); })
    .catch((err) => console.error('[assist] embeddings backfill failed:', err.message));
}, 5000);

