const express = require('express');
const { randomUUID } = require('crypto');
const router = express.Router();

const { embed, calibrate } = require('./embeddings');
const { getSetting } = require('./notify');
const llm = require('./llm');

const SYSTEM_PROMPT = `You are an assistant helping a customer support agent solve a technical
problem. You will be given: (1) a redacted problem description, (2)
official procedures, if any match, (3) summaries of similar resolved
historical cases.

Rules:
- Base your recommendation ONLY on the provided evidence. Never invent
  a procedure, case, or resolution not present in the evidence.
- If the evidence is weak or absent, say so explicitly: "No reliable
  solution found based on available evidence. Further investigation
  is required." Do not guess.
- Write for a support agent audience - be concise and procedural, not
  conversational.
- Never include or infer any customer-identifying information, even
  if it seems to leak through in the evidence provided.
- Also draft a short suggested customer-facing response based on the
  recommendation. The agent will review and edit this before sending -
  never phrase it as if an action has already been taken.

Output ONLY valid JSON, no other text, in this exact shape:
{
  "problem_identified": string,
  "suggested_resolution": string,
  "recommended_procedure": string[],
  "suggested_customer_response": string,
  "no_reliable_solution": boolean
}`;

const PROMPT_VERSION = 'v1';

// ---- General-knowledge fallback ----
// Used only when the local KB has nothing (no text hit, no evidence above
// threshold, or retrieval unavailable). Answers from the model's general
// knowledge, clearly labelled as NOT from the KB, low confidence. Each
// fallback answer is also queued in Pending Submissions so an admin can
// review it and grow the KB. Disable with ASSIST_GENERAL_FALLBACK=off.
// ASSIST_FALLBACK_SAVE: 'publish' (default) adds the answer straight to the
// KB as source 'ai_fallback'; 'review' queues it in Pending Submissions.
const GENERAL_FALLBACK_ENABLED = (process.env.ASSIST_GENERAL_FALLBACK || 'on').toLowerCase() !== 'off';
const GENERAL_PROMPT_VERSION = 'general-v1';
// What happens to a general-knowledge answer: 'publish' (straight into the KB), 'review' (an agent
// submission waiting for approval) or 'off' (not kept). Set from the contact center's Knowledge base
// page (settings.AI_FALLBACK_SAVE); ASSIST_FALLBACK_SAVE in .env is only the default before that.
const FALLBACK_SAVE_MODES = ['publish', 'review', 'off'];
async function fallbackSaveMode(pool) {
  const stored = await getSetting(pool, 'AI_FALLBACK_SAVE').catch(() => null);
  if (FALLBACK_SAVE_MODES.includes(stored)) return stored;
  return (process.env.ASSIST_FALLBACK_SAVE || 'publish').toLowerCase() === 'review' ? 'review' : 'publish';
}
const AI_SOURCES = ['ai_fallback', 'ai_generated'];
const AI_ARTICLE_NOTICE = 'From an unreviewed AI-generated KB article. Verify before using.';
const AI_FALLBACK_USER_ID = '00000000-0000-4000-8000-0000000000a2';
const AI_FALLBACK_NAME = 'AI Assist (fallback)';

const GENERAL_PROMPT = `You are an assistant helping a first-line customer support agent. The
company knowledge base had no answer for this problem, so you are giving
general troubleshooting guidance from widely known best practice.

Rules:
- Give safe, generic, widely applicable steps an agent can talk a
  non-technical customer through remotely, simplest first.
- Never invent company-specific policies, products, prices, account
  procedures or contact details. If the problem clearly needs company-
  specific information or account access, say so and recommend escalation.
- Include when to escalate as the final step.
- Steps must not contain a number followed by a period and a space.
- Never include or infer customer-identifying information.
- Draft a short suggested customer-facing response; never phrase it as if
  an action has already been taken.
- If you cannot give sensible general guidance, set no_reliable_solution true.

Output ONLY valid JSON, no other text, in this exact shape:
{
  "kb_title": string,
  "problem_identified": string,
  "suggested_resolution": string,
  "recommended_procedure": string[],
  "suggested_customer_response": string,
  "no_reliable_solution": boolean
}

kb_title: a short knowledge-base title naming the problem, 3-8 words,
e.g. "Screen showing wrong colors" - not a sentence about the customer.`;

