// Build-time only: turns the open-source zcode-acp-server bridge (Apache-2.0) into the files the
// plugin ships:
//   adapter/dist/zcode-acp-server.mjs      bridge + its JavaScript dependencies, one ESM file
//   adapter/vendor/@napi-rs/keyring/       keyring wrapper + native bindings (reads the ZCode login)
//   adapter/LICENSE*, THIRD-PARTY-NOTICES.md, VERSION.json
//
// The plugin never runs npm at install time; everything it needs is produced here.
//
//   node build/build-adapter.mjs <build-dir> [<plugin-dir>]
//
// <build-dir> is a scratch folder prepared with:
//   npm install --ignore-scripts --save-exact --registry=https://registry.npmjs.org zcode-acp-server@<version> esbuild zod
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const pluginDir = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.resolve(process.argv[2] || '');
const modules = path.join(buildDir, 'node_modules');
if (!fs.existsSync(path.join(modules, 'zcode-acp-server', 'package.json'))) {
  console.error('usage: node build/build-adapter.mjs <build-dir>   (build-dir/node_modules must contain zcode-acp-server, esbuild, zod)');
  process.exit(1);
}
const read = (name) => JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8'));
const bridge = read('zcode-acp-server');
const keyring = read('@napi-rs/keyring');
const outDir = path.join(pluginDir, 'adapter');
const distDir = path.join(outDir, 'dist');
const vendorDir = path.join(outDir, 'vendor', '@napi-rs', 'keyring');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(vendorDir, { recursive: true });

// 1. Bundle. The bridge's own entry only starts the server when its file is called dist/index.js
// (an entry-path heuristic), so the bundle starts from a small wrapper that calls its exported
// main() directly. `@napi-rs/keyring` stays external: it is a native addon, vendored below and
// loaded at runtime through NODE_PATH, which the launcher sets before the process starts.
const wrapperDir = path.join(buildDir, '.bridge-entry');
fs.rmSync(wrapperDir, { recursive: true, force: true });
fs.mkdirSync(wrapperDir, { recursive: true });
const wrapper = path.join(wrapperDir, 'entry.mjs');
fs.writeFileSync(wrapper, [
  `import { main } from "../node_modules/${bridge.name}/dist/index.js";`,
  'main().catch((error) => {',
  '  process.stderr.write(`[zcode-acp-server] fatal: ${error && error.stack ? error.stack : String(error)}\\n`);',
  '  process.exit(1);',
  '});',
  '',
].join('\n'));
const outfile = path.join(distDir, 'zcode-acp-server.mjs');
execFileSync(process.execPath, [
  path.join(modules, 'esbuild', 'bin', 'esbuild'),
  wrapper,
  '--bundle', '--platform=node', '--format=esm', '--target=node22',
  '--external:@napi-rs/keyring',
  '--log-level=warning',
  `--outfile=${outfile}`,
  // Bundled CommonJS code falls back to require() for Node built-ins.
  '--banner:js=' + "import { createRequire as __zcodeCreateRequire } from 'node:module';\nconst require = __zcodeCreateRequire(import.meta.url);",
], { stdio: 'inherit' });

// The bridge reads two files next to its own entry: its version and a build fingerprint.
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
  name: bridge.name,
  version: bridge.version,
  private: true,
  description: 'Build output of build/build-adapter.mjs; the bridge reads its version from here.',
  license: bridge.license,
}, null, 2) + '\n');
const fingerprint = path.join(modules, bridge.name, 'dist', 'code-fingerprint.json');
if (fs.existsSync(fingerprint)) fs.copyFileSync(fingerprint, path.join(outDir, 'code-fingerprint.json'));

// 2. Vendor the keyring JS wrapper and the native bindings for the platforms ZCode ships for.
for (const file of ['index.js', 'keytar.js', 'package.json', 'LICENSE']) {
  fs.copyFileSync(path.join(modules, '@napi-rs', 'keyring', file), path.join(vendorDir, file));
}
const platforms = {
  'win32-x64-msvc': 'win32-x64-msvc',
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64-gnu': 'linux-x64-gnu',
  'linux-arm64-gnu': 'linux-arm64-gnu',
};
const vendored = [];
const missing = [];
const scratch = path.join(buildDir, '.keyring-packs');
/** Reads one regular file out of a .tgz without shelling out to tar (GNU tar rejects `C:` paths). */
function tarMember(tarball, suffix) {
  const tar = zlib.gunzipSync(fs.readFileSync(tarball));
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // end-of-archive marker
    const text = (from, to) => header.toString('utf8', from, to).replace(/\0[\s\S]*$/, '');
    const prefix = text(345, 500);
    const name = (prefix ? `${prefix}/` : '') + text(0, 100);
    const size = parseInt(text(124, 136), 8) || 0;
    const type = header[156];
    if ((type === 0 || type === 48) && name.endsWith(suffix)) return tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}
