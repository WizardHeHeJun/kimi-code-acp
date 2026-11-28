'use strict';

/**
 * Account usage reader for the Kimi Code CLI.
 *
 * Reuses the local `kimi login` credential store at ~/.kimi-code:
 *   - config.toml  -> provider base_url / oauth_host / oauth key
 *   - credentials/<key>.json -> access_token / refresh_token / expires_at
 *
 * Flow: refresh the OAuth token when it is (nearly) expired, then GET
 * `${base_url}/usages` and translate the Kimi quota payload into the snapshot
 * shape Cindy expects from the plugin worker `usage` method.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KIMI_HOME = () => (process.env.KIMI_CODE_HOME && process.env.KIMI_CODE_HOME.trim())
  ? process.env.KIMI_CODE_HOME.trim()
  : path.join(os.homedir(), '.kimi-code');

// Public OAuth client id used by the Kimi Code CLI.
const OAUTH_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const DEFAULT_BASE_URL = 'https://api.kimi.ai/coding/v1';
const DEFAULT_OAUTH_HOST = 'https://auth.kimi.ai';
const REQUEST_TIMEOUT_MS = 8000;

function logErr(msg) {
  try {
    process.stderr.write(`[kimi-usage] ${msg}\n`);
  } catch {}
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file) {
  const raw = readText(file);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function stripTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * Minimal TOML reader: enough to locate the managed Kimi Code provider block and
 * the keys we need. Avoids pulling a TOML dependency into the plugin.
 */
