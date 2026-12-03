# Turn Files · Codex 文件变更

Turn Files 是一个通过本地插件目录安装的 Codex 扩展。每轮开始时保存工作区基线，结束时记录新增、修改、删除的文件和文本差异。网页可以随时打开，既能预览进行中的回合，也能跨会话查看已保存的历史。记录由 Codex hook 写入，网页关着时也会继续保存。

## 安装

需要 Node.js **22.13 或更新版本**、Git，以及支持本地插件和生命周期 hook 的 Codex CLI。Windows Terminal 和 Linux/WSL 终端使用相同命令。将示例路径换成实际项目目录。

```sh
npm install -g codex-plugin-turnfiles
turn-files setup
turn-files serve
```

如果手上是本地安装包，可以运行 `npm install -g ./codex-plugin-turnfiles-1.1.0.tgz`。

如果已经克隆仓库，在仓库根目录运行 `npm ci`，然后运行 `node bin/turn-files.mjs setup` 和 `node bin/turn-files.mjs serve`。本说明里的其他 `turn-files` 命令也可换成 `node bin/turn-files.mjs`。如果 PowerShell 的脚本执行策略拦截 npm 创建的命令，可以运行 `turn-files.cmd`。

`setup` 安装或升级插件。此前按旧版说明手动添加了仅包含 Turn Files 的本地来源时，`setup` 会迁移该来源，保留工作区设置与历史。也可以传入 `turn-files setup "项目目录"`，在安装时直接启用项目。

### 在 Codex 中审核 hook

重新打开 Codex。在桌面端的 **设置 → Hooks** 或 CLI 的 `/hooks` 中，审核并信任来源为 `turn-files@turn-files-local` 的 `UserPromptSubmit`、`PostModelRequest`、`Stop` 和 `Interrupt`。升级后，Codex 可能会再次要求审核。

### 打开网页并验证

