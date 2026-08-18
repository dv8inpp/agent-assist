// Thin embeddings abstraction - one real provider today, but callers
// never touch the provider directly, so adding a second later doesn't
// require touching any call site.
require('dotenv').config();

const EMBEDDINGS_PROVIDER = process.env.EMBEDDINGS_PROVIDER || 'voyage';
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

const PROVIDERS = { voyage: embedVoyage, openai: embedOpenAI };

// Turns text into a vector. Throws a clear, catchable error (not a crash)
// if no key is configured yet - callers should catch this and degrade
// gracefully (e.g. skip retrieval, return "insufficient evidence") rather
// than 500ing the whole request.
async function embed(text) {
  if (!EMBEDDINGS_API_KEY) {
    throw new Error('EMBEDDINGS_API_KEY not configured - embeddings provider not set up yet');
  }
  const fn = PROVIDERS[EMBEDDINGS_PROVIDER];
  if (!fn) {
    throw new Error(`Unknown EMBEDDINGS_PROVIDER "${EMBEDDINGS_PROVIDER}" - expected one of: ${Object.keys(PROVIDERS).join(', ')}`);
  }
  return fn(text);
}

module.exports = { embed };