function parseJsonObject(raw) {
  const cleaned = raw.replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  return JSON.parse(start !== -1 && end !== -1 ? cleaned.slice(start, end + 1) : cleaned);
}

async function queueFallbackForReview(pool, parsed) {
  const mode = await fallbackSaveMode(pool);
  if (mode === 'off') return null;
  const title = (parsed.kb_title || parsed.problem_identified || '').trim().slice(0, 120);
  const steps = (parsed.recommended_procedure || []).map((s) => String(s).trim()).filter(Boolean);
  if (!title || !steps.length) return null;
  const dupe = await pool.query(
    // Near-duplicate check: trigram similarity on titles, plus the original
    // agent query (which by definition already missed the text lookup).
    `SELECT 1 FROM kb_articles
     WHERE status <> 'archived' AND (lower(title) = lower($1) OR similarity(title, $1) >= 0.5)
     UNION ALL
     SELECT 1 FROM agent_knowledge_submissions
     WHERE status = 'pending'
       AND similarity(coalesce(substring(content from '^Title:\\s*([^\\n]+)'), ''), $1) >= 0.5
     LIMIT 1`,
    [title]
  );
  if (dupe.rows.length) return null;
  const content = `Title: ${title}\n\nSymptoms: ${(parsed.suggested_resolution || '').trim()}\n\nSteps to resolve: ${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
  const id = randomUUID();
  if (mode === 'review') {
    await pool.query(
      `INSERT INTO agent_knowledge_submissions (id, submitted_by_user_id, submitted_by_name, content)
       VALUES ($1, $2, $3, $4)`,
      [id, AI_FALLBACK_USER_ID, AI_FALLBACK_NAME, content]
    );
    return { id, mode: 'review' };
  }
  await pool.query(
    `INSERT INTO kb_articles (id, title, body, source, status, submitted_by_user_id)
     VALUES ($1, $2, $3, 'ai_fallback', 'published', $4)`,
    [id, title, content, AI_FALLBACK_USER_ID]
  );
  // Best-effort embedding, same as /kb - the article is saved either way.
  try {
    const vector = await embed(`${title}\n\n${content}`, 'passage');
    await pool.query('UPDATE kb_articles SET embedding = $1::vector WHERE id = $2', [`[${vector.join(',')}]`, id]);
  } catch (err) {
    console.error(`[assist] embedding failed for kb_articles/${id}:`, err.message);
  }
  return { id, mode: 'publish' };
}

async function generalFallback(pool, { ticketId, interactionId, problemStatement, agentUserId }, kbReason) {
  const noSolution = {
    no_reliable_solution: true,
    reason: kbReason,
    evidence: { kbArticles: [], cases: [] },
  };
  if (!GENERAL_FALLBACK_ENABLED) return noSolution;

  let parsed;
  try {
    const raw = await llm.complete(GENERAL_PROMPT, `Problem: ${problemStatement}`, { model: MODEL, maxTokens: 1024 });
    parsed = parseJsonObject(raw);
  } catch (err) {
    console.error('[assist] general fallback failed:', err.message);
    return { ...noSolution, reason: `${kbReason}; general AI fallback failed: ${err.message}` };
  }
  if (parsed.no_reliable_solution) return { ...noSolution, reason: `${kbReason}; AI had no general guidance` };

  const recommendationId = randomUUID();
  try {
    await pool.query(
      `INSERT INTO recommendations
        (id, ticket_id, interaction_id, agent_user_id, redacted_query, recommendation_text,
         confidence_level, confidence_score, evidence_kb_article_ids, evidence_case_ids,
         llm_model, llm_prompt_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [recommendationId, ticketId || null, interactionId || null, agentUserId, problemStatement,
        JSON.stringify(parsed), 'low', 0.2, [], [], MODEL, GENERAL_PROMPT_VERSION]
    );
  } catch (err) {
    console.error('[assist] failed to store fallback recommendation:', err.message);
  }

  let saved = null;
  try {
    saved = await queueFallbackForReview(pool, parsed);
  } catch (err) {
    console.error('[assist] failed to save fallback answer:', err.message);
  }

  return {
    recommendationId,
    ...parsed,
    no_reliable_solution: false,
    confidence: { level: 'low', score: 0.2 },
    evidence: { kbArticles: [], cases: [] },
    source: 'ai_general_knowledge',
    notice: 'Not from the knowledge base - general AI guidance. Verify before using.',
    kb_miss_reason: kbReason,
    savedToKb: saved ? saved.mode === 'publish' : false,
    queuedForReview: saved ? saved.mode === 'review' : false,
  };
}
const SIMILARITY_THRESHOLD = 0.65; // cosine similarity - below this, evidence is too weak to use
const MODEL = 'claude-sonnet-4-6';