打开 **[http://127.0.0.1:4317](http://127.0.0.1:4317)**，展开左侧的 **工作区监听**，输入项目在 Codex 执行环境里的绝对路径，选择 **添加并启用**。从同一目录发起新对话即可录制。例如让 Codex 创建 `turn-files-check.txt`，然后在网页里选择该文件查看 diff。

在 WSL 中运行 Codex 时，请在同一发行版内安装插件、启用目录并运行网页服务。使用 Windows 浏览器打开同一个 `localhost` 地址，需要 WSL 的 localhost 转发正常。Windows Codex 和 WSL Codex 分别维护各自的本地数据。两边同时启动服务时，可以给其中一个指定端口，例如 `turn-files serve 4318`。[微软 WSL 网络说明](https://learn.microsoft.com/windows/wsl/networking)

## 浏览和管理

- 网页左侧按时间列出回合，可切换工作区。点击回合后，选择变更文件查看带行号的统一差异。选中某个历史回合后，页面刷新会保留该选择。顶部可以切换跟随系统、浅色或深色外观。
- **工作区监听** 列出监听中和已停止的目录，可直接停止或恢复。启用后，同一工作区的新对话自动记录。Git 项目登记当前工作树根目录，独立 Git worktree 需要分别添加。也可用终端命令 `turn-files enable`、`turn-files disable` 和 `turn-files status` 管理。
- 进行中的回合显示相对本轮开始的预览。页面可见时约每 5 秒刷新，也可以手动点击「刷新」。最终失败的模型请求从清单过滤，重试成功后仍记录该回合。用户主动中断时会尝试保留当时的差异，扫描失败时标记为记录不完整。
- 在 **工作区监听 → 卸载 Codex 插件** 中确认卸载，或运行 `turn-files uninstall`。重启 Codex 后停止记录，已保存历史仍可查看。若还注册了 MCP，可用 `codex mcp remove turn-files` 移除，最后可运行 `npm uninstall -g codex-plugin-turnfiles` 移除 npm 命令。

## MCP

运行 `turn-files mcp-register` 将 MCP 添加到 Codex，然后重启 Codex。其他 agent 可以用 `turn-files mcp-config` 输出的 JSON 注册同一个 stdio 服务。MCP 直接查询本地记录，服务端进程由调用方启动，网页无需开启。

| 工具 | 用途 |
| --- | --- |
| `list_workspaces` | 读取工作区及监听状态 |
| `list_turns` | 按工作区或会话筛选近期回合并获取记录 ID |
| `get_turn` | 按页读取新增、修改和删除的文件 |
| `get_file_diff` | 按记录 ID 和确切文件路径读取统一差异 |

## 记录范围

- 回合用 Codex 的 `session_id` 和 `turn_id` 配对。`UserPromptSubmit` 获取起点，`Stop` 获取终点。同一回合重复触发 `Stop` 时会更新已有记录。文件写入可以来自 Codex 的编辑工具、shell、格式化工具或其他本地进程。多人或多个任务同时改同一目录时，记录反映快照之间的净变化，无法区分写入者；需要隔离时建议每个任务使用独立 worktree。改了又恢复的文件没有净变化。重命名显示为删除旧路径并新增新路径。
- Git 工作树扫描已跟踪与未忽略的未跟踪文件，对比磁盘上的实际内容。回合开始前的修改进入基线，暂存区变动本身不会计入。同一回合修改忽略规则可能改变未跟踪文件的扫描范围。Git 子模块内容需单独登记。普通目录递归扫描，跳过 `dist`、`build`、`target`、`.cache`、`.next` 和 `coverage` 等生成目录。两种模式均排除 `.git`、`node_modules`、常见 Python 虚拟环境目录，以及 `.env`、以 `.env.` 开头的文件、`.envrc`、`.npmrc`、`.netrc` 和部分密钥文件名。符号链接只比较链接目标字符串。
- UTF-8 文本差异每文件最多保留 128 KiB，每次快照合计最多保留 16 MiB 文本。二进制、非 UTF-8 和超限文件仍可进入清单，网页会说明可用信息。单文件超过 16 MiB 或快照已读取超过 256 MiB 哈希预算后，按大小和时间等元数据判断。扫描超过 25,000 条路径或超时会标记记录不完整。跳过无法读取的路径时，网页会提示清单可能不完整。
- 默认数据在 `$CODEX_HOME/turn-files`，未设置 `CODEX_HOME` 时在用户目录的 `.codex/turn-files` 下。SQLite 保存最新 100 条回合历史，并对历史压缩数据设 128 MiB 预算。数据包含文件路径和可能敏感的源代码片段，保存在当前机器。插件不保存对话正文，网页只监听 `127.0.0.1`。如需改存储目录，可在启动 Codex 和工具前给两者设置相同的 `CODEX_TURN_FILES_DATA`。

## 验证与排查

```sh
npm test
npm pack
```

测试使用临时仓库和本地服务，覆盖 Git 工作树、普通目录、进行中预览、回合归档、已暂存和已提交的磁盘改动、重复 `Stop`、中断、缺失基线、Unicode 路径、二进制文件及本机 HTTP 边界。

- **网页通了但没有记录**：在项目目录运行 `turn-files doctor`，它会报告项目是否启用、是否已有记录，以及默认网页地址能否访问。核对实际项目或 worktree 后，在 Codex 的「设置 → Hooks」或 `/hooks` 中确认信任状态，再开始新回合。
- **hook 启动失败**：确认 Codex 的启动环境能在 `PATH` 中找到 `node` 和 `git`。从桌面打开 Codex 时，更新 `PATH` 后要重启应用。WSL 的依赖必须装在 WSL 里。
- **端口被占用**：运行 `turn-files serve 4318`，然后打开 `http://127.0.0.1:4318`。
- **有新文件却没有显示**：检查 Git 忽略规则、默认排除项和工作区范围。任务异常退出且没收到结束事件时，下一轮开始会把该会话的未完成记录标记为不完整。

## Codex 的扩展机制

Codex 支持手动安装携带生命周期 hook 的插件。此包采用 Codex 的兼容清单 `.codex-plugin/plugin.json`，这套格式已在 Windows Codex CLI 0.173.0 验证过 hook 发现和执行。`UserPromptSubmit` 和 `Stop` 提供同一回合标识。写文件工具相关事件只覆盖对应工具调用，前后快照还能捕获脚本及其他本地进程的改动。网页作为单独的本地服务运行。携带生命周期 hook 的插件采用手动安装，公开插件目录有相应限制。[官方插件打包文档](https://developers.openai.com/plugins/build/plugins) · [Codex Hooks 文档](https://learn.chatgpt.com/docs/hooks)
