// Thin embeddings abstraction - one real provider today, but callers
// never touch the provider directly, so adding a second later doesn't
// require touching any call site.
require('dotenv').config();

const EMBEDDINGS_PROVIDER = process.env.EMBEDDINGS_PROVIDER || 'local';
const EMBEDDINGS_API_KEY = process.env.EMBEDDINGS_API_KEY;

async function embedVoyage(text) {
  const res = await fetch('https://api.voyageai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${EMBEDDINGS_API_KEY}`,
    },
    body: JSON.stringify({ input: text, model: 'voyage-3-lite' }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Voyage embeddings API error (${res.status}): ${body}`);
  }
  const data = await res.json();
  return data.data[0].embedding;
}

async function embedOpenAI(text) {
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${EMBEDDINGS_API_KEY}`,
    },
    body: JSON.stringify({ input: text, model: 'text-embedding-3-small' }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI embeddings API error (${res.status}): ${body}`);
  }
  const data = await res.json();
  return data.data[0].embedding;
}

// Local: a small multilingual model (100+ languages incl. Khmer, French, Chinese) run inside this
// process - no key, no outside service, nothing leaves the server. Downloaded once from Hugging Face
// into node_modules' cache, then loaded at startup (a few seconds). 384 dimensions, about 10-20 ms
// per text on this box. e5 models expect "query: " on searches and "passage: " on stored text.
const LOCAL_MODEL = process.env.EMBEDDINGS_LOCAL_MODEL || 'Xenova/multilingual-e5-small';
let localPipeline = null;
function loadLocal() {
  if (!localPipeline) {
    localPipeline = import('@huggingface/transformers')
      .then(({ pipeline }) => pipeline('feature-extraction', LOCAL_MODEL, { dtype: 'q8' }))
      .catch((err) => { localPipeline = null; throw err; });
  }
  return localPipeline;
}
async function embedLocal(text, kind) {
  const extract = await loadLocal();
  const out = await extract(`${kind === 'query' ? 'query' : 'passage'}: ${text}`, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}

// Vector size per provider - must match the VECTOR(n) columns (see schema.sql).
const DIMENSIONS = { local: 384, voyage: 512, openai: 1536 };

// e5's cosine scores sit in a narrow high band, unlike the paid models. Measured on this KB
// (2026-12-07): real English matches 0.86-0.90 (0.94 near-verbatim), the best article for an
// unrelated question at most 0.835. Callers threshold (0.65) and label (good 0.7, strong 0.85) on a
// 0-1 match-quality scale, so raw scores are stretched onto it: 0.72 -> 0, 0.92 -> 1, which puts
// the 0.65 cut-off at raw 0.85, "good" at 0.86 and "strong" at 0.89.
const CALIBRATION = { local: { low: 0.72, high: 0.92 } };
function calibrate(similarity) {
  const c = CALIBRATION[EMBEDDINGS_PROVIDER];
  if (!c) return similarity;
  return Math.max(0, Math.min(1, (similarity - c.low) / (c.high - c.low)));
}

const PROVIDERS = { local: embedLocal, voyage: embedVoyage, openai: embedOpenAI };

// Turns text into a vector. Throws a clear, catchable error (not a crash)
// if no key is configured yet - callers should catch this and degrade
// gracefully (e.g. skip retrieval, return "insufficient evidence") rather
// than 500ing the whole request.
// kind: 'query' for a search (an agent's problem statement), 'passage' for stored text (articles,
// cases). Only the local model uses it; the paid providers ignore it.
async function embed(text, kind = 'passage') {
  if (EMBEDDINGS_PROVIDER !== 'local' && !EMBEDDINGS_API_KEY) {
    throw new Error('EMBEDDINGS_API_KEY not configured - embeddings provider not set up yet');
  }
  const fn = PROVIDERS[EMBEDDINGS_PROVIDER];
  if (!fn) {
    throw new Error(`Unknown EMBEDDINGS_PROVIDER "${EMBEDDINGS_PROVIDER}" - expected one of: ${Object.keys(PROVIDERS).join(', ')}`);
  }
  return fn(text, kind);
}

// Start loading the local model at startup so the first agent request isn't the slow one.
if (EMBEDDINGS_PROVIDER === 'local') {
  loadLocal().then(() => console.log(`[assist] local embedding model ready (${LOCAL_MODEL})`))
    .catch((err) => console.error('[assist] local embedding model failed to load:', err.message));
}

module.exports = { embed, calibrate, provider: EMBEDDINGS_PROVIDER, dimensions: DIMENSIONS[EMBEDDINGS_PROVIDER] };
