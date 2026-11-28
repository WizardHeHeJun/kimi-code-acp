'use strict';

/**
 * ACP engine entry for Cindy (`harnesses[].entry`).
 *
 * Cindy starts this script in raw-stdio mode (one process per task).
 * It spawns the locally installed `kimi acp` and relays ACP JSON-RPC bytes unchanged.
 */

const os = require('node:os');
const { resolveKimi, spawnKimi, killTree } = require('./resolve-kimi.cjs');

const STDIN_END_GRACE_MS = 5_000;
const SIGNAL_GRACE_MS = 1_500;
const FLUSH_TIMEOUT_MS = 2_000;
const NOT_FOUND_EXIT_CODE = 127;
const REMOTE_WORKSPACE_EXIT_CODE = 78;

function exitAfterStderr(line, code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    process.stderr.write(line + '\n', finish);
  } catch {
    finish();
  }
  setTimeout(finish, 1_000).unref();
}

function describe(error) {
  if (!error) return 'unknown error';
  return error.code ? `${error.code}: ${error.message}` : String(error.message || error);
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals[signal]) return 128 + os.constants.signals[signal];
  return 1;
}

function main() {
  if (process.argv.includes('--cindy-remote-workspace') || process.argv.includes('--cindy-guest-workspace')) {
    exitAfterStderr(
      '[kimi-code-acp] Remote/guest workspace mode is not enabled for this local Kimi Code plugin.',
      REMOTE_WORKSPACE_EXIT_CODE
    );
    return;
  }

  const kimiPath = resolveKimi();
  if (!kimiPath) {
    exitAfterStderr(
      '[kimi-code-acp] Could not find Kimi Code CLI (kimi). Install Kimi Code first or set KIMI_CLI_PATH.',
      NOT_FOUND_EXIT_CODE
    );
    return;
  }

  let child;
  try {
    child = spawnKimi(kimiPath, ['acp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    exitAfterStderr(
      `[kimi-code-acp] Could not start Kimi Code CLI at ${kimiPath} (${describe(error)}).`,
      NOT_FOUND_EXIT_CODE
    );
    return;
  }

  let childExited = false;
  let finished = false;
  let stopCode = null;
  let forceTimer = null;

  const finish = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(forceTimer);
    try { process.stdin.unpipe(child.stdin); } catch {}
    const done = () => process.exit(code);
    if (process.stdout.writableLength > 0) {
      process.stdout.once('drain', done);
      setTimeout(done, FLUSH_TIMEOUT_MS).unref();
    } else {
      done();
    }
  };

  const terminate = () => {
    if (childExited) return;
    if (process.platform === 'win32') {
      killTree(child);
      return;
    }
    killTree(child, 'SIGTERM');
    setTimeout(() => {
      if (!childExited) killTree(child, 'SIGKILL');
    }, SIGNAL_GRACE_MS).unref();
  };

  const stop = (signal) => {
    if (stopCode !== null) return;
    stopCode = 128 + (os.constants.signals[signal] || os.constants.signals.SIGTERM);
    terminate();
    setTimeout(() => finish(stopCode), SIGNAL_GRACE_MS + 300).unref();
  };

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const sig of signals) process.on(sig, () => stop(sig));
  process.on('disconnect', () => stop('SIGTERM'));

  child.on('error', (error) => {
    if (child.pid === undefined) {
      childExited = true;
      finished = true;
      exitAfterStderr(
        `[kimi-code-acp] Could not start Kimi Code CLI at ${kimiPath} (${describe(error)}).`,
        NOT_FOUND_EXIT_CODE
      );
      return;
    }
    process.stderr.write(`[kimi-code-acp] Kimi Code process error: ${describe(error)}\n`);
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    const status = stopCode !== null ? stopCode : exitCodeFor(code, signal);
    setTimeout(() => finish(status), 100).unref();
  });

  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  process.stdin.pipe(child.stdin);

  child.stdin.on('error', () => {});
  process.stdout.on('error', () => stop('SIGTERM'));

  process.stdin.on('end', () => {
    try { child.stdin.end(); } catch {}
    forceTimer = setTimeout(terminate, STDIN_END_GRACE_MS);
    forceTimer.unref();
  });
}

main();
