'use strict';

/*
 * ZCode engine entry for Cindy (`harnesses[].entry`).
 *
 * Cindy starts this file in raw-stdio mode, one process per task. It locates the ZCode CLI and a
 * Node runtime (zcode-launch.js), starts the bundled ACP bridge and relays ACP between Cindy and
 * the bridge:
 *   stdin          -> bridge stdin    (ACP JSON-RPC from Cindy)
 *   bridge stdout  -> stdout          (ACP JSON-RPC to Cindy)
 *   bridge stderr  -> stderr          (diagnostics, end up in the plugin log)
 *
 * On the way through, a few things are rewritten (zcode-relay.js): ZCode's mode ids become Cindy's
 * and back, the folder of a session is spelled the way this computer spells it, and Cindy's
 * briefing goes behind the user's first message. When Cindy closes stdin the bridge's stdin closes
 * and it shuts itself down; when the bridge exits this process exits with the same code; when this
 * process is asked to stop, the bridge and its ZCode backend are stopped first so nothing is left
 * running.
 *
 * Tasks whose files are on another computer (`--cindy-remote-workspace`) are refused: ZCode's own
 * file and command tools cannot be switched off reliably, and they would act on this computer.
 */

const os = require('node:os');
const { spawn } = require('node:child_process');

const launch = require('./zcode-launch');
const { createRelay } = require('./zcode-relay');

const PLUGIN_DIR = __dirname;
/** After Cindy closes stdin, how long the bridge gets to exit by itself. */
const STDIN_END_GRACE_MS = 1_200;
/** On macOS / Linux the bridge first gets a SIGTERM, then a SIGKILL. */
const SIGNAL_GRACE_MS = 1_200;
/** Cindy escalates to a hard kill 2 s after it asks the entry to stop: be gone before that. */
const STOP_DEADLINE_MS = 1_800;
/** Nobody waits longer than this for output that may still be inside the pipes. */
const FLUSH_TIMEOUT_MS = 2_000;
const NOT_FOUND_EXIT_CODE = 127;
const REMOTE_WORKSPACE_EXIT_CODE = 78;
const LOG_PREFIX = '[zcode-acp]';

function describe(error) {
  if (!error) return 'unknown error';
  return error.code ? `${error.code}: ${error.message}` : String(error.message || error);
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals[signal]) return 128 + os.constants.signals[signal];
  return 1;
}

/** Writes one line to stderr and exits once it is on its way. */
function exitAfterStderr(line, code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    process.stderr.write(`${line}\n`, finish);
  } catch {
    finish();
  }
  setTimeout(finish, 1_000).unref();
}

/* ───────────────────────── process control ───────────────────────── */

