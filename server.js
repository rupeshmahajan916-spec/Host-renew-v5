import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { getNodesState } from './nodes-loader.mjs';

const app = express();
app.use(express.json());

const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(__dirname, { index: 'index.html' }));

const PORT = Number(process.env.PORT || 6767);
const AD_SECRET = process.env.AD_SECRET || 'change-me';
const WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:6768';
const ENV_ALLOWED_PANELS = (process.env.ALLOWED_PANELS || '')
  .split(',')
  .map((u) => u.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const sessions = new Map(); // token -> { panelUrl, port, receiptId, count, expiresAt }

function getAllowedPanels() {
  const st = getNodesState();
  return Array.from(new Set([...st.allowedPanels, ...ENV_ALLOWED_PANELS]));
}

app.get('/api/panels', (_req, res) => {
  const st = getNodesState();
  res.set('Cache-Control', 'no-store');
  res.json({
    panels: getAllowedPanels(),
    nodes: (st.nodes || []).map(({ appKey, ...safe }) => safe),
  });
});

app.get('/api/stats', async (_req, res) => {
  try {
    const r = await fetch(`${WORKER_URL}/health`);
    const data = await r.json();
    res.json(data);
  } catch {
    res.status(503).json({ ok: false, error: 'Worker offline' });
  }
});

app.get('/api/receipt/:id', async (req, res) => {
  try {
    const r = await fetch(`${WORKER_URL}/receipt?id=${encodeURIComponent(req.params.id)}`);
    const data = await r.json();
    res.status(r.status).json(data);
  } catch {
    res.status(503).json({ error: 'Worker offline' });
  }
});

app.post('/api/start', async (req, res) => {
  const panelUrl = String(req.body?.panelUrl || '').trim().replace(/\/+$/, '');
  const port = Number(req.body?.port);

  if (!getAllowedPanels().includes(panelUrl)) {
    return res.status(400).json({ error: 'Panel URL allowlist mein nahi hai' });
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return res.status(400).json({ error: 'Valid server port (1024-65535) required' });
  }

  let rcpt;
  try {
    const r = await fetch(`${WORKER_URL}/receipt/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panelUrl, port }),
    });
    rcpt = await r.json();
    if (!r.ok) return res.status(r.status).json(rcpt);
  } catch {
    return res.status(503).json({ error: 'Background bot (:6768) offline hai' });
  }

  const token = crypto.randomUUID();
  sessions.set(token, {
    panelUrl,
    port,
    receiptId: rcpt.receiptId,
    count: 0,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });

  res.json({
    token,
    receiptId: rcpt.receiptId,
    panelUrl,
    port,
    count: 0,
    needed: 20,
  });
});

app.post('/api/ad-step', async (req, res) => {
  const { token, secret } = req.body || {};
  if (secret !== AD_SECRET) {
    return res.status(403).json({ error: 'Invalid ad proof' });
  }

  const s = sessions.get(token);
  if (!s || Date.now() > s.expiresAt) {
    return res.status(400).json({ error: 'Session expired' });
  }

  s.count = Math.min(20, s.count + 1);
  if (s.count < 20) {
    return res.json({
      unlocked: false,
      count: s.count,
      needed: 20,
      receiptId: s.receiptId,
    });
  }

  try {
    const r = await fetch(`${WORKER_URL}/unsuspend-by-receipt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptId: s.receiptId, hours: 12 }),
    });
    const out = await r.json();
    if (!r.ok) return res.status(r.status).json(out);

    sessions.delete(token);
    res.json({ unlocked: true, ...out });
  } catch {
    res.status(503).json({ error: 'Background bot (:6768) unreachable' });
  }
});

app.listen(PORT, () => {
  console.log(`storm-renew API listening on :${PORT}`);
});