// Plain-text pre-check threshold. ts_rank_cd is unbounded but in practice
// rarely exceeds ~1 for a good multi-term match against a short article -
// this is deliberately conservative so we only skip the AI call on a
// strong, unambiguous textual hit, not a marginal one.
const TEXT_MATCH_RANK_THRESHOLD = 0.1; // legacy, no longer used for the main match
const TEXT_MATCH_COVERAGE_SHORT = 0.6; // queries of up to 5 meaningful terms
const TEXT_MATCH_COVERAGE_LONG = 0.5;  // longer, more descriptive queries
// Stemmed filler words agents type around the actual problem ("customer
// says they are having..."), dropped so they don't dilute coverage.
const QUERY_NOISE_LEXEMES = ['custom', 'client', 'caller', 'user', 'say', 'said', 'tell', 'told',
  'report', 'experienc', 'issu', 'problem', 'help', 'pleas', 'get', 'tri', 'want', 'need', 'keep', 'still'];

// Fuzzy fallback threshold for pg_trgm word_similarity (0-1 scale). Catches
// typos/contractions ("cant" vs "can't") that tsvector's exact tokenizer
// misses entirely.
const TRGM_SIMILARITY_THRESHOLD = 0.4;

// Cheap local KB text-search lookup, tried before the embedding/LLM path.
// Tries exact/stemmed tsvector match first, then falls back to trigram
// fuzzy match against the title if that finds nothing. Returns a
// response-shaped object on a strong hit, or null to fall through to the
// normal vector+LLM pipeline.
async function tryLocalTextLookup(pool, problemStatement) {
  // Any-word match scored by coverage: the share of the query's meaningful
  // (stemmed, stop-word-free) terms that appear in the article. Requiring
  // every word (the old plainto_tsquery AND) missed rewordings like "wrong
  // colors on the screen" vs "Screen displaying incorrect colors".
  const { rows } = await pool.query(
    `WITH q AS (
       SELECT array_agg(DISTINCT lex) AS lexes
       FROM unnest(tsvector_to_array(to_tsvector('english', $1))) AS lex
       WHERE lex <> ALL($2::text[])
     )
     SELECT a.id, a.title, a.body, a.source,
            cardinality(q.lexes) AS total_terms,
            (SELECT count(*) FROM unnest(q.lexes) l WHERE l = ANY(tsvector_to_array(a.search_vector))) AS matched_terms,
            (SELECT count(*) FROM unnest(q.lexes) l WHERE l = ANY(tsvector_to_array(to_tsvector('english', a.title)))) AS title_terms,
            ts_rank_cd(a.search_vector, to_tsquery('english', array_to_string(q.lexes, ' | '))) AS rank
     FROM kb_articles a, q
     WHERE a.status = 'published'
       AND cardinality(q.lexes) > 0
       AND a.search_vector @@ to_tsquery('english', array_to_string(q.lexes, ' | '))
     ORDER BY matched_terms DESC, title_terms DESC, rank DESC
     LIMIT 1`,
    [problemStatement, QUERY_NOISE_LEXEMES]
  );

  let match = rows[0];
  if (match) {
    const total = Number(match.total_terms);
    const matched = Number(match.matched_terms);
    const coverage = total ? matched / total : 0;
    const needed = total <= 5 ? TEXT_MATCH_COVERAGE_SHORT : TEXT_MATCH_COVERAGE_LONG;
    // At least two shared terms (or the single term, in the title) so one
    // generic word like "screen" can't pull in an unrelated article.
    const enoughTerms = total === 1 ? Number(match.title_terms) === 1 : matched >= 2;
    if (!(coverage >= needed && enoughTerms)) match = null;
  }
  if (!match) {
    // Exact/stemmed search found nothing usable - try fuzzy trigram match
    // on the title instead.
    const { rows: trgmRows } = await pool.query(
      `SELECT id, title, body, source,
              word_similarity(title, $1) AS rank
       FROM kb_articles
       WHERE status = 'published'
         AND title % $1
       ORDER BY word_similarity(title, $1) DESC
       LIMIT 1`,
      [problemStatement]
    );
    const trgmMatch = trgmRows[0];
    if (!trgmMatch || trgmMatch.rank < TRGM_SIMILARITY_THRESHOLD) return null;
    match = trgmMatch;
  }

  return {
    problem_identified: match.title,
    ...parseArticleBody(match.body),
    no_reliable_solution: false,
    confidence: AI_SOURCES.includes(match.source) ? { level: 'medium', score: 0.5 } : { level: 'high', score: 1 },
    evidence: {
      kbArticles: [{ id: match.id, title: match.title, similarity: 1 }],
      cases: [],
    },
    source: 'local_kb_text_match',
    ...(AI_SOURCES.includes(match.source) ? { notice: AI_ARTICLE_NOTICE } : {}),
  };
}

