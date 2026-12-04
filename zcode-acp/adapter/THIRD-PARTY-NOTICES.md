# Third-party notices

This folder carries build-time copies of open-source software used by the ZCode plugin.

## zcode-acp-server 0.103.1

- Source: git+https://github.com/william0wang/zcode-acp.git
- License: Apache-2.0 (see LICENSE.zcode-acp-server)
- Role: the ACP bridge, bundled unchanged into dist/zcode-acp-server.mjs together with
  @agentclientprotocol/sdk, ws and zod. A generated wrapper (build/build-adapter.mjs) calls its
  exported main().

## @napi-rs/keyring 2.1.2

- Source: https://github.com/Brooooooklyn/keyring-node
- License: MIT (see LICENSE.keyring)
- Role: reads the Windows / macOS / Linux credential-vault key that decrypts the ZCode desktop
  login, exactly as the ZCode CLI does itself.

Bundled native bindings: keyring.win32-x64-msvc.node, keyring.darwin-arm64.node, keyring.darwin-x64.node, keyring.linux-x64-gnu.node, keyring.linux-arm64-gnu.node