function parseConfig(configText) {
  const result = {
    baseUrl: null,
    oauthHost: null,
    oauthKey: null,
    apiKey: null,
  };
  if (!configText) return result;

  const lines = configText.split(/\r?\n/);
  let section = '';
  const blocks = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = trimmed.match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      if (!blocks.has(section)) blocks.set(section, []);
      continue;
    }
    if (!section) continue;
    blocks.get(section).push(trimmed);
  }

  const pick = (blockLines, key) => {
    for (const line of blockLines) {
      const m = line.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`));
      if (m) return m[1];
    }
    return null;
  };

  const providerSections = [...blocks.keys()].filter((name) => /^providers\./.test(name));
  const preferred = providerSections.find((name) => name.includes('managed:kimi-code'))
    || providerSections.find((name) => pick(blocks.get(name), 'base_url'));
  if (!preferred) {
    // Fall back to flat keys, e.g. when the config is hand written.
    const all = lines.join('\n');
    const base = all.match(/base_url\s*=\s*"([^"]+)"/);
    result.baseUrl = base ? base[1] : null;
    return result;
  }

  const blockLines = blocks.get(preferred) || [];
  result.baseUrl = pick(blockLines, 'base_url');
  result.apiKey = pick(blockLines, 'api_key');

  const oauthSection = `${preferred}.oauth`;
  const oauthLines = blocks.get(oauthSection) || [];
  result.oauthHost = pick(oauthLines, 'oauth_host');
  const key = pick(oauthLines, 'key');
  if (key) result.oauthKey = key.replace(/^oauth\//, '');
  return result;
}

function credentialPath(cfg) {
  if (!cfg.oauthKey) return null;
  return path.join(KIMI_HOME(), 'credentials', `${cfg.oauthKey}.json`);
}

function persistCredentials(file, cred) {
  const body = JSON.stringify(cred, null, 2);
  const tmp = `${file}.cindy-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

async function fetchJson(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function refreshCredentials(cfg, file, cred) {
  if (!cred.refresh_token) return null;
  const oauthHost = stripTrailingSlash(cfg.oauthHost || DEFAULT_OAUTH_HOST);
  const body = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: String(cred.refresh_token),
  });
  const res = await fetchJson(`${oauthHost}/api/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body,
  });
  if (!res.ok || !res.json || typeof res.json.access_token !== 'string') {
    logErr(`token refresh failed (HTTP ${res.status})`);
    return null;
  }
  const payload = res.json;
  const next = { ...cred, access_token: payload.access_token };
  if (typeof payload.refresh_token === 'string' && payload.refresh_token) {
    next.refresh_token = payload.refresh_token;
  }
  if (payload.expires_in !== undefined) {
    next.expires_in = Number(payload.expires_in);
    next.expires_at = Math.floor(Date.now() / 1000) + Number(payload.expires_in);
  }
  if (typeof payload.scope === 'string' && payload.scope) next.scope = payload.scope;
  if (typeof payload.token_type === 'string' && payload.token_type) next.token_type = payload.token_type;
  try {
    persistCredentials(file, next);
  } catch (err) {
    logErr(`could not persist refreshed token: ${err && err.message ? err.message : err}`);
  }
  return next;
}

function ratioToPercent(usedRatio) {
  const n = Number(usedRatio);
  if (!Number.isFinite(n)) return null;
  const remaining = (1 - n) * 100;
  if (!Number.isFinite(remaining)) return null;
  return Math.max(0, Math.min(100, Math.round(remaining)));
}

function parseResetTime(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Values below 1e12 are seconds, above are milliseconds.
    return value < 1e12 ? value * 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) {
    const n = Number(text);
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function quotaWindow(label, entry) {
  if (!entry || typeof entry !== 'object') return null;
  const remainingPercent = ratioToPercent(entry.used_ratio ?? entry.usedRatio);
  if (remainingPercent === null) return null;
  const window = { label, remainingPercent };
  const resetsAt = parseResetTime(entry.reset_time ?? entry.resetAt);
  if (resetsAt !== undefined) window.resetsAt = resetsAt;
  return window;
}

function boosterBalance(wallet) {
  if (!wallet || typeof wallet !== 'object') return null;
  const balance = wallet.balance;
  if (!balance || balance.type !== 'BOOSTER') return null;
  const fixed = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n / 1e6 : null;
  };
  const leftCents = fixed(balance.amountLeft ?? balance.amount);
  if (leftCents === null || leftCents <= 0) return null;
  const currency = (wallet.monthlyChargeLimit && wallet.monthlyChargeLimit.currency)
    || (wallet.monthlyUsed && wallet.monthlyUsed.currency)
    || 'USD';
  return { currency: String(currency), amount: (leftCents / 100).toFixed(2) };
}

function buildSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const usages = payload.usages && typeof payload.usages === 'object' ? payload.usages : {};
  const windows = [];
  const push = (label, entry) => {
    const win = quotaWindow(label, entry);
    if (win) windows.push(win);
  };
  push('5 小时额度', usages.limit_5h ?? usages.limit5h);
  push('7 天额度', usages.limit_7d ?? usages.limit7d);
  push('本月总额度', usages.limit_month_total ?? usages.monthTotal);
  push('本月代码额度', usages.limit_month_code ?? usages.monthCode);

  const balances = [];
  const balance = boosterBalance(payload.boosterWallet ?? payload.extraUsage);
  if (balance) balances.push(balance);

  if (windows.length === 0 && balances.length === 0) return null;
  const snapshot = { updatedAt: Date.now(), windows };
  if (balances.length > 0) snapshot.balances = balances;
  return snapshot;
}

async function readUsage() {
  const home = KIMI_HOME();
  const cfg = parseConfig(readText(path.join(home, 'config.toml')));
  const baseUrl = stripTrailingSlash(cfg.baseUrl || DEFAULT_BASE_URL);
  const file = credentialPath(cfg);
  if (!file) return null;
  let cred = readJson(file);
  if (!cred || !cred.access_token) return null;

  const expiresAt = Number(cred.expires_at);
  const expiresSoon = Number.isFinite(expiresAt) && expiresAt * 1000 < Date.now() + 60_000;
  if (expiresSoon) {
    const refreshed = await refreshCredentials(cfg, file, cred);
    if (refreshed) {
      cred = refreshed;
    } else {
      // Even an expired token can still be accepted; try it once below.
      logErr('using existing token after failed refresh');
    }
  }

  const res = await fetchJson(`${baseUrl}/usages`, {
    headers: {
      Authorization: `Bearer ${cred.access_token}`,
      Accept: 'application/json',
    },
  });
  if (res.status === 401) {
    const refreshed = await refreshCredentials(cfg, file, cred);
    if (!refreshed) return null;
    const retry = await fetchJson(`${baseUrl}/usages`, {
      headers: { Authorization: `Bearer ${refreshed.access_token}`, Accept: 'application/json' },
    });
    if (!retry.ok || !retry.json) return null;
    return buildSnapshot(retry.json);
  }
  if (!res.ok || !res.json) return null;
  return buildSnapshot(res.json);
}

module.exports = { readUsage };
