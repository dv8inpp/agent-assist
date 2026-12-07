// AI KB generator - asks the configured LLM (llm/ abstraction) to draft
// troubleshooting articles for a topic, then either queues them in
// Pending Submissions for review (default) or publishes straight to the KB.
//
// Runs as a background job (POST starts it, GET polls progress) because a
// multi-batch generation easily outlasts reverse-proxy timeouts.
const { randomUUID } = require('crypto');
const llm = require('./llm');

// Fixed identity for AI-generated submissions (submitted_by_user_id is NOT NULL).
const AI_GENERATOR_USER_ID = '00000000-0000-4000-8000-0000000000a1';
const AI_GENERATOR_NAME = 'AI Generator';
const BATCH_SIZE = 5;
const BATCH_TIMEOUT_MS = 180000;
const MAX_COUNT = 60;
const JOB_TTL_MS = 60 * 60 * 1000;

const jobs = new Map();

function pruneJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
}

const SYSTEM_PROMPT = `You write knowledge-base articles for first-line (L1) contact-center support agents who help customers over phone and chat.
Return ONLY a JSON array, no prose, no markdown fences. Each element:
{"title": string, "symptoms": string, "steps": [string, ...], "escalate": [string, ...], "category": string}

Rules:
- title: short, phrased as the customer's problem (e.g. "Printer not printing").
- symptoms: 1-2 sentences describing what the customer sees or reports.
- steps: 4-8 concrete, safe actions an L1 agent can talk a non-technical customer through remotely, in order, simplest first. Include exact menu paths where relevant.
- escalate: 1-3 conditions under which the agent should escalate to L2 instead of continuing.
- Steps must never contain a number followed by a period and a space (write "step two", not "2. "), and must not start with a number.
- No step may end with a sentence beginning "Do not" - rephrase as "Avoid ..." instead.
- Never invent product-specific procedures you are not sure of; keep advice generic and widely applicable.
- Each article must cover a distinct problem; do not duplicate any title listed as existing.
- category: only when the user message asks for it, as "Parent > Subcategory" (or just "Parent"). Rules for it are given in the user message; otherwise use "".`;

const norm = (s) => (s || '').trim().toLowerCase();

const RECAT_BATCH = 25;
const RECAT_PROMPT = `You assign knowledge-base articles for a support contact center to categories.
Return ONLY a JSON array, no prose, no markdown fences: [{"i": number, "category": "Parent > Subcategory"}, ...] with one entry per article given, using the article's "i".
Use "Parent > Subcategory" or just "Parent". Rules about which categories may be used are in the user message.`;

function parseArticles(text) {
  const cleaned = text.replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1) throw new Error('LLM response contained no JSON array');
  const arr = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error('LLM response was not an array');
  return arr.filter((a) => a && typeof a.title === 'string' && typeof a.symptoms === 'string'
    && Array.isArray(a.steps) && a.steps.some((s) => typeof s === 'string' && s.trim()));
}

function parseAnswerArray(text) {
  const cleaned = text.replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1) throw new Error('LLM response contained no JSON array');
  const arr = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error('LLM response was not an array');
  return arr.filter((a) => a && Number.isInteger(a.i));
}

function toSteps(a) {
  const steps = a.steps.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
  const esc = (Array.isArray(a.escalate) ? a.escalate : []).filter((s) => typeof s === 'string' && s.trim());
  if (esc.length) steps.push(`Escalate to L2 if: ${esc.map((s) => s.trim().replace(/\.$/, '')).join('; ')}.`);
  return steps;
}

