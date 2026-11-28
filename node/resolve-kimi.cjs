'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function candidatePaths() {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const list = [];

  if (process.env.KIMI_CLI_PATH && process.env.KIMI_CLI_PATH.trim()) {
    list.push(process.env.KIMI_CLI_PATH.trim());
  }

  if (isWin) {
    list.push(path.join(home, '.kimi-code', 'bin', 'kimi.exe'));
    list.push(path.join(home, '.local', 'bin', 'kimi.exe'));
    if (process.env.LOCALAPPDATA) {
      list.push(path.join(process.env.LOCALAPPDATA, 'kimi-code', 'bin', 'kimi.exe'));
    }
  } else {
    list.push(path.join(home, '.kimi-code', 'bin', 'kimi'));
    list.push(path.join(home, '.local', 'bin', 'kimi'));
    list.push('/opt/homebrew/bin/kimi');
    list.push('/usr/local/bin/kimi');
  }

  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const names = isWin ? ['kimi.exe'] : ['kimi'];
  for (const dir of dirs) {
    for (const name of names) {
      list.push(path.join(dir, name));
    }
  }

  return [...new Set(list)];
}

function resolveKimi() {
  for (const candidate of candidatePaths()) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function cleanChildEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'NODE_OPTIONS' ||
      upper === 'ELECTRON_RUN_AS_NODE' ||
      upper === 'NODE_CHANNEL_FD' ||
      upper === 'NODE_CHANNEL_SERIALIZATION_MODE' ||
      upper === 'NODE_UNIQUE_ID' ||
      upper === 'CINDY_NODE_BOOTSTRAP'
    ) {
      delete env[key];
    }
  }
  return env;
}

function spawnKimi(kimiPath, args, options = {}) {
  return spawn(kimiPath, args, {
    windowsHide: true,
    env: cleanChildEnv(),
    ...options,
  });
}

function killTree(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      try { child.kill(); } catch {}
    }
    return;
  }
  try {
    child.kill(signal);
  } catch {}
}

module.exports = {
  resolveKimi,
  spawnKimi,
  killTree,
};
