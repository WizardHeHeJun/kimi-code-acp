'use strict';

/**
 * JSON-RPC stdio worker for kimi-code-acp.
 * Detects local Kimi Code CLI, version, models, thinking levels, and permission modes.
 */

const os = require('node:os');
const readline = require('node:readline');
const { execFileSync } = require('node:child_process');
const { resolveKimi, spawnKimi, killTree } = require('./resolve-kimi.cjs');
const { readUsage } = require('./usage.cjs');

const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_MODES = new Set(['default', 'acceptEdits', 'auto', 'plan']);
const USAGE_TTL_MS = 30_000;

let usageCache = { at: 0, value: null };

async function usageSnapshot() {
  const now = Date.now();
  if (usageCache.at > 0 && now - usageCache.at < USAGE_TTL_MS) return usageCache.value;
  let value = null;
  try {
    value = await readUsage();
  } catch (err) {
    process.stderr.write(`[kimi-usage] ${err && err.message ? err.message : err}\n`);
    value = null;
  }
  usageCache = { at: Date.now(), value };
  return value;
}

function reply(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function readCliVersion(kimiPath) {
  try {
    const out = execFileSync(kimiPath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const trimmed = String(out || '').trim();
    const match = trimmed.match(/\d+\.\d+\.\d+[^\s]*/);
    return match ? match[0] : trimmed.slice(0, 64) || null;
  } catch {
    return null;
  }
}

function mapModeId(rawId) {
  if (rawId === 'accept-edits') return 'acceptEdits';
  if (VALID_MODES.has(rawId)) return rawId;
  return null;
}

function probeAcp(kimiPath) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      resolve(result);
    };

    let child;
    try {
      child = spawnKimi(kimiPath, ['acp'], {
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) });
      return;
    }

    let step = 'waiting-init';
    const timer = setTimeout(() => {
      const detail = stderr.trim() ? ` stderr=${stderr.trim().slice(0, 140)}` : '';
      done({ ok: false, error: `Timed out probing Kimi Code ACP (${step}).${detail}` });
    }, 25000);

    let buf = '';
    let stderr = '';
    let initResult = null;

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.on('error', (err) => {
      done({ ok: false, error: String(err && err.message ? err.message : err) });
    });

    child.on('exit', (code) => {
      if (!settled) {
        done({ ok: false, error: stderr.trim() || `Kimi Code exited with code ${code}` });
      }
    });

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            done({ ok: false, error: msg.error.message || 'ACP initialize failed' });
            return;
          }
          initResult = msg.result || {};
          step = 'waiting-session';
          try {
            child.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: os.tmpdir(), mcpServers: [] },
            }) + '\n');
          } catch (err) {
            done({ ok: false, error: String(err) });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            done({
              ok: true,
              version: initResult?.agentInfo?.version || null,
              models: [],
              modes: [],
              defaultMode: null,
              warning: msg.error.message || 'session/new probe returned an error',
            });
            return;
          }
          const sessionRes = msg.result || {};
          const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions : [];
          const modelOpt = configOptions.find((c) => c.category === 'model' || c.id === 'model');
          const thoughtOpt = configOptions.find((c) => c.category === 'thought_level' || c.id === 'thinking' || c.id === 'thought_level');
          const modeOpt = configOptions.find((c) => c.category === 'mode' || c.id === 'mode');

          const efforts = [];
          if (thoughtOpt && Array.isArray(thoughtOpt.options)) {
            for (const o of thoughtOpt.options) {
              const val = String(o.value || '');
              if (VALID_EFFORTS.has(val) && !efforts.includes(val)) {
                efforts.push(val);
              }
            }
          }
          const defaultEffort = thoughtOpt && VALID_EFFORTS.has(String(thoughtOpt.currentValue || ''))
            ? String(thoughtOpt.currentValue)
            : undefined;

          const models = [];
          const seenModelIds = new Set();
          if (modelOpt && Array.isArray(modelOpt.options)) {
            for (const o of modelOpt.options) {
              const id = String(o.value || '').trim();
              if (!id || seenModelIds.has(id) || id.length > 256) continue;
              seenModelIds.add(id);
              const entry = {
                id,
                name: String(o.name || id).slice(0, 200),
              };
              if (o.description) entry.description = String(o.description).slice(0, 200);
              if (efforts.length > 0) entry.efforts = efforts;
              if (defaultEffort) entry.defaultEffort = defaultEffort;
              models.push(entry);
            }
          }

          const modes = [];
          if (modeOpt && Array.isArray(modeOpt.options)) {
            for (const o of modeOpt.options) {
              const mapped = mapModeId(String(o.value || ''));
              if (mapped && !modes.includes(mapped)) modes.push(mapped);
            }
          }
          const defaultMode = modeOpt ? mapModeId(String(modeOpt.currentValue || '')) : null;

          done({
            ok: true,
            version: initResult?.agentInfo?.version || null,
            models: models.slice(0, 200),
            modes,
            defaultMode,
          });
        }
      }
    });

    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'cindy-kimi-code-acp', version: '0.1.0' },
        },
      }) + '\n');
    } catch (err) {
      done({ ok: false, error: String(err) });
    }
  });
}

async function detect() {
  const kimiPath = resolveKimi();
  if (!kimiPath) {
    return {
      available: false,
      reason: 'not-installed',
      message: 'Kimi Code CLI (kimi) not found on this computer. Install Kimi Code first.',
      path: null,
      version: null,
      models: [],
      modes: [],
      defaultMode: null,
    };
  }

  const cliVersion = readCliVersion(kimiPath);
  const probe = await probeAcp(kimiPath);
  if (!probe.ok) {
    return {
      available: false,
      reason: 'probe-failed',
      message: (probe.error || 'Could not start kimi acp.').slice(0, 200),
      path: kimiPath,
      version: cliVersion,
      models: [],
      modes: [],
      defaultMode: null,
    };
  }

  return {
    available: true,
    reason: null,
    message: null,
    path: kimiPath,
    version: (probe.version || cliVersion || '').slice(0, 64) || null,
    models: probe.models || [],
    modes: probe.modes || [],
    defaultMode: probe.defaultMode || null,
  };
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  try {
    if (req.method === 'detect') {
      const result = await detect();
      reply({ jsonrpc: '2.0', id, result });
      return;
    }
    if (req.method === 'usage') {
      const result = await usageSnapshot();
      reply({ jsonrpc: '2.0', id, result: result || null });
      return;
    }
    reply({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err && err.message ? err.message : err) },
    });
  }
});