module.exports = function ({ pool, embedAndStore, assembleKnowledgeContent }) {
  const express = require('express');
  const router = express.Router();

  async function existingTitles() {
    const { rows } = await pool.query(
      `SELECT title FROM kb_articles WHERE status <> 'archived'
       UNION ALL
       SELECT substring(content from '^Title:\\s*([^\\n]+)') FROM agent_knowledge_submissions WHERE status = 'pending'`
    );
    return rows.map((r) => (r.title || '').trim()).filter(Boolean);
  }

  async function loadCategories() {
    const { rows } = await pool.query('SELECT id, name, parent_id FROM categories');
    return rows;
  }

  function categoryPaths(cats) {
    const byId = new Map(cats.map((c) => [String(c.id), c]));
    return cats.map((c) => {
      const parent = c.parent_id ? byId.get(String(c.parent_id)) : null;
      return parent ? `${parent.name} > ${c.name}` : c.name;
    }).sort();
  }

  async function findOrCreateCategory(name, parentId, allowNew, job) {
    const sel = parentId
      ? await pool.query('SELECT id, name FROM categories WHERE lower(name) = lower($1) AND parent_id = $2', [name, parentId])
      : await pool.query('SELECT id, name FROM categories WHERE lower(name) = lower($1) AND parent_id IS NULL', [name]);
    if (sel.rows.length) return sel.rows[0];
    if (!allowNew) return null;
    try {
      const ins = await pool.query('INSERT INTO categories (name, parent_id) VALUES ($1, $2) RETURNING id, name', [name, parentId || null]);
      job.categoriesCreated.push(name);
      return ins.rows[0];
    } catch (err) {
      if (err.code !== '23505') throw err; // created concurrently - re-read
      const again = parentId
        ? await pool.query('SELECT id, name FROM categories WHERE lower(name) = lower($1) AND parent_id = $2', [name, parentId])
        : await pool.query('SELECT id, name FROM categories WHERE lower(name) = lower($1) AND parent_id IS NULL', [name]);
      return again.rows[0] || null;
    }
  }

  // Resolves an AI-supplied "Parent > Child" path to a category row,
  // creating missing levels when allowed. Falls back to the deepest level
  // that exists (or null) when creation is off.
  async function resolveCategoryPath(path, allowNew, job) {
    const parts = (path || '').split('>').map((p) => p.trim().slice(0, 60)).filter(Boolean).slice(0, 2);
    if (!parts.length) return null;
    const parent = await findOrCreateCategory(parts[0], null, allowNew, job);
    if (!parent) return null;
    if (parts.length === 1) return parent;
    const child = await findOrCreateCategory(parts[1], parent.id, allowNew, job);
    return child || parent;
  }

  async function runJob(job, { topic, count, categoryId, categoryName, mode, guidance, autoCategory, allowNewCategories }) {
    try {
      const known = await existingTitles();
      const seen = new Set(known.map((t) => t.toLowerCase()));

      while (job.created < count && job.batches < Math.ceil(count / BATCH_SIZE) + 2) {
        if (job.cancelled) break;
        job.batches++;
        const want = Math.min(BATCH_SIZE, count - job.created);
        const avoid = [...seen].slice(-300);
        let categoryRules = '';
        if (autoCategory) {
          const paths = categoryPaths(await loadCategories());
          categoryRules = [
            'Set "category" for every article.',
            paths.length ? `Existing categories (strongly prefer these, spelled exactly):\n- ${paths.join('\n- ')}` : 'There are no categories yet.',
            allowNewCategories
              ? 'If none fits, invent a concise one (max 2 levels, "Parent > Subcategory", title case, 1-3 words per level) and reuse the same name for related articles.'
              : 'Only use categories from the existing list; use "" if none fits.',
          ].join('\n');
        }
        const userMsg = [
          `Topic: ${topic}`,
          guidance ? `Additional guidance: ${guidance}` : '',
          `Write ${want} new articles.`,
          categoryRules,
          avoid.length ? `Existing titles (do not repeat or closely duplicate):\n- ${avoid.join('\n- ')}` : '',
        ].filter(Boolean).join('\n\n');

        job.message = `Generating batch ${job.batches} (${want} articles)...`;
        job.batchStartedAt = Date.now();
        let articles;
        try {
          articles = parseArticles(await llm.complete(SYSTEM_PROMPT, userMsg, { maxTokens: 6000, timeoutMs: BATCH_TIMEOUT_MS }));
        } catch (err) {
          job.errors.push(`Batch ${job.batches}: ${err.message}`);
          if (/not configured|unreachable|\(40[0134]\)/.test(err.message)) throw err; // no point retrying
          continue;
        }

        job.batchStartedAt = null;
        for (const a of articles) {
          if (job.created >= count || job.cancelled) break;
          const title = a.title.trim();
          if (seen.has(title.toLowerCase())) { job.skipped++; continue; }
          seen.add(title.toLowerCase());

          const content = assembleKnowledgeContent({ title, symptoms: a.symptoms, steps: toSteps(a) });
          const id = randomUUID();
          try {
            let catId = categoryId;
            let catName = categoryName;
            if (autoCategory) {
              const cat = await resolveCategoryPath(typeof a.category === 'string' ? a.category : '', allowNewCategories, job);
              catId = cat ? cat.id : null;
              catName = cat ? cat.name : null;
            }
            if (mode === 'publish') {
              await pool.query(
                `INSERT INTO kb_articles (id, title, body, category, category_id, source, status)
                 VALUES ($1, $2, $3, $4, $5, 'ai_generated', 'published')`,
                [id, title, content, catName, catId]
              );
              if (await embedAndStore('kb_articles', id, `${title}\n\n${content}`)) job.embedded++;
            } else {
              await pool.query(
                `INSERT INTO agent_knowledge_submissions
                  (id, submitted_by_user_id, submitted_by_name, content, category, category_id)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [id, AI_GENERATOR_USER_ID, AI_GENERATOR_NAME, content, catName, catId]
              );
            }
            job.created++;
            job.titles.push(autoCategory ? `${title} — ${catName || 'uncategorized'}` : title);
          } catch (err) {
            job.errors.push(`"${title}": ${err.message}`);
          }
        }
      }
      job.status = job.cancelled ? 'cancelled' : 'done';
      job.message = `${job.cancelled ? 'Cancelled - c' : 'C'}reated ${job.created} of ${count}`;
    } catch (err) {
      job.status = 'failed';
      job.message = err.message;
    } finally {
      job.batchStartedAt = null;
      job.finishedAt = Date.now();
    }
  }

  // ---- Re-categorize existing articles ----
  async function loadRecatItems(target, scope) {
    const items = [];
    const onlyUncat = scope !== 'all';
    if (target === 'kb' || target === 'both') {
      const { rows } = await pool.query(
        `SELECT a.id, a.title, a.body, a.category_id, c.name AS cat_name
         FROM kb_articles a LEFT JOIN categories c ON c.id = a.category_id
         WHERE a.status = 'published' ${onlyUncat ? 'AND a.category_id IS NULL' : ''}
         ORDER BY a.created_at`
      );
      rows.forEach((r) => items.push({ table: 'kb_articles', id: r.id, title: r.title, text: r.body, oldCategoryId: r.category_id, oldName: r.cat_name }));
    }
    if (target === 'pending' || target === 'both') {
      const { rows } = await pool.query(
        `SELECT s.id, s.content, s.category_id, c.name AS cat_name
         FROM agent_knowledge_submissions s LEFT JOIN categories c ON c.id = s.category_id
         WHERE s.status = 'pending' ${onlyUncat ? 'AND s.category_id IS NULL' : ''}
         ORDER BY s.created_at`
      );
      rows.forEach((r) => {
        const m = r.content.match(/^title:\s*(.+?)\s*(?:\n|$)/i);
        items.push({ table: 'agent_knowledge_submissions', id: r.id, title: m ? m[1] : r.content.slice(0, 80), text: r.content, oldCategoryId: r.category_id, oldName: r.cat_name });
      });
    }
    return items;
  }

  async function runRecategorize(job, { target, scope, allowNewCategories }) {
    try {
      const items = await loadRecatItems(target, scope);
      job.count = items.length;
      if (!items.length) { job.status = 'done'; job.message = 'Nothing to re-categorize'; return; }

      for (let start = 0; start < items.length; start += RECAT_BATCH) {
        if (job.cancelled) break;
        job.batches++;
        const batch = items.slice(start, start + RECAT_BATCH);
        const paths = categoryPaths(await loadCategories());
        const userMsg = [
          paths.length ? `Existing categories (strongly prefer these, spelled exactly):\n- ${paths.join('\n- ')}` : 'There are no categories yet.',
          allowNewCategories
            ? 'If none fits, invent a concise one (max 2 levels, title case, 1-3 words per level) and reuse it for related articles.'
            : 'Only use categories from the existing list; use "" if none fits.',
          'Articles:',
          JSON.stringify(batch.map((it, i) => ({ i, title: it.title, summary: it.text.replace(/\s+/g, ' ').slice(0, 300) }))),
        ].join('\n\n');

        job.message = `Categorizing ${start + 1}-${start + batch.length} of ${items.length}...`;
        job.batchStartedAt = Date.now();
        let answers;
        try {
          answers = parseAnswerArray(await llm.complete(RECAT_PROMPT, userMsg, { maxTokens: 4000, timeoutMs: BATCH_TIMEOUT_MS }));
        } catch (err) {
          job.errors.push(`Batch ${job.batches}: ${err.message}`);
          if (/not configured|unreachable|\(40[0134]\)/.test(err.message)) throw err;
          continue;
        } finally {
          job.batchStartedAt = null;
        }

        for (const ans of answers) {
          const it = batch[ans.i];
          if (!it || typeof ans.category !== 'string') continue;
          try {
            const cat = await resolveCategoryPath(ans.category, allowNewCategories, job);
            if (!cat || String(cat.id) === String(it.oldCategoryId)) { job.skipped++; continue; }
            if (it.table === 'kb_articles') {
              await pool.query('UPDATE kb_articles SET category = $1, category_id = $2, updated_at = now() WHERE id = $3', [cat.name, cat.id, it.id]);
            } else {
              await pool.query(`UPDATE agent_knowledge_submissions SET category = $1, category_id = $2 WHERE id = $3 AND status = 'pending'`, [cat.name, cat.id, it.id]);
            }
            job.created++;
            job.titles.push(`${it.title}: ${it.oldName || 'uncategorized'} → ${cat.name}`);
          } catch (err) {
            job.errors.push(`"${it.title}": ${err.message}`);
          }
        }
      }
      job.status = job.cancelled ? 'cancelled' : 'done';
      job.message = `${job.cancelled ? 'Cancelled - u' : 'U'}pdated ${job.created} of ${job.count}`;
    } catch (err) {
      job.status = 'failed';
      job.message = err.message;
    } finally {
      job.batchStartedAt = null;
      job.finishedAt = Date.now();
    }
  }

  router.post('/generate/recategorize', async (req, res) => {
    try {
      pruneJobs();
      const { target = 'both', scope = 'uncategorized' } = req.body;
      if (!['kb', 'pending', 'both'].includes(target)) return res.status(400).json({ error: 'target must be kb, pending or both' });
      if (!['uncategorized', 'all'].includes(scope)) return res.status(400).json({ error: 'scope must be uncategorized or all' });
      if ([...jobs.values()].some((j) => j.status === 'running')) {
        return res.status(409).json({ error: 'a generation job is already running' });
      }
      const job = {
        id: randomUUID(), kind: 'recategorize', status: 'running', mode: target === 'pending' ? 'review' : 'publish',
        topic: `Re-categorize ${scope === 'all' ? 'all' : 'uncategorized'} ${target === 'both' ? 'KB + pending' : target === 'kb' ? 'KB' : 'pending'} articles`,
        count: 0, created: 0, skipped: 0, embedded: 0, batches: 0, cancelled: false, batchStartedAt: null, categoriesCreated: [],
        titles: [], errors: [], message: 'Starting...', startedAt: Date.now(), finishedAt: null,
      };
      jobs.set(job.id, job);
      runRecategorize(job, { target, scope, allowNewCategories: req.body.allowNewCategories !== false });
      res.status(202).json({ jobId: job.id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/generate/kb', async (req, res) => {
    try {
      pruneJobs();
      const { topic, mode = 'review', guidance } = req.body;
      const autoCategory = req.body.categoryId === 'auto';
      const categoryId = autoCategory ? null : req.body.categoryId;
      const allowNewCategories = req.body.allowNewCategories !== false;
      const count = Math.max(1, Math.min(MAX_COUNT, parseInt(req.body.count, 10) || 10));
      if (!topic || !topic.trim()) return res.status(400).json({ error: 'topic is required' });
      if (!['review', 'publish'].includes(mode)) return res.status(400).json({ error: 'mode must be review or publish' });
      if ([...jobs.values()].some((j) => j.status === 'running')) {
        return res.status(409).json({ error: 'a generation job is already running' });
      }

      let categoryName = null;
      if (categoryId) {
        const { rows } = await pool.query('SELECT name FROM categories WHERE id = $1', [categoryId]);
        if (!rows.length) return res.status(400).json({ error: 'category not found' });
        categoryName = rows[0].name;
      }

      const job = {
        id: randomUUID(), status: 'running', topic: topic.trim(), mode, count,
        created: 0, skipped: 0, embedded: 0, batches: 0, cancelled: false, batchStartedAt: null, categoriesCreated: [],
        titles: [], errors: [], message: 'Starting...', startedAt: Date.now(), finishedAt: null,
      };
      jobs.set(job.id, job);
      runJob(job, { topic: job.topic, count, categoryId: categoryId || null, categoryName, mode, guidance: (guidance || '').trim(), autoCategory, allowNewCategories });
      res.status(202).json({ jobId: job.id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Quick round-trip to the configured LLM so the admin can confirm the key,
  // network path and model work before starting a long generation.
  router.post('/generate/test', async (req, res) => {
    const started = Date.now();
    try {
      const reply = await llm.complete('Reply with exactly: OK', 'ping', { maxTokens: 10, timeoutMs: 30000 });
      res.json({ ok: true, provider: llm.currentProviderName(), reply: reply.trim().slice(0, 50), ms: Date.now() - started });
    } catch (err) {
      res.json({ ok: false, provider: llm.currentProviderName(), error: err.message, ms: Date.now() - started });
    }
  });

  // Latest job (running or most recent), so the UI can reattach after a reload.
  router.get('/generate/jobs/latest', (req, res) => {
    const all = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
    const job = all.find((j) => j.status === 'running') || all[0];
    res.json(job || null);
  });

  router.post('/generate/jobs/:id/cancel', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    if (job.status !== 'running') return res.status(409).json({ error: 'job is not running' });
    job.cancelled = true;
    job.message = 'Cancelling after the current batch...';
    res.json({ cancelling: true });
  });

  router.get('/generate/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'job not found' });
    res.json(job);
  });

  return router;
};
