// Seed KB from pc-basics-faq.json via the assist service API (so embeddings are generated).
// Usage: ASSIST_URL=http://localhost:3000 ASSIST_API_KEY=xxx node import-faq.js [--dry-run]
// Optional: API_KEY_HEADER (default x-api-key), FAQ_FILE
const fs = require('fs');
const path = require('path');

const URL_BASE = (process.env.ASSIST_URL || '').replace(/\/$/, '');
const KEY = process.env.ASSIST_API_KEY;
const HEADER = process.env.API_KEY_HEADER || 'x-api-key';
const FILE = process.env.FAQ_FILE || path.join(__dirname, 'pc-basics-faq.json');
const DRY = process.argv.includes('--dry-run');

function toContent(a) {
  return [
    `Category: ${a.category}`,
    `Symptoms: ${a.symptoms}`,
    `Keywords: ${a.keywords.join(', ')}`,
    '',
    'Steps:',
    ...a.steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'Escalate if:',
    ...a.escalate.map(s => `- ${s}`),
  ].join('\n');
}

(async () => {
  const items = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!DRY && (!URL_BASE || !KEY)) {
    console.error('Set ASSIST_URL and ASSIST_API_KEY (or use --dry-run)');
    process.exit(1);
  }
  let ok = 0, fail = 0;
  for (const a of items) {
    const body = { title: a.title, content: toContent(a), tags: a.keywords };
    if (DRY) { console.log(`--- ${a.title}\n${body.content}\n`); continue; }
    try {
      const r = await fetch(`${URL_BASE}/kb`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [HEADER]: KEY },
        body: JSON.stringify(body),
      });
      const t = await r.text();
      if (r.ok) { ok++; console.log(`OK   ${a.id}`); }
      else { fail++; console.log(`FAIL ${a.id} ${r.status} ${t.slice(0, 200)}`); }
    } catch (e) { fail++; console.log(`ERR  ${a.id} ${e.message}`); }
  }
  if (!DRY) console.log(`\nDone: ${ok} ok, ${fail} failed, ${items.length} total`);
})();
