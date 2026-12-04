# ZCode for Cindy

用 **ZCode**（智谱 / Z.ai 的 GLM 编程智能体）运行 Cindy 任务，直接使用本机已安装并登录的 ZCode 桌面版。

安装后，Cindy 的模型选择器里会多出一个名为 **ZCode** 的执行引擎，列出你 ZCode 账号的模型和各自的思考档位。

## 使用条件

- Cindy 0.1.155 或更高版本。
- 已登录的 ZCode 桌面版（<https://zcode.z.ai>）。插件直接使用这份登录和套餐，不需要其它配置。
- Node.js 22 及以上版本是可选的：没有安装时，插件会改用 ZCode 自带的运行时。

已在 Windows 11、ZCode 4.1.2 上验证。macOS 与 Linux 的查找路径与 ZCode 桥接程序一致，但尚未实测。

## 你能得到什么

| | |
| --- | --- |
| 模型 | 已登录 ZCode 账号的模型，各自带思考档位（GLM-5.x 为 low / high / max） |
| 模式 | **Build**（修改文件前先询问）、**Edit**（接受文件修改，其余仍询问）、**Plan**，以及 Cindy 自带的「全部允许」 |
| 确认 | ZCode 的权限请求会显示在 Cindy 里；使用「全部允许」时自动同意 |
| 任务进行中 | 停止、运行中插话、切换模型与思考档位、计划视图、压缩上下文 |

模型列表在 Cindy 启动、打开模型选择器以及插件设置页里读取。读取时会短暂启动一次 ZCode 后端（几秒），不调用模型，也不发送提示词。

## 设置

打开插件设置页可以查看检测结果（ZCode 版本、使用的文件、运行时）和模型列表。

- **ZCode 路径**：留空表示自动检测。桌面版安装在非常见位置时填写，可以指向 `zcode.cjs`，也可以指向存放 `resources` 的文件夹。
- **Node.js 运行时**：留空即可。Cindy 会使用本机的 Node.js 22+，没有时改用 ZCode 自带的运行时。
- **重新检测**：重新检测一遍并重新读取模型。
- **在「模型供应商」中管理**：打开 Cindy 自己的引擎管理页。

引擎的账号、用量和显示设置在 Cindy 的 *设置 → 模型供应商* 里。

## 工作原理

Cindy 通过 ACP（Agent Client Protocol）驱动执行引擎，而 ZCode 本身没有 ACP 接口，所以插件内置了一个开源桥接程序来驱动 `zcode app-server`：

```
Cindy ──ACP（stdio）──> zcode-acp.js（引擎入口，每个任务一个进程）
                              │ 启动
                              └─> adapter/dist/zcode-acp-server.mjs（内置桥接程序）
                                       │ 驱动
                                       └─> zcode.cjs app-server --stdio（来自 ZCode 桌面版）
```

- 引擎入口负责找到 ZCode 命令行和 Node 运行时、启动桥接程序并转发 ACP。转发时只做三件事：把 ZCode 的模式名（`build`、`edit`、`plan`）换成 Cindy 的（`default`、`acceptEdits`、`plan`），再把回复换回去；把文件夹按 ZCode 应用自己的写法交给 ZCode；把 Cindy 的说明挪到任务第一条消息里你的请求之后（见下文）。
- 桥接程序在命令行面前扮演桌面版：用桌面版的登录为请求签名。登录信息由它从系统凭据库和 `~/.zcode` 读取，方式与 ZCode 命令行自身一致。插件本身不接触、也不保存凭据。
- `worker.js` 为设置页服务：检测 ZCode；读取模型时，在一个临时目录里开一个一次性的桥接会话并逐个切换模型。不发送任何提示词；探测在 ZCode 数据里留下的东西（会话索引里的一行、桥接程序为它记的别名）会再清掉。

插件安装和运行时不会下载或安装任何东西。

## 需要知道的

- 任务只在本机运行。文件在另一台电脑上的任务、分享给好友的任务会被拒绝，因为无法为这类任务可靠地关闭 ZCode 自带的文件与命令工具。
- 任务会话消耗 ZCode 套餐额度。会话保存在 ZCode 的本地数据里，所以任务也可以在 ZCode 桌面版里打开。ZCode 按文件夹列出会话：在 ZCode 里打开任务所在的文件夹，任务就在它的列表里。如果任务运行时这个文件夹已经在 ZCode 里打开着，ZCode 要到下次启动时才会重新读取它的列表，这类任务重启 ZCode 后才看得到。没有项目文件夹的任务在自己的文件夹里工作，只有在 ZCode 里打开那个文件夹才会出现。无论哪种情况，对话内容都保留在 Cindy 里。
- ZCode 按任务第一条消息的前 1,200 个字符给会话起名，而 Cindy 把自己的说明（记忆规则、插件与技能说明）放在这条消息的开头。插件在消息到达 ZCode 之前把这段说明挪到你的请求之后，所以会话是按你的请求命名的。
- ZCode 使用它自己的指令和工具。Cindy 不会把自己的系统提示词或「个性化」里的自定义提示词交给它。
- 群聊里按轮次设置的确认规则，对这个引擎不生效。

## 第三方软件

`adapter/` 里是构建时放入的副本：

- [zcode-acp-server](https://github.com/william0wang/zcode-acp)（Apache-2.0）：ACP 桥接程序，连同 `@agentclientprotocol/sdk`、`ws`、`zod` 一起打包。
- [@napi-rs/keyring](https://github.com/Brooooooklyn/keyring-node)（MIT）：桥接程序用它读取系统凭据库中的密钥。

版本号与完整许可证文本见 `THIRD-PARTY-LICENSES.txt`。更换桥接程序版本后，运行 `node build/build-adapter.mjs <build-dir>` 重新打包（说明见该文件开头的注释），并同步更新 `THIRD-PARTY-LICENSES.txt` 和 `adapter/THIRD-PARTY-NOTICES.md`。

ZCode 是 Z.ai / 智谱的产品；图标取自 ZCode 桌面版自带资源。本插件由社区制作，与 Z.ai 无关。

## 开发

插件自己的代码在 `ghost.json` 旁边的文件里：`zcode-acp.js` 是 Cindy 为每个任务启动的引擎入口，`worker.js` 为设置页服务。插件仓库里的自动化测试不需要安装 ZCode 就能运行：在仓库根目录执行 `node --test .tests/zcode-acp.test.mjs`。针对真实 ZCode 应用的运行检查仍靠手工进行。
