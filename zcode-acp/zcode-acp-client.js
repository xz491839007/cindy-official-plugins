'use strict';

/*
 * Minimal ACP client over a child process's stdio. worker.js uses it to ask the bundled bridge
 * which models and modes it offers; nothing here sends a prompt, so no model is ever called.
 */

const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { stopProcess } = require('./zcode-launch');

/** The same client capabilities Cindy declares, so the bridge answers as it would to Cindy. */
const CLIENT_CAPABILITIES = Object.freeze({
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  subagents: {},
  elicitation: { form: {} },
});

/** How long a stopped bridge gets to exit by itself before it is killed. */
const CLOSE_GRACE_MS = 3_000;

class AcpError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'AcpError';
    this.code = info.code;
    this.data = info.data;
    this.method = info.method;
  }
}

class AcpClient {
  /**
   * @param child a just-spawned process whose stdin/stdout carry newline-delimited ACP JSON-RPC
   * @param clientInfo `{ name, version }` sent in `initialize`
   */
  constructor(child, clientInfo) {
    this.child = child;
    this.clientInfo = clientInfo;
    this.pending = new Map();
    this.waiters = new Set();
    this.notifications = [];
    /** Methods the bridge asked this client about; a probe answers none of them. */
    this.agentRequests = [];
    this.exitInfo = null;
    this.stderr = '';
    this.closing = false;
    this.nextId = 1;
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) this.receive(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8000);
    });
    child.on('error', (error) => this.fail(error));
    child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      this.fail(new AcpError(`bridge exited (code ${code}${signal ? `, signal ${signal}` : ''})`));
    });
  }

  /** Starts the bridge and wraps it. `options.cwd` is the folder the probe session belongs to. */
  static start(command, args, options, clientInfo) {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return new AcpClient(child, clientInfo);
  }

  send(message) {
    if (this.closing || this.exitInfo || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // not protocol traffic (a stray log line on stdout)
    }
    if (!message || typeof message !== 'object') return;
    const isReply = message.result !== undefined || message.error !== undefined;
    if (isReply && this.pending.has(message.id)) {
      const settle = this.pending.get(message.id);
      this.pending.delete(message.id);
      settle(message);
      return;
    }
    if (message.id !== undefined && typeof message.method === 'string') {
      // A request from the bridge (a permission prompt, a question). A discovery probe runs no
      // turn, so there is nothing to approve: answer that this client cannot handle it.
      this.agentRequests.push(message.method);
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found by the discovery client (${message.method})` } });
      return;
    }
    if (typeof message.method === 'string') {
      this.notifications.push(message);
      for (const waiter of [...this.waiters]) waiter(message);
    }
  }

  fail(error) {
    for (const settle of this.pending.values()) settle({ __failed: error });
    this.pending.clear();
    for (const waiter of [...this.waiters]) waiter(null, error);
  }

  /** Resolves with the `result` of the reply; rejects with AcpError on an error reply, timeout or exit. */
  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpError(`${method} timed out after ${timeoutMs} ms`, { method, code: 'timeout' }));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.__failed) {
          reject(new AcpError(`${method} failed: ${message.__failed.message}`, { method, code: 'exited' }));
        } else if (message.error) {
          const detail = message.error.data && typeof message.error.data === 'object' && message.error.data.details;
          reject(new AcpError(detail || message.error.message || `${method} failed`, { method, code: message.error.code, data: message.error.data }));
        } else {
          resolve(message.result);
        }
      });
      this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** ACP handshake. Resolves with the `initialize` result. */
  initialize(timeoutMs = 30_000) {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: this.clientInfo,
    }, timeoutMs);
  }

  /** The first notification — already seen or later — that satisfies `predicate`. */
  waitFor(predicate, timeoutMs) {
    const seen = this.notifications.find(predicate);
    if (seen) return Promise.resolve(seen);
    if (this.exitInfo) return Promise.reject(new AcpError(`stopped waiting: bridge exited (code ${this.exitInfo.code})`, { code: 'exited' }));
    return new Promise((resolve, reject) => {
      const waiter = (message, error) => {
        if (error || (message && predicate(message))) {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          if (error) reject(new AcpError(`stopped waiting: ${error.message}`, { code: 'exited' }));
          else resolve(message);
        }
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new AcpError(`no matching notification within ${timeoutMs} ms`, { code: 'timeout' }));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  /** Closes the bridge's stdin, lets it exit by itself, then makes sure it is gone. */
  async close() {
    if (this.closing) return this.exited;
    this.closing = true;
    this.fail(new AcpError('client closed'));
    this.exited = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.exitInfo);
      };
      const timer = setTimeout(() => {
        stopProcess(this.child, 'SIGKILL');
        setTimeout(done, 500).unref();
      }, CLOSE_GRACE_MS);
      timer.unref();
      this.child.once('exit', done);
      if (this.exitInfo) done();
      else {
        try {
          this.child.stdin.end();
        } catch {
          // the exit handler above still runs
        }
      }
    });
    return this.exited;
  }
}

module.exports = { AcpClient, AcpError };
