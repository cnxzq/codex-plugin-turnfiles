# Turn Files · Codex 文件变更

Turn Files 记录 Codex 每个回合新增、修改和删除的文件。你可以在本地网页预览正在进行的回合、查看历史和逐文件 diff。网页关着时，已启用的工作区仍会记录。Codex 和其他 agent 也可以通过本地 MCP 查询这些记录。

**npm 包** [codex-plugin-turnfiles](https://www.npmjs.com/package/codex-plugin-turnfiles)

## 环境要求

需要 **Node.js 22.13+、Git 和支持插件与 hook 的 Codex CLI**。Node.js 可以装在用户目录，也可以由版本管理器提供。启动网页的终端和 Codex 执行 hook 的环境都需要能找到 `node` 和 `git`。

如果 Codex 的本地终端已经能运行 `node --version` 和 `git --version`，且版本符合要求，就可以复用这套环境。通过 npm 或 npx 安装时，终端还需要对应的 `npm` 或 `npx` 命令。Codex 的插件安装功能负责注册插件，Node.js 由执行环境提供。Windows 与 WSL 各用自己环境中的 Node.js、Codex 和项目路径。

## npm 安装与升级

### 全局安装

```sh
npm install -g codex-plugin-turnfiles
turn-files setup
turn-files serve
```

这条安装命令也可用于升级到 npm 上的 `latest` 版本。升级前先关闭旧网页服务，再运行 `turn-files setup` 更新 Codex 里的插件。升级会保留历史。

### npx 按需运行

```sh
npx --yes codex-plugin-turnfiles setup
npx --yes codex-plugin-turnfiles serve
```

两种方式的 `setup` 都把插件注册到 Codex。`serve` 启动后，在该窗口按 `Ctrl+C` 可以关闭服务。

### 从本地 npm 安装包安装

用 `npm view codex-plugin-turnfiles version` 查看公开版本。如果该版本低于 1.2.0，需要工作区下拉框、`stop` 或数据迁移时，可以在 `.tgz` 安装包所在目录运行下面的命令。

```sh
npm install -g ./codex-plugin-turnfiles-1.2.0.tgz
turn-files setup
turn-files serve
```

也可以用 `npx --yes --package file:./codex-plugin-turnfiles-1.2.0.tgz -- turn-files setup` 临时运行，再把最后的 `setup` 换成 `serve` 启动网页。

## 启用工作区并查看记录

1. 安装后重新打开 Codex。在中文版 Codex Desktop 的 **设置 → 钩子**（英文界面为 **Settings → Hooks**），或在 CLI 输入 `/hooks`，审核并信任 `turn-files@turn-files-local` 的钩子。升级后也可能需要重新审核。
2. 打开 [本地网页](http://127.0.0.1:4317/)，在 **工作区监听** 的下拉框选择项目，点击 **添加并启用**。下拉框会列出启动目录、它的直属 Git 项目和已暂停的工作区。也可以选择 **其他目录** 输入绝对路径，或在安装时传入 `setup "项目目录"`。
3. 在已启用的目录发起一轮新的 Codex 对话。该工作区后续的新对话也会自动记录。独立 Git worktree 要分别启用。

### 让 Codex 来安装

可以直接把这段话交给 Codex。用实际项目路径替换括号里的内容。

> 请在运行 Codex 的本地环境检查 Node.js 22.13+、Git 和 Codex CLI，然后执行 `npx --yes codex-plugin-turnfiles setup "项目绝对路径"`。安装完成后告诉我在哪里审核钩子，以及如何启动本地网页。

已经取得源码时，也可以让 Codex CLI 直接安装插件。在仓库根目录运行下面的命令。这个方式只需要能在该环境运行 Node.js、Git 和 Codex CLI。

```sh
codex plugin marketplace add .
codex plugin add turn-files@turn-files-local
node plugin/turn-files.mjs serve
```

源码方式可用 `node plugin/turn-files.mjs stop` 关闭，用 `codex plugin remove turn-files@turn-files-local` 卸载。要从源码使用 MCP，先运行 `npm ci`，再用 `node bin/turn-files.mjs` 执行 MCP 命令。 [Codex 插件文档](https://learn.chatgpt.com/docs/plugins)

## 关闭网页、暂停记录和卸载

| 想做什么 | 全局安装后 | 使用 npx | 结果 |
| --- | --- | --- | --- |
| 启动网页 | `turn-files serve` | `npx --yes codex-plugin-turnfiles serve` | 打开本地网页 |
| 关闭网页服务 | `turn-files stop` | `npx --yes codex-plugin-turnfiles stop` | 释放网页端口，已启用的工作区继续记录 |
| 暂停一个工作区 | `turn-files disable "项目目录"` | `npx --yes codex-plugin-turnfiles disable "项目目录"` | 暂停该项目的新记录，历史保留 |
| 卸载 Codex 插件 | `turn-files uninstall` | `npx --yes codex-plugin-turnfiles uninstall` | 重新打开 Codex 后停止记录，历史保留 |

- 网页里的 **工作区监听** 也可以暂停或恢复工作区、关闭网页服务。用 npm 命令或 npx 启动网页时，还可以从网页卸载 Codex 插件。
- `stop` 从 1.2.0 起提供。如果以 `serve 4318` 启动，就用 `stop 4318` 关闭。
- 如果全局安装了 npm 命令，完成插件卸载后可用 `npm uninstall -g codex-plugin-turnfiles` 移除命令。用 npx 运行时可以跳过这一步。
- 如果注册过 MCP，运行 `codex mcp remove turn-files` 可撤下配置。重启 Codex 后生效。

## MCP · 可选

MCP 直接读取本地记录，网页可以保持关闭。全局安装时运行 `turn-files mcp-register`。其他 agent 可以读取 `turn-files mcp-config` 输出的 stdio 配置。

只使用 npx 时，把 npx 注册为 MCP 的启动命令。这样 npm 缓存清理后仍可重新下载。在对应平台运行其中一条即可。

```powershell
codex mcp add turn-files -- cmd.exe /d /c npx --yes --prefer-offline codex-plugin-turnfiles mcp
```

```sh
codex mcp add turn-files -- npx --yes --prefer-offline codex-plugin-turnfiles mcp
```

第一条用于 Windows，第二条用于 Linux、macOS 和 WSL。注册后重新打开 Codex。MCP 可查询工作区、回合列表、变更文件及 diff。

## 数据保存位置

Turn Files 使用 Codex 的 `PLUGIN_DATA` 保存 `records.sqlite`。这个插件的默认路径是 `$CODEX_HOME/plugins/data/turn-files-turn-files-local/records.sqlite`。`CODEX_HOME` 默认是 Windows 的 `%USERPROFILE%\.codex`，或 macOS、Linux 和 WSL 的 `~/.codex`。关闭网页和卸载插件都会保留历史。 [Codex Hooks 文档](https://learn.chatgpt.com/docs/hooks#plugin-bundled-hooks)

从旧版升级时，新版会导入 `$CODEX_HOME/turn-files/records.sqlite` 的历史和工作区设置。旧文件留在原处作为备份。

运行 `turn-files status` 查看实际路径。使用 `CODEX_TURN_FILES_DATA` 改目录时，给 Codex、网页和 MCP 使用同一个值。

## 排查

- 网页默认只监听 `127.0.0.1:4317`。如果端口被占用，可改用 `serve 4318`，然后打开 [4318 端口](http://127.0.0.1:4318/)。如果旧版网页仍在运行，先在旧终端按 `Ctrl+C`。
- 网页没有记录时，检查工作区是否已启用、钩子是否已审核，然后发起一轮新对话。`turn-files doctor` 可以检查当前目录与服务状态，也可用 `npx --yes codex-plugin-turnfiles doctor`。
- 已跟踪和未被忽略的文件参与比较。忽略项、常见密钥文件和生成目录会跳过。二进制或超出大小限制的文件会列出状态。失败的模型请求会过滤，重试成功的回合仍会记录。
- 在 WSL 内运行服务时，Windows 浏览器可以使用 localhost 转发打开网页。 [微软 WSL 网络说明](https://learn.microsoft.com/windows/wsl/networking)

开发时运行 `npm ci`、`npm test` 和 `npm pack`。
