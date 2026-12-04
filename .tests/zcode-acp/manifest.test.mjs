// Run: node --test .tests/zcode-acp/manifest.test.mjs
//
// Why: the manifest wires the plugin to Cindy — which file is started for a task, which answers
// the settings page, what Cindy may show of it in each language — and the adapter folder carries
// programs from elsewhere: the ACP bridge and the credential-vault binding. These tests pin down
// what the rest relies on: the files named are there, the engine entry is one of the plugin's
// Node scripts, the bundled bridge is the version the notices name, and nothing that is not
// meant to ship lies around in the folder. The repository's own gates check the manifest shape.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root } from './helpers.mjs';

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const manifest = json('ghost.json');

describe('the manifest', () => {
  test('names files that are in the plugin, by a plain relative path', () => {
    const named = [
      manifest.entry, manifest.settingsHtml, manifest.icon, manifest.node.entry, ...manifest.node.entries,
      ...manifest.harnesses.map((harness) => harness.entry), ...Object.values(manifest.locales), ...Object.values(manifest.readme ?? {}),
    ];
    for (const file of named) {
      assert.equal(path.isAbsolute(file), false, file);
      assert.equal(file.includes('\\'), false, file);
      assert.equal(file.split('/').includes('..'), false, file);
      assert.equal(fs.statSync(path.join(root, file)).isFile(), true, file);
    }
  });

  test('starts the engine with a Node script of the plugin, over stdio, for each task', () => {
    assert.equal(manifest.schemaVersion, 3);
    assert.equal(manifest.id, 'zcode-acp');
    assert.equal(path.basename(root), manifest.id);
    assert.equal(manifest.node.protocol, 'json-rpc-stdio');
    assert.equal(manifest.node.entry, 'worker.js', 'the settings page talks to the worker');
    assert.equal(manifest.harnesses.length, 1);
    const harness = manifest.harnesses[0];
    assert.equal(harness.protocol, 'acp');
    assert.equal(harness.entry, 'zcode-acp.js');
    assert.equal(manifest.node.entries.includes(harness.entry), true, 'Cindy starts the engine entry as a Node script of the plugin');
    assert.equal(harness.id, 'zcode');
    assert.equal(typeof manifest.author, 'string');
    assert.ok(manifest.author.trim().length > 0, 'the author is named');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.match(manifest.minCindyVersion, /^\d+\.\d+\.\d+$/);
  });

  test('says the same things in the four languages of the plugin repository', () => {
    assert.deepEqual(Object.keys(manifest.locales).sort(), ['en', 'ja', 'ko', 'zh-CN']);
    const keys = Object.keys(json(manifest.locales.en)).sort();
    assert.deepEqual(keys, ['description', 'name', 'whenToUse']);
    for (const [language, file] of Object.entries(manifest.locales)) {
      const locale = json(file);
      assert.deepEqual(Object.keys(locale).sort(), keys, language);
      assert.equal(locale.name, manifest.name, `${language}: the product's name is not translated`);
      for (const key of keys) assert.ok(typeof locale[key] === 'string' && locale[key].trim().length > 0, `${language}.${key}`);
      for (const key of ['description', 'whenToUse']) assert.ok(locale[key].length <= 300, `${language}.${key}`);
    }
    assert.deepEqual(Object.keys(manifest.harnesses[0].locales), ['zh-CN']);
    assert.deepEqual(Object.keys(manifest.harnesses[0].locales['zh-CN']).sort(), ['description', 'name']);
    for (const [language, file] of Object.entries(manifest.readme)) assert.equal(path.extname(file), '.md', language);
  });
});

describe('what the plugin folder holds', () => {
  test('nothing that is not meant to ship', () => {
    const stray = [];
    const walk = (dir, relative) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) stray.push(name);
        else if (entry.isDirectory()) {
          if (['node_modules', '.git'].includes(entry.name)) stray.push(name);
          else walk(path.join(dir, entry.name), name);
        } else if (/\.(?:cindy|tmp|log|orig|rej)$/.test(entry.name)) stray.push(name);
      }
    };
    walk(root, '');
    assert.deepEqual(stray, []);
    assert.equal(fs.existsSync(path.join(root, 'package.json')), false, 'a package.json here would make the repository install dependencies; the plugin has none');
  });

  test('no weak randomness and no language of the browser in the plugin\'s own code', () => {
    const own = fs.readdirSync(root).filter((name) => /\.(?:js|html)$/.test(name));
    assert.ok(own.length >= 8);
    for (const name of own) {
      const source = read(name);
      assert.doesNotMatch(source, /Math\.random/, name);
      assert.doesNotMatch(source, /navigator\.(?:language|languages)/, name);
    }
  });
});

describe('the bundled bridge', () => {
  test('is the version the notices name', () => {
    const adapter = path.join(root, 'adapter');
    const version = json('adapter/VERSION.json');
    assert.match(version.bridge.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(version.bridge, { name: 'zcode-acp-server', version: version.bridge.version });
    assert.equal(json('adapter/package.json').version, version.bridge.version);
    const keyring = json('adapter/vendor/@napi-rs/keyring/package.json').version;
    assert.equal(version.keyring.version, keyring);
    for (const file of ['THIRD-PARTY-LICENSES.txt', 'adapter/THIRD-PARTY-NOTICES.md']) {
      const text = read(file);
      assert.ok(text.includes(`zcode-acp-server ${version.bridge.version}`), `${file}: the version of the bridge`);
      assert.ok(text.includes(`@napi-rs/keyring ${keyring}`), `${file}: the version of the keyring`);
    }
    for (const file of ['LICENSE.keyring', 'LICENSE.zcode-acp-server', 'vendor/@napi-rs/keyring/LICENSE']) {
      assert.ok(fs.statSync(path.join(adapter, file)).size > 500, file);
    }
    // The fingerprint of the bridge's sources, as its own package ships it.
    assert.match(read('adapter/code-fingerprint.json'), /"fingerprint": "[0-9a-f]{64}"/);
  });

  test('is one file, with a native binding for every platform the ZCode app ships for', () => {
    const adapter = path.join(root, 'adapter');
    assert.deepEqual(fs.readdirSync(path.join(adapter, 'dist')), ['zcode-acp-server.mjs']);
    assert.ok(fs.statSync(path.join(adapter, 'dist', 'zcode-acp-server.mjs')).size > 100_000);
    const keyring = fs.readdirSync(path.join(adapter, 'vendor', '@napi-rs', 'keyring')).sort();
    assert.deepEqual(keyring, [
      'LICENSE',
      'index.js',
      'keyring.darwin-arm64.node',
      'keyring.darwin-x64.node',
      'keyring.linux-arm64-gnu.node',
      'keyring.linux-x64-gnu.node',
      'keyring.win32-x64-msvc.node',
      'keytar.js',
      'package.json',
    ]);
  });
});
