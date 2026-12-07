// Anthropic (Claude) provider - the "complete" contract every provider
// module implements: complete(systemPrompt, userMessage, opts) -> text.
// Server-side only - this file is never reachable from a browser.

async function complete(systemPrompt, userMessage, opts = {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY not configured - LLM provider not set up yet');
  }

  const timeoutMs = opts.timeoutMs || 120000;
  let res;
  try {
  res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: opts.model || 'claude-sonnet-4-6',
      max_tokens: opts.maxTokens || 1024,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    }),
  });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(`Anthropic API timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw new Error(`Anthropic API unreachable: ${err.cause ? err.cause.code || err.cause.message : err.message}`);
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Anthropic API error (${res.status}): ${body}`);
  }

  const data = await res.json();
  const textBlock = data.content.find((b) => b.type === 'text');
  if (!textBlock) {
    throw new Error('Anthropic response had no text content');
  }
  return textBlock.text;
}

module.exports = { complete };
