// Run: node --test .tests/zcode-acp/acp-client.test.mjs
//
// Why: to read the models, worker.js talks ACP to the bundled bridge over its stdio
// (zcode-acp-client.js). The bridge is another program: it may answer late, answer with an error,
// ask the client something, write to stderr, or die. None of that may leave the worker waiting for
// good or failing without a reason. The bridge here is the stub (stub-bridge.mjs); no ZCode is
// started and no prompt is sent.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, sandbox, sandboxEnv, sleep, stubBridge } from './helpers.mjs';

const { AcpClient, AcpError } = load('zcode-acp-client.js');
const CLIENT_INFO = { name: 'cindy-zcode-acp', version: '0.0.0' };

/** A client over a just-started bridge; the bridge is made to leave when the test is over. */
function start(t, env = {}) {
  const box = sandbox(t);
  const base = sandboxEnv(box);
  const log = path.join(box.dir, 'bridge.log');
  const client = AcpClient.start(process.execPath, [stubBridge(box)], { cwd: box.dir, env: { ...base, STUB_BRIDGE_LOG: log, ...env } }, CLIENT_INFO);
  box.onRemoval(() => client.close());
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { client, box, base, log, lines };
}

const until = async (read, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read()) return true;
    await sleep(25);
  }
  return read();
};

describe('talking to the bridge', () => {
  test('a request is answered with the result, and the handshake says who is asking', async (t) => {
    const { client, lines } = start(t);
    const hello = await client.initialize();
    assert.equal(hello.agentInfo.name, 'stub-bridge');
    assert.equal(hello.protocolVersion, 1);
    const handshake = lines().find((entry) => entry.method === 'initialize');
    assert.deepEqual(handshake.params, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, subagents: {}, elicitation: { form: {} } },
      clientInfo: CLIENT_INFO,
    });
    const created = await client.request('session/new', { cwd: 'somewhere', mcpServers: [] });
    assert.equal(created.sessionId, 'stub-session-1');
    assert.deepEqual(await client.request('test/echo', { nested: { list: [1, '两个'] } }), { params: { nested: { list: [1, '两个'] } } });
    assert.equal(client.exitInfo, null);
    assert.deepEqual(client.agentRequests, []);
  });

  test('notifications are kept, and the one that matters can be awaited', async (t) => {
    const { client } = start(t);
    const note = (text) => client.request('test/notify', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    await note('one');
    await note('two');
    const seen = await client.waitFor((message) => message.params.update.content.text === 'one');
    assert.equal(seen.params.update.content.text, 'one');
    assert.equal(client.notifications.length, 2);
    const later = client.waitFor((message) => message.params.update.content.text === 'three', 10_000);
    await note('three');
    assert.equal((await later).params.update.content.text, 'three');
  });

  test('a request of the bridge is declined with an error, never left open', async (t) => {
    const { client, lines } = start(t);
    await client.initialize();
    // The bridge asks for a permission, as ZCode does before it changes a file. A model listing
    // runs no turn, so there is nothing to approve on the client's side.
    const result = await client.request('test/ask-client', {});
    assert.equal(result.answer.error.code, -32601);
    assert.match(result.answer.error.message, /session\/request_permission/);
    assert.equal(result.answer.result, undefined, 'nothing was approved');
    assert.deepEqual(client.agentRequests, ['session/request_permission']);
    assert.equal(lines().filter((entry) => entry.clientAnswer).length, 1);
  });

  test('an error reply becomes an error that says what the bridge said', async (t) => {
    const { client } = start(t);
    await client.initialize();
    await assert.rejects(client.request('test/fail'), (error) => error instanceof AcpError
      && error.message === 'The stub refused on purpose.'
      && error.code === -32000
      && error.data.details === 'The stub refused on purpose.'
      && error.method === 'test/fail');
    await assert.rejects(client.request('test/unknown'), (error) => error instanceof AcpError && error.code === -32601 && error.method === 'test/unknown');
    // The client is still usable.
    assert.deepEqual(await client.request('test/echo', { a: 1 }), { params: { a: 1 } });
  });

  test('a reply that does not come in time is reported, and later requests still work', async (t) => {
    const { client } = start(t);
    await client.initialize();
    await assert.rejects(client.request('test/hang', {}, 400), (error) => error.code === 'timeout' && error.method === 'test/hang' && /timed out after 400 ms/.test(error.message));
    assert.deepEqual(await client.request('test/echo', { a: 1 }), { params: { a: 1 } });
  });

  test('the bridge\'s stderr is kept for the report of a failure', async (t) => {
    const { client } = start(t);
    await client.initialize();
    await client.request('test/stderr', { text: 'stub: something went wrong in the backend\n' });
    assert.equal(await until(() => client.stderr.includes('something went wrong in the backend')), true);
  });
});

describe('the bridge going away', () => {
  test('closing the client ends the bridge and fails what was still open', async (t) => {
    const { client, lines } = start(t);
    await client.initialize();
    const open = client.request('test/hang');
    const refused = assert.rejects(open, (error) => error.code === 'exited'); // expected from here on, before it happens
    const exited = await client.close();
    assert.deepEqual(exited, { code: 0, signal: null });
    await refused;
    assert.equal(await client.close(), exited, 'closing twice waits for the same end');
    assert.equal(client.send({ jsonrpc: '2.0', id: 99, method: 'test/echo' }), false, 'nothing is sent to a closed bridge');
    assert.equal(lines().some((entry) => entry.closed), true, 'the bridge saw its input close and left by itself');
    // Nothing more will come from the bridge: waiting for a notification does not wait then.
    const waitingAt = Date.now();
    await assert.rejects(client.waitFor(() => true, 30_000), (error) => error.code === 'exited');
    assert.ok(Date.now() - waitingAt < 5_000, 'it fails at once, not after the time limit');
  });

  test('a bridge that dies at once fails the handshake with its exit code', async (t) => {
    const box = sandbox(t);
    const client = AcpClient.start(process.execPath, ['-e', 'process.exit(7)'], { cwd: box.dir, env: sandboxEnv(box) }, CLIENT_INFO);
    box.onRemoval(() => client.close());
    await assert.rejects(client.initialize(), (error) => error instanceof AcpError && error.code === 'exited' && /code 7/.test(error.message));
    assert.deepEqual(client.exitInfo, { code: 7, signal: null });
  });

  test('a bridge that ignores a closed input is made to leave', { timeout: 20_000 }, async (t) => {
    const box = sandbox(t);
    const client = AcpClient.start(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'], { cwd: box.dir, env: sandboxEnv(box) }, CLIENT_INFO);
    box.onRemoval(() => client.close());
    const started = Date.now();
    const exited = await client.close();
    assert.equal(typeof exited.code === 'number' || typeof exited.signal === 'string', true);
    assert.ok(Date.now() - started < 12_000, 'it is not waited for forever');
  });

  test('a bridge that cannot be started at all is reported by its exit', async (t) => {
    const box = sandbox(t);
    const client = AcpClient.start(process.execPath, [path.join(box.dir, 'not-there.mjs')], { cwd: box.dir, env: sandboxEnv(box) }, CLIENT_INFO);
    box.onRemoval(() => client.close());
    await assert.rejects(client.initialize(), (error) => error.code === 'exited');
  });
});