function fetchNodeFile(packageName, name) {
  // npm refuses to install a native package built for another OS/CPU, so fetch its tarball instead.
  const dest = path.join(scratch, packageName);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const tarball = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', `@napi-rs/${packageName}@${keyring.version}`, '--registry=https://registry.npmjs.org', '--pack-destination', dest, '--silent'],
    { encoding: 'utf8', shell: process.platform === 'win32' },
  ).trim().split(/\r?\n/).pop();
  const bytes = tarMember(path.join(dest, tarball), `/${name}`);
  if (!bytes) throw new Error(`tarball carries no ${name}`);
  return bytes;
}
for (const [suffix, packageName] of Object.entries(platforms)) {
  const name = `keyring.${suffix}.node`;
  const dir = path.join(modules, '@napi-rs', `keyring-${packageName}`);
  const local = fs.existsSync(dir) && fs.readdirSync(dir).includes(name);
  try {
    const bytes = local ? fs.readFileSync(path.join(dir, name)) : fetchNodeFile(`keyring-${packageName}`, name);
    fs.writeFileSync(path.join(vendorDir, name), bytes);
    vendored.push(name);
  } catch (error) {
    missing.push(`${name} (${error && error.message ? error.message.split('\n')[0] : 'download failed'})`);
  }
}
// The wrapper's package.json lists the optional per-platform packages; they are not shipped,
// so point "files" at what is actually here.
const wrapperPackage = JSON.parse(fs.readFileSync(path.join(vendorDir, 'package.json'), 'utf8'));
wrapperPackage.optionalDependencies = {};
wrapperPackage.files = ['index.js', 'keytar.js'];
fs.writeFileSync(path.join(vendorDir, 'package.json'), JSON.stringify(wrapperPackage, null, 2) + '\n');

// 3. Notices: the bridge is Apache-2.0, keyring is MIT.
fs.writeFileSync(path.join(outDir, 'THIRD-PARTY-NOTICES.md'), `# Third-party notices

This folder carries build-time copies of open-source software used by the ZCode plugin.

## ${bridge.name} ${bridge.version}

- Source: ${bridge.repository && bridge.repository.url}
- License: ${bridge.license} (see LICENSE.${bridge.name})
- Role: the ACP bridge, bundled unchanged into dist/zcode-acp-server.mjs together with
  @agentclientprotocol/sdk, ws and zod. A generated wrapper (build/build-adapter.mjs) calls its
  exported main().

## @napi-rs/keyring ${keyring.version}

- Source: ${keyring.repository}
- License: MIT (see LICENSE.keyring)
- Role: reads the Windows / macOS / Linux credential-vault key that decrypts the ZCode desktop
  login, exactly as the ZCode CLI does itself.
`);
fs.writeFileSync(path.join(outDir, 'THIRD-PARTY-NOTICES.md'),
  fs.readFileSync(path.join(outDir, 'THIRD-PARTY-NOTICES.md'), 'utf8') + '\nBundled native bindings: ' + (vendored.join(', ') || 'none') + '\n');
fs.copyFileSync(path.join(modules, bridge.name, 'LICENSE'), path.join(outDir, `LICENSE.${bridge.name}`));
fs.copyFileSync(path.join(modules, '@napi-rs', 'keyring', 'LICENSE'), path.join(outDir, 'LICENSE.keyring'));
fs.writeFileSync(path.join(outDir, 'VERSION.json'), JSON.stringify({
  bridge: { name: bridge.name, version: bridge.version },
  keyring: { version: keyring.version },
  builtAt: new Date().toISOString(),
}, null, 2) + '\n');
console.log('bundled', bridge.name, bridge.version, '->', path.relative(pluginDir, outfile), fs.statSync(outfile).size, 'bytes');
console.log('native bindings:', vendored.join(', ') || 'none');
if (missing.length) console.log('not available in the build dir (skipped):', missing.join(', '));

// 4. Smoke test: the shipped file must answer an ACP initialize request with the vendored keyring
//    loadable (no ZCode install is contacted for this).
const probe = spawnSync(process.execPath, [outfile], {
  env: { ...process.env, NODE_PATH: path.join(outDir, 'vendor'), ZCODE_ACP_RUNTIME: 'node' },
  input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'build-check', version: '0' } } })}\n`,
  encoding: 'utf8',
  timeout: 20000,
});
const reply = (probe.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  .map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
  .find((message) => message && message.id === 1 && message.result);
if (!reply || !reply.result.agentInfo || reply.result.agentInfo.name !== bridge.name || reply.result.agentInfo.version !== bridge.version) {
  console.error('smoke test failed: the bundled bridge did not answer initialize');
  console.error((probe.stderr || '').slice(0, 2000));
  console.error((probe.stdout || '').slice(0, 2000));
  process.exit(1);
}
console.log('smoke test: initialize ->', reply.result.agentInfo.name, reply.result.agentInfo.version, '(exit', probe.status + ')');