function run(resolved) {
  let child;
  try {
    child = spawn(resolved.command, resolved.args, { env: resolved.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (error) {
    exitAfterStderr(`${LOG_PREFIX} Could not start the ZCode bridge with ${resolved.command} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
    return;
  }

  const state = { zcodeIds: new Set(), optionIds: new Set(['mode']), prompted: false };
  const toAgent = createRelay('to-agent', state);
  const toCindy = createRelay('to-cindy', state);
  let childExited = false;
  let finished = false;
  let stopping = false;
  let forceTimer = null;

  const finish = (code) => {
    if (finished) return;
    finished = true;
    clearTimeout(forceTimer);
    const done = () => process.exit(code);
    const flush = () => {
      if (process.stdout.writableLength > 0) process.stdout.write('', done);
      else done();
    };
    setTimeout(done, FLUSH_TIMEOUT_MS).unref();
    // When the bridge exits by itself, Cindy gets everything it wrote first: part of it can still
    // be inside the relay. After a stop nobody is waiting for the rest any more.
    if (stopping || toCindy.readableEnded) flush();
    else toCindy.once('end', flush);
  };

  /** Asks the bridge to stop and makes sure it is gone shortly after. */
  const stop = () => {
    if (stopping || childExited) return;
    stopping = true;
    if (process.platform === 'win32') {
      // The bridge exits on its own once its stdin closes (Cindy closing ours already did that).
      forceTimer = setTimeout(() => launch.stopProcess(child), STDIN_END_GRACE_MS);
      forceTimer.unref();
    } else {
      launch.stopProcess(child, 'SIGTERM');
      forceTimer = setTimeout(() => launch.stopProcess(child, 'SIGKILL'), SIGNAL_GRACE_MS);
      forceTimer.unref();
    }
    // Inside the 2 s Cindy waits before it stops the entry itself.
    setTimeout(() => finish(0), STOP_DEADLINE_MS).unref();
  };

  child.on('error', (error) => {
    if (child.pid === undefined) {
      // Never started (missing file, not executable): there will be no exit event.
      childExited = true;
      finished = true;
      exitAfterStderr(`${LOG_PREFIX} Could not start the ZCode bridge with ${resolved.command} (${describe(error)}).`, NOT_FOUND_EXIT_CODE);
      return;
    }
    process.stderr.write(`${LOG_PREFIX} Bridge process error: ${describe(error)}\n`);
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    const status = stopping ? 0 : exitCodeFor(code, signal);
    // Let the remaining stdout bytes reach Cindy, but don't wait forever for pipes that a
    // grandchild may still hold open.
    const closeTimer = setTimeout(() => finish(status), FLUSH_TIMEOUT_MS);
    child.once('close', () => {
      clearTimeout(closeTimer);
      finish(status);
    });
  });

  toAgent.on('error', () => stop());
  toCindy.on('error', () => stop());
  child.stdin.on('error', () => {
    // EPIPE after the bridge exited; the exit handler takes care of shutting down.
  });
  process.stdin.pipe(toAgent).pipe(child.stdin);
  child.stdout.pipe(toCindy).pipe(process.stdout);
  child.stderr.pipe(process.stderr, { end: false });

  process.stdin.on('end', () => {
    // pipe() has already closed the bridge's stdin; the bridge treats that as disconnect.
    if (childExited || forceTimer) return;
    forceTimer = setTimeout(() => launch.stopProcess(child), STDIN_END_GRACE_MS);
    forceTimer.unref();
  });
  process.stdout.on('error', () => {
    // Cindy stopped reading: nobody can receive ACP output any more.
    stop();
  });

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const signal of signals) process.on(signal, () => stop());
  process.on('uncaughtException', (error) => {
    try {
      process.stderr.write(`${LOG_PREFIX} Internal error: ${describe(error)}\n`);
    } catch {
      // ignore
    }
    stop();
  });
  // Last line of defence for any exit path: never leave the bridge running.
  process.on('exit', () => {
    if (!childExited) launch.stopProcess(child, 'SIGKILL');
  });
}

function refuseUnsupportedLaunch(argv) {
  if (argv.includes('--cindy-remote-workspace')) {
    exitAfterStderr(
      `${LOG_PREFIX} This engine runs tasks on this computer only. ZCode's own file and command tools cannot be switched off for a task whose files are on another computer, so it was not started.`,
      REMOTE_WORKSPACE_EXIT_CODE,
    );
    return true;
  }
  if (argv.some((arg) => arg === '--cindy-account-dir' || arg.startsWith('--cindy-account-dir='))) {
    exitAfterStderr(`${LOG_PREFIX} The ZCode login cannot be kept in a separate account directory; the engine was not started.`, REMOTE_WORKSPACE_EXIT_CODE);
    return true;
  }
  return false;
}

if (refuseUnsupportedLaunch(process.argv.slice(2))) {
  // exited above
} else {
  const resolved = launch.resolveLaunch(PLUGIN_DIR);
  if (resolved.ok) {
    run(resolved);
  } else {
    const language = resolved.config && resolved.config.locale;
    exitAfterStderr(`${LOG_PREFIX} ${launch.message(resolved.reason, language)}`, NOT_FOUND_EXIT_CODE);
  }
}
