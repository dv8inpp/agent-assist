require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ASSIST_API_KEY;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const app = express();
app.use(express.json({ limit: '1mb' }));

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

// Everything below requires the API key. This is the real security
// boundary now that this service is reachable via a public domain
// (assist.greychain.net) rather than just LAN-only.
app.use((req, res, next) => {
  if (!API_KEY || req.headers['x-api-key'] !== API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

// ---- KB Articles ----

app.get('/kb', async (req, res) => {
  try {
    const { category, status = 'published' } = req.query;
    const conditions = ['status = $1'];
    const params = [status];
    if (category) {
      params.push(category);
      conditions.push(`category = $${params.length}`);
    }
    const { rows } = await pool.query(
      `SELECT id, title, category, source, status, created_at, updated_at
       FROM kb_articles WHERE ${conditions.join(' AND ')}
       ORDER BY updated_at DESC`,
      params
    );
    res.json(rows);
  } catch (err) {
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
    const { title, body, category, source = 'official', status = 'published', submittedByUserId } = req.body;
    if (!title || !body) return res.status(400).json({ error: 'title and body are required' });
    const id = randomUUID();
    const { rows } = await pool.query(
      `INSERT INTO kb_articles (id, title, body, category, source, status, submitted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [id, title, body, category || null, source, status, submittedByUserId || null]
    );
    // Embedding generation happens as a separate follow-up step (Phase 2) -
    // this endpoint just stores the article. A background job or a synchronous
    // call to the embeddings API can be wired in here once that's built.
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/kb/:id', async (req, res) => {
  try {
    const { title, body, category, status, reviewedByUserId } = req.body;
    const { rows } = await pool.query(
      `UPDATE kb_articles SET
        title = COALESCE($1, title),
        body = COALESCE($2, body),
        category = COALESCE($3, category),
        status = COALESCE($4, status),
        reviewed_by_user_id = COALESCE($5, reviewed_by_user_id),
        updated_at = now()
       WHERE id = $6 RETURNING *`,
      [title || null, body || null, category || null, status || null, reviewedByUserId || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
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

// ---- Agent Knowledge Submissions ----

app.post('/knowledge', async (req, res) => {
  try {
    const { content, submittedByUserId, ticketId } = req.body;
    if (!content || !submittedByUserId) {
      return res.status(400).json({ error: 'content and submittedByUserId are required' });
    }
    const id = randomUUID();
    const { rows } = await pool.query(
      `INSERT INTO agent_knowledge_submissions (id, submitted_by_user_id, ticket_id, content)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [id, submittedByUserId, ticketId || null, content]
    );
    res.status(201).json(rows[0]);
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

    const kbId = randomUUID();
    const { rows: kbRows } = await client.query(
      `INSERT INTO kb_articles (id, title, body, category, source, status, submitted_by_user_id, reviewed_by_user_id)
       VALUES ($1, $2, $3, $4, 'promoted', 'published', $5, $6) RETURNING *`,
      [kbId, `Promoted: ${submission.content.slice(0, 60)}`, submission.content, category || null,
        submission.submitted_by_user_id, reviewedByUserId]
    );

    await client.query(
      `UPDATE agent_knowledge_submissions SET status = 'promoted', reviewed_by_user_id = $1, reviewed_at = now() WHERE id = $2`,
      [reviewedByUserId, req.params.id]
    );

    await client.query('COMMIT');
    res.json({ promoted: true, kbArticle: kbRows[0] });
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

app.listen(PORT, () => {
  console.log(`agent-assist service listening on :${PORT}`);
});