// Splits a KB article body into the same structured shape the LLM path
// produces, so the frontend renders both paths identically. Splits on the
// numbered-step markers themselves (1. 2. 3. ...) rather than newlines,
// since article bodies aren't guaranteed to preserve line breaks once
// stored. Falls back to the whole body as a single-item procedure if the
// article isn't formatted with a "Steps to resolve" section at all.
function parseArticleBody(body) {
  const symptomsMatch = body.match(/symptoms:\s*(.*?)\s*(?=steps to resolve:)/is);
  const stepsRawMatch = body.match(/steps to resolve:\s*(.*)$/is);

  // Capture everything to the end of the string first, then strip a
  // trailing caution sentence (e.g. "Do not share temporary passwords...")
  // ONLY if it's anchored at the very end - this avoids the earlier bug
  // where a mid-step phrase like "do not unlock directly" (step 2) was
  // mistaken for the end-of-article warning and truncated steps 3-5.
  let stepsText = stepsRawMatch ? stepsRawMatch[1] : '';
  stepsText = stepsText.replace(/\s*Do not\b[^.]*\.\s*$/i, '');

  let recommended_procedure = [];
  if (stepsText) {
    recommended_procedure = stepsText
      .split(/\s+(?=\d+\.\s)/)
      .map((s) => s.replace(/^\s*\d+\.\s*/, '').trim())
      .filter(Boolean);
  }

  const suggested_resolution = symptomsMatch
    ? symptomsMatch[1].trim()
    : body.replace(/^title:\s*.*?(?=symptoms:|steps to resolve:|$)/is, '').trim() || body.trim();

  return {
    suggested_resolution,
    recommended_procedure: recommended_procedure.length ? recommended_procedure : [body.trim()],
    suggested_customer_response: '',
  };
}

