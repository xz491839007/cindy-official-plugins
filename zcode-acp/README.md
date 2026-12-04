# ZCode for Cindy

Runs Cindy tasks with **ZCode**, Z.ai's GLM coding agent, using the ZCode desktop app that is installed and signed in on this computer.

Once installed, Cindy lists a new engine named **ZCode** in its model picker, with the models of your ZCode account and their reasoning levels.

## Requirements

- Cindy 0.1.155 or later.
- The ZCode desktop app (<https://zcode.z.ai>), signed in. The plugin uses this login and its plan; nothing else has to be configured.
- Node.js 22 or later is optional. When it is not installed, the plugin runs everything on the runtime built into the ZCode app.

Verified on Windows 11 with ZCode 4.1.2. The macOS and Linux paths look in the same places as the ZCode bridge does but have not been tested.

## What you get

| | |
| --- | --- |
| Models | The models of the signed-in ZCode account, each with its reasoning levels (for GLM-5.x: low / high / max) |
| Modes | **Build** (asks before it changes files), **Edit** (accepts file edits, asks for the rest), **Plan**, plus Cindy's own Full access |
| Confirmations | ZCode's permission prompts appear in Cindy; with Full access they are approved automatically |
| During a task | Stop, interject while ZCode is working, switch model and reasoning level, plan view, compaction |

The list of models is read when Cindy starts, when you open the model picker, and from the plugin settings. Reading it starts ZCode's backend once for a few seconds; no model is called and no prompt is sent.

## Settings

Open the plugin's settings page to see what was detected (ZCode version, the file used, the runtime) and the models.

- **ZCode path**: leave empty for automatic detection. Set it when the desktop app is installed somewhere unusual. You can point at `zcode.cjs` or at the folder that holds `resources`.
- **Node.js runtime**: leave empty. Cindy then uses a Node.js 22+ from this computer, or the runtime built into the ZCode app.
- **Check again** re-runs the detection and reads the models again.
- **Manage in Model Providers** opens Cindy's own page for the engine.

Account, usage and display settings of the engine live in Cindy's *Settings → Model Providers*.

## How it works

Cindy talks ACP (Agent Client Protocol) to engines. ZCode has no ACP interface of its own, so the plugin ships an open-source bridge that drives `zcode app-server`:

```
Cindy ──ACP over stdio──> zcode-acp.js (engine entry, one per task)
                              │ starts
                              └─> adapter/dist/zcode-acp-server.mjs (bridge, bundled)
                                       │ drives
                                       └─> zcode.cjs app-server --stdio (from the ZCode desktop app)
```

- The entry finds the ZCode CLI and a Node runtime, starts the bridge and relays ACP. On the way through it renames ZCode's mode ids (`build`, `edit`, `plan`) to Cindy's (`default`, `acceptEdits`, `plan`) and back. It also hands ZCode the folder spelled the way the ZCode app spells it, and moves Cindy's briefing behind your request in the first message of a task (see below).
- The bridge plays the part of the desktop app for the CLI: it signs its requests with the desktop login, which it reads from the operating system's credential vault and `~/.zcode` exactly as the ZCode CLI does. The plugin itself never sees or stores credentials.
- `worker.js` answers the settings page: it detects ZCode and, to list the models, opens a throw-away bridge session in a scratch folder and switches it through the models. No prompt is sent, and what the probe leaves in ZCode's data (a row in its session index, the bridge's alias for the session) is removed again.

Nothing is downloaded or installed when the plugin is installed or runs.

## Good to know

- Tasks run on this computer only. Tasks whose files are on another computer, or shared tasks, are refused, because ZCode's own file and command tools cannot be switched off for them.
- Task sessions use the plan's quota. They are saved in ZCode's local data, so a task can also be opened in the ZCode desktop app. ZCode lists sessions per folder: open the task's folder in ZCode and the task is in its list. A folder that was already open in ZCode while the task ran gets its list read again only when ZCode starts, so restart ZCode to see such a task. A task without a project folder works in a folder of its own, so it shows up in ZCode only when that folder is opened there. The conversation is kept in Cindy either way.
- ZCode names a session after the first 1,200 characters of the task's first message, and Cindy puts its own briefing (memory rules, plugin and skill notes) at the front of that message. The plugin moves that briefing behind your request before the message reaches ZCode, so the session is named after your request.
- ZCode works with its own instructions and tools. Cindy does not hand it its system prompt or the custom instructions from *Personalization*.
- In group chats, the per-turn confirmation rules of chat channels are not available for this engine.

## Third-party software

`adapter/` carries build-time copies of:

- [zcode-acp-server](https://github.com/william0wang/zcode-acp) (Apache-2.0), the ACP bridge, bundled with `@agentclientprotocol/sdk`, `ws` and `zod`.
- [@napi-rs/keyring](https://github.com/Brooooooklyn/keyring-node) (MIT), used by the bridge to read the credential-vault key.

Versions and complete license texts are in `THIRD-PARTY-LICENSES.txt`. To rebuild the bundle after changing the bridge version, run `node build/build-adapter.mjs <build-dir>` (see the comment at the top of that file), then update `THIRD-PARTY-LICENSES.txt` and `adapter/THIRD-PARTY-NOTICES.md` to match.

ZCode is a product of Z.ai / Zhipu; the icon is the one shipped with the ZCode desktop app. This plugin is not made or supported by Z.ai.

## Development

The plugin's own code is in the files next to `ghost.json`: `zcode-acp.js` is the engine entry Cindy starts for each task, `worker.js` answers the settings page. The automated tests of the plugin repository cover them without ZCode installed: `node --test .tests/zcode-acp.test.mjs` from the repository root. A run against the real ZCode app remains a manual check.
