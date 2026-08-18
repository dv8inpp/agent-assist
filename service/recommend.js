const express = require('express');
const { randomUUID } = require('crypto');
const router = express.Router();

const { embed } = require('./embeddings');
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
const SIMILARITY_THRESHOLD = 0.65; // cosine similarity - below this, evidence is too weak to use
const MODEL = 'claude-sonnet-4-6';

// Plain-text pre-check threshold. ts_rank_cd is unbounded but in practice
// rarely exceeds ~1 for a good multi-term match against a short article -
// this is deliberately conservative so we only skip the AI call on a
// strong, unambiguous textual hit, not a marginal one.
const TEXT_MATCH_RANK_THRESHOLD = 0.1;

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
  const { rows } = await pool.query(
    `SELECT id, title, body, source,
            ts_rank_cd(search_vector, plainto_tsquery('english', $1)) AS rank
     FROM kb_articles
     WHERE status = 'published'
       AND search_vector @@ plainto_tsquery('english', $1)
     ORDER BY rank DESC
     LIMIT 1`,
    [problemStatement]
  );

  let match = rows[0];
  if (!match || match.rank < TEXT_MATCH_RANK_THRESHOLD) {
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
    confidence: { level: 'high', score: 1 },
    evidence: {
      kbArticles: [{ id: match.id, title: match.title, similarity: 1 }],
      cases: [],
    },
    source: 'local_kb_text_match',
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
      queryEmbedding = await embed(problemStatement);
    } catch (err) {
      // Embeddings not configured yet, or the provider call failed - this
      // is a "can't help right now" state, not a server error. Same
      // no-reliable-solution shape the LLM itself would return, so the
      // agent-facing UI doesn't need two different empty states.
      return res.status(200).json({
        no_reliable_solution: true,
        reason: `retrieval unavailable: ${err.message}`,
        evidence: { kbArticles: [], cases: [] },
      });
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
      kbArticles = kbResult.rows.filter((r) => r.similarity >= SIMILARITY_THRESHOLD);

      const caseResult = await pool.query(
        `SELECT id, problem_summary, resolution, resolution_successful,
                1 - (embedding <=> $1::vector) AS similarity
         FROM resolved_cases
         WHERE embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT 10`,
        [vectorLiteral]
      );
      cases = caseResult.rows.filter((r) => r.similarity >= SIMILARITY_THRESHOLD);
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
      return res.json({
        no_reliable_solution: true,
        reason: 'no evidence above similarity threshold',
        evidence: { kbArticles: [], cases: [] },
      });
    }

    const evidenceText = [
      ...topKb.map((a) => `[Official Procedure: "${a.title}"]\n${a.body}`),
      ...topCases.map((c) => `[Historical Case - ${c.resolution_successful ? 'successful' : 'unsuccessful'}]\nProblem: ${c.problem_summary}\nResolution: ${c.resolution}`),
    ].join('\n\n---\n\n');

    const userMessage = `Problem: ${problemStatement}\n\nEvidence:\n\n${evidenceText}`;

    let parsed;
    try {
      const raw = await llm.complete(SYSTEM_PROMPT, userMessage, { model: MODEL, maxTokens: 1024 });
      parsed = JSON.parse(raw);
    } catch (err) {
      return res.status(502).json({ error: `LLM call failed: ${err.message}` });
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
