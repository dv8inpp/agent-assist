// Thin provider selector. One real provider today (anthropic) - add a
// new module in ./providers/ implementing the same complete(system,
// user, opts) -> text contract, register it below, and switch via
// LLM_PROVIDER in .env. No call site anywhere else needs to change.
require('dotenv').config();

const providers = {
  anthropic: require('./providers/anthropic'),
};

function getProvider() {
  const name = process.env.LLM_PROVIDER || 'anthropic';
  const provider = providers[name];
  if (!provider) {
    throw new Error(`Unknown LLM_PROVIDER "${name}" - expected one of: ${Object.keys(providers).join(', ')}`);
  }
  return provider;
}

async function complete(systemPrompt, userMessage, opts) {
  return getProvider().complete(systemPrompt, userMessage, opts);
}

module.exports = { complete, currentProviderName: () => process.env.LLM_PROVIDER || 'anthropic' };
