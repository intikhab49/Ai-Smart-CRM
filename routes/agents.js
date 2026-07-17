const express = require('express');
const router = express.Router();

const VAPI_BASE_URL = process.env.VAPI_BASE_URL || 'https://api.vapi.ai';

// Local cosmetic metadata only — live config (model, voice, tools) comes from Vapi.
const AGENTS = {
  alex: {
    name: 'Alex',
    role: 'Inbound Voice Support Agent',
    type: 'inbound',
    avatar: 'A',
    color: '#a78bfa',
    description: 'Voice-first inbound specialist. Handles support calls, billing, account issues.',
    vapi_agent_id: '22222222-2222-2222-2222-222222222222'
  },
  maya: {
    name: 'Maya',
    role: 'Outbound Sales & Support Agent',
    type: 'outbound',
    avatar: 'M',
    color: '#f5a623',
    description: 'Drives outbound campaigns — cold outreach, renewal pushes, win-back.',
    vapi_agent_id: '11111111-1111-1111-1111-111111111111'
  }
};

let cache = { data: null, ts: 0 };
const CACHE_TTL_MS = 60 * 1000;

async function fetchVapi(path) {
  const res = await fetch(`${VAPI_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${process.env.VAPI_API_KEY}` }
  });
  if (!res.ok) throw new Error(`Vapi ${path} → ${res.status}`);
  return res.json();
}

function toolName(t) {
  if (t.type === 'endCall') return 'endCall';
  const fn = (t.function && t.function.name) || t.type;
  // apiRequest tools all share the name api_request_tool — disambiguate by URL path
  if (fn === 'api_request_tool' && t.url) {
    const path = t.url.split('/').filter(Boolean).pop() || '';
    return path.split('?')[0];
  }
  return fn;
}

async function getLiveAgents() {
  if (cache.data && Date.now() - cache.ts < CACHE_TTL_MS) return cache.data;

  const phoneNumbers = await fetchVapi('/phone-number').catch(() => []);

  const out = {};
  for (const [key, meta] of Object.entries(AGENTS)) {
    let live = null;
    try {
      const a = await fetchVapi(`/assistant/${meta.vapi_agent_id}`);
      const phone = phoneNumbers.find(p => p.assistantId === a.id);
      const tools = (a.model.tools || []).map(t => ({
        name: toolName(t),
        desc: (t.function && t.function.description || '').split('\n')[0].slice(0, 120),
        status: 'active'
      }));
      live = {
        vapi_name: a.name,
        model: `${a.model.provider} · ${a.model.model}`,
        voice: a.voice ? `${a.voice.provider} · ${a.voice.voiceId}` : '—',
        phone: phone ? phone.number : 'not connected',
        language: (a.transcriber && a.transcriber.language) || 'en',
        mode: 'Voice (Vapi)',
        serverUrl: (a.server && a.server.url) || null,
        firstMessage: a.firstMessage || '',
        prompt: (a.model.messages && a.model.messages[0] && a.model.messages[0].content) || '',
        tools
      };
    } catch (e) {
      live = { error: e.message };
    }
    out[key] = { ...meta, config: { vapi_agent_id: meta.vapi_agent_id, ...live }, tools: (live && live.tools) || [] };
  }

  cache = { data: out, ts: Date.now() };
  return out;
}

router.get('/', async (req, res) => {
  try {
    const agents = await getLiveAgents();
    const summary = {};
    for (const [key, agent] of Object.entries(agents)) {
      summary[key] = {
        name: agent.name,
        role: agent.role,
        type: agent.type,
        color: agent.color,
        config: {
          vapi_agent_id: agent.config.vapi_agent_id,
          model: agent.config.model,
          phone: agent.config.phone,
          mode: agent.config.mode
        }
      };
    }
    res.json(summary);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

router.get('/:key', async (req, res) => {
  try {
    const agents = await getLiveAgents();
    const agent = agents[req.params.key];
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    res.json(agent);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

module.exports = router;