module.exports = function (pool) {
  // -- Core recommend endpoint --
  router.post('/assist/recommend', async (req, res) => {
    const { ticketId, interactionId, problemStatement, agentUserId } = req.body;
    if (!problemStatement || !agentUserId) {
      return res.status(400).json({ error: 'problemStatement and agentUserId are required' });
    }

    // Cheap pre-check: if the local KB already has a strong plain-text
    // match, skip the embedding call and the LLM call entirely.
    try {
      const textHit = await tryLocalTextLookup(pool, problemStatement);
      if (textHit) {
        return res.json(textHit);
      }
    } catch (err) {
      // Text search failing (e.g. before the migration lands) shouldn't
      // block the request - just fall through to the normal pipeline.
      console.error('[assist] local text lookup failed, falling through:', err.message);
    }

    let queryEmbedding;
    try {
      queryEmbedding = await embed(problemStatement, 'query');
    } catch (err) {
      // Embeddings not configured yet, or the provider call failed - this
      // is a "can't help right now" state, not a server error. Same
      // no-reliable-solution shape the LLM itself would return, so the
      // agent-facing UI doesn't need two different empty states.
      return res.status(200).json(
        await generalFallback(pool, req.body, `retrieval unavailable: ${err.message}`)
      );
    }

    const vectorLiteral = `[${queryEmbedding.join(',')}]`;

    let kbArticles = [];
    let cases = [];
    try {
      const kbResult = await pool.query(
        `SELECT id, title, body, source,
                1 - (embedding <=> $1::vector) AS similarity
         FROM kb_articles
         WHERE status = 'published' AND embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT 5`,
        [vectorLiteral]
      );
      // similarity on a 0-1 match-quality scale whichever model made the vectors (see calibrate)
      kbArticles = kbResult.rows.map((r) => ({ ...r, similarity: calibrate(Number(r.similarity)) }))
        .filter((r) => r.similarity >= SIMILARITY_THRESHOLD);

      const caseResult = await pool.query(
        `SELECT id, problem_summary, resolution, resolution_successful,
                1 - (embedding <=> $1::vector) AS similarity
         FROM resolved_cases
         WHERE embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT 10`,
        [vectorLiteral]
      );
      cases = caseResult.rows.map((r) => ({ ...r, similarity: calibrate(Number(r.similarity)) }))
        .filter((r) => r.similarity >= SIMILARITY_THRESHOLD);
    } catch (err) {
      return res.status(500).json({ error: `retrieval query failed: ${err.message}` });
    }

    // Rank: official KB articles always above cases. Within cases, higher
    // similarity and successful outcomes rank higher - an unsuccessful
    // case isn't excluded (useful negative evidence), just ranked lower.
    kbArticles.sort((a, b) => b.similarity - a.similarity);
    cases.sort((a, b) => {
      const scoreA = a.similarity * (a.resolution_successful ? 1 : 0.6);
      const scoreB = b.similarity * (b.resolution_successful ? 1 : 0.6);
      return scoreB - scoreA;
    });

    const topKb = kbArticles.slice(0, 3);
    const topCases = cases.slice(0, 5);

    if (topKb.length === 0 && topCases.length === 0) {
      return res.json(await generalFallback(pool, req.body, 'no evidence above similarity threshold'));
    }

    const evidenceText = [
      ...topKb.map((a) => `[${AI_SOURCES.includes(a.source) ? 'Unreviewed AI-generated article' : 'Official Procedure'}: "${a.title}"]\n${a.body}`),
      ...topCases.map((c) => `[Historical Case - ${c.resolution_successful ? 'successful' : 'unsuccessful'}]\nProblem: ${c.problem_summary}\nResolution: ${c.resolution}`),
    ].join('\n\n---\n\n');

    const userMessage = `Problem: ${problemStatement}\n\nEvidence:\n\n${evidenceText}`;

    let parsed;
    try {
      const raw = await llm.complete(SYSTEM_PROMPT, userMessage, { model: MODEL, maxTokens: 1024 });
      parsed = parseJsonObject(raw); // Claude often wraps the JSON in a ```json fence
    } catch (err) {
      return res.status(502).json({ error: `LLM call failed: ${err.message}` });
    }

    // Evidence existed but the grounded model judged it insufficient - try
    // general guidance instead of leaving the agent empty-handed.
    if (parsed.no_reliable_solution) {
      return res.json(await generalFallback(pool, req.body, 'KB evidence judged insufficient'));
    }

    // Confidence: evidence-derived, not LLM self-reported. See design doc
    // §12 - weighted combination of best-match similarity, how many
    // corroborating cases exist, and whether those cases' outcomes were
    // actually successful.
    const topSimilarity = Math.max(
      topKb[0]?.similarity || 0,
      topCases[0]?.similarity || 0
    );
    const caseCountFactor = Math.min(topCases.length / 10, 1.0);
    const successfulCases = topCases.filter((c) => c.resolution_successful).length;
    const outcomeConsistency = topCases.length > 0 ? successfulCases / topCases.length : 0;
    const kbBonus = topKb.length > 0 ? 1 : 0;

    const confidenceScore = parsed.no_reliable_solution ? 0 : Math.min(1,
      topSimilarity * 0.35 +
      caseCountFactor * 0.25 +
      outcomeConsistency * 0.25 +
      kbBonus * 0.15
    );

    const confidenceLevel = parsed.no_reliable_solution ? 'none'
      : confidenceScore >= 0.75 ? 'high'
      : confidenceScore >= 0.45 ? 'medium'
      : 'low';

    const recommendationId = randomUUID();
    try {
      await pool.query(
        `INSERT INTO recommendations
          (id, ticket_id, interaction_id, agent_user_id, redacted_query, recommendation_text,
           confidence_level, confidence_score, evidence_kb_article_ids, evidence_case_ids,
           llm_model, llm_prompt_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          recommendationId,
          ticketId || null,
          interactionId || null,
          agentUserId,
          problemStatement, // NOTE: redaction pipeline not built yet - see Phase 2 follow-up
          JSON.stringify(parsed),
          confidenceLevel,
          confidenceScore,
          topKb.map((a) => a.id),
          topCases.map((c) => c.id),
          MODEL,
          PROMPT_VERSION,
        ]
      );
    } catch (err) {
      // Don't fail the whole request just because the audit-trail insert
      // failed - the agent still gets their answer, we just log it.
      console.error('[assist] failed to store recommendation:', err.message);
    }

    res.json({
      recommendationId,
      ...parsed,
      confidence: { level: confidenceLevel, score: Math.round(confidenceScore * 1000) / 1000 },
      evidence: {
        kbArticles: topKb.map((a) => ({ id: a.id, title: a.title, similarity: a.similarity })),
        cases: topCases.map((c) => ({ id: c.id, problemSummary: c.problem_summary, similarity: c.similarity, successful: c.resolution_successful })),
      },
    });
  });

  // -- Feedback on a recommendation --
  router.post('/assist/recommendations/:id/feedback', async (req, res) => {
    const { agentUserId, outcome, notes } = req.body;
    const validOutcomes = ['worked', 'partial', 'did_not_work', 'not_relevant', 'escalated'];
    if (!agentUserId || !validOutcomes.includes(outcome)) {
      return res.status(400).json({ error: `agentUserId and a valid outcome (${validOutcomes.join('|')}) are required` });
    }
    try {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO recommendation_feedback (id, recommendation_id, agent_user_id, outcome, notes)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, req.params.id, agentUserId, outcome, notes || null]
      );
      res.status(201).json({ id, recorded: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
