'use strict';
const fs = require('fs');

const defaultId = process.env.FLEET_MODEL || 'claude-opus-5-5';
const labelFor = (id) => (id === 'claude-opus-5-5' ? 'Claude Opus 5.5' : id);

// The models an agent can run on; meta.model holds the id. The first is the default.
const MODELS = [
  { id: defaultId, name: labelFor(defaultId), provider: 'claude' },
];

// Optional: Google models via Antigravity CLI when the host mounts /usr/local/bin/agy.
if (fs.existsSync('/usr/local/bin/agy')) {
  MODELS.push({ id: 'gemini-4-neon-high', name: 'Gemini Neon', provider: 'agy' });
}

// New agents start on the default Claude model.
const NEW_AGENT_MODEL = MODELS[0].id;
const modelOf = (a) => MODELS.find((m) => m.id === a.meta.model) || MODELS[0];
module.exports = { MODELS, modelOf, NEW_AGENT_MODEL };
