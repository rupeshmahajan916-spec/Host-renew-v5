import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getNodesState } from './nodes-loader.mjs';

const PORT = Number(process.env.WORKER_PORT || 6768);
const FALLBACK_KEY = process.env.PTERO_APP_KEY || '';
const STATE_DIR = path.resolve('./data');
const LEASES_FILE = path.join(STATE_DIR, 'leases.json');
const INDEX_FILE = path.join(STATE_DIR, 'port-index.json');
const RECEIPTS_FILE = path.join(STATE_DIR, 'receipts.json');

fs.mkdirSync(STATE_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// receiptId -> { receiptId, panelUrl, port, status, createdAt, expiresAt, serverId, usedAt }
const receipts = new Map(Object.entries(readJson(RECEIPTS_FILE, {})));
// `${panelUrl}:${serverId}` -> { panelUrl, serverId, port, serverName, expiresAt, active }
const leases = new Map(Object.entries(readJson(LEASES_FILE, {})));
// `${panelUrl}:${port}` -> { panelUrl, port, serverId, identifier, name, suspended, updatedAt }
let portIndex = readJson(INDEX_FILE, {});
let botStats = {
  totalServers: 0,
  onlineCount: 0,
  offlineCount: 0,
  suspendedCount: 0,
  activeLeases: 0,
  lastSyncAt: null,
  lastError: null,
};

function persistAll() {
  writeJson(RECEIPTS_FILE, Object.fromEntries(receipts));
  writeJson(LEASES_FILE, Object.fromEntries(leases));
  writeJson(INDEX_FILE, portIndex);
}

function keyForNode(panelUrl) {
  const node = getNodesState().byUrl?.get(panelUrl);
  return node?.appKey || FALLBACK_KEY;
}

async function pteroReq(panelUrl, endpoint, method = 'GET') {
  const key = keyForNode(panelUrl);
  if (!key) throw new Error(`Missing API key for ${panelUrl}`);
  const res = await fetch(`${panelUrl}/api/application${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });
  return res;
}

async function syncPortIndex() {
  const st = getNodesState();
  const nextIndex = {};
  let total = 0, suspended = 0, offline = 0, online = 0;

  for (const node of st.nodes || []) {
    if (!node.enabled || !node.panelUrl) continue;
    const key = node.appKey || FALLBACK_KEY;
    if (!key) continue;

    try {
      const res = await fetch(`${node.panelUrl}/api/application/servers?per_page=100&include=allocations`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const data = await res.json();

      for (const srv of data.data || []) {
        total += 1;
        const attr = srv.attributes || {};
        const isSusp = Boolean(attr.suspended);
        if (isSusp) suspended += 1;

        // Check status via client/state if available, else approximate from suspended
        const allocs = attr.relationships?.allocations?.data || [];
        const ports = allocs.map((a) => Number(a.attributes?.port)).filter(Boolean);
        if (!ports.length && attr.allocation) ports.push(Number(attr.allocation));

        for (const p of ports) {
          nextIndex[`${node.panelUrl}:${p}`] = {
            panelUrl: node.panelUrl,
            port: p,
            serverId: attr.id,
            identifier: attr.identifier,
            name: attr.name,
            suspended: isSusp,
            updatedAt: Date.now(),
          };
        }
      }
    } catch (err) {
      botStats.lastError = `${node.panelUrl}: ${err.message}`;
    }
  }

  portIndex = nextIndex;
  const now = Date.now();
  let activeLeases = 0;
  for (const lease of leases.values()) {
    if (lease.active && lease.expiresAt > now) activeLeases += 1;
  }

  botStats = {
    ...botStats,
    totalServers: total,
    suspendedCount: suspended,
    offlineCount: suspended,
    onlineCount: Math.max(0, total - suspended),
    activeLeases,
    lastSyncAt: new Date().toISOString(),
  };
  persistAll();
}

async function enforceExpiredLeases() {
  const now = Date.now();
  let changed = false;

  for (const [k, lease] of leases.entries()) {
    if (!lease.active || lease.expiresAt > now) continue;
    try {
      const res = await pteroReq(lease.panelUrl, `/servers/${lease.serverId}/suspend`, 'POST');
      if (res.ok || res.status === 409) {
        lease.active = false;
        lease.suspendedAt = now;
        leases.set(k, lease);
        changed = true;
        console.log(`[AUTO-SUSPEND] ${lease.panelUrl} server=${lease.serverId} port=${lease.port}`);
      }
    } catch (err) {
      console.error(`[AUTO-SUSPEND FAILED] ${k}:`, err.message);
    }
  }
  if (changed) persistAll();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, stats: botStats });
  }

  if (req.method === 'POST' && url.pathname === '/receipt/issue') {
    const body = await readBody(req);
    const panelUrl = String(body.panelUrl || '').replace(/\/+$/, '');
    const port = Number(body.port);
    if (!panelUrl || !Number.isInteger(port) || port <= 0) {
      return sendJson(res, 400, { error: 'Invalid panelUrl or port' });
    }
    const receiptId = `RCPT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const entry = {
      receiptId,
      panelUrl,
      port,
      status: 'PENDING',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 60 * 1000,
    };
    receipts.set(receiptId, entry);
    persistAll();
    return sendJson(res, 200, entry);
  }

  if (req.method === 'POST' && url.pathname === '/unsuspend-by-receipt') {
    const body = await readBody(req);
    const receiptId = String(body.receiptId || '').trim();
    const hours = Number(body.hours || 12);

    const rcpt = receipts.get(receiptId);
    if (!rcpt) return sendJson(res, 404, { error: 'Receipt not found' });
    if (rcpt.status === 'USED') return sendJson(res, 409, { error: 'Receipt already used' });
    if (Date.now() > rcpt.expiresAt) return sendJson(res, 410, { error: 'Receipt expired' });

    const lookupKey = `${rcpt.panelUrl}:${rcpt.port}`;
    let mapped = portIndex[lookupKey];

    // Fallback: fresh single-panel scan if index missed
    if (!mapped) {
      await syncPortIndex();
      mapped = portIndex[lookupKey];
    }
    if (!mapped) {
      return sendJson(res, 404, { error: `No server found for port ${rcpt.port} on ${rcpt.panelUrl}` });
    }

    try {
      const unsuspRes = await pteroReq(rcpt.panelUrl, `/servers/${mapped.serverId}/unsuspend`, 'POST');
      if (!unsuspRes.ok && unsuspRes.status !== 409) {
        return sendJson(res, 502, { error: `Pterodactyl unsuspend failed (${unsuspRes.status})` });
      }
    } catch (err) {
      return sendJson(res, 502, { error: `Panel unreachable: ${err.message}` });
    }

    const expiresAt = Date.now() + hours * 60 * 60 * 1000;
    leases.set(`${rcpt.panelUrl}:${mapped.serverId}`, {
      panelUrl: rcpt.panelUrl,
      serverId: mapped.serverId,
      port: rcpt.port,
      serverName: mapped.name,
      expiresAt,
      active: true,
    });

    rcpt.status = 'USED';
    rcpt.usedAt = Date.now();
    rcpt.serverId = mapped.serverId;
    rcpt.expiresAt = expiresAt;
    receipts.set(receiptId, rcpt);
    persistAll();

    return sendJson(res, 200, {
      ok: true,
      receiptId,
      panelUrl: rcpt.panelUrl,
      port: rcpt.port,
      serverId: mapped.serverId,
      serverName: mapped.name,
      renewedHours: hours,
      expiresAt,
    });
  }

  if (req.method === 'GET' && url.pathname === '/receipt') {
    const id = String(url.searchParams.get('id') || '').trim();
    const rcpt = receipts.get(id);
    if (!rcpt) return sendJson(res, 404, { error: 'Receipt not found' });
    return sendJson(res, 200, rcpt);
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`unsuspend-worker listening on 127.0.0.1:${PORT}`);
  syncPortIndex().catch(() => {});
  setInterval(() => syncPortIndex().catch(() => {}), 60_000);
  setInterval(() => enforceExpiredLeases().catch(() => {}), 30_000);
});
