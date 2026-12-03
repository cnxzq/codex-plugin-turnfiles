#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { dataDirectory, matchWorkspace, openStore } from '../plugin/store.mjs';
import { workspaceFor } from '../plugin/snapshot.mjs';
import { main } from '../plugin/turn-files.mjs';
import { installPlugin, uninstallPlugin } from './setup.mjs';

const [command, project, ...extras] = process.argv.slice(2);

try {
  if (['setup', 'doctor'].includes(command) && extras.length) throw new Error(`用法  turn-files ${command} [项目目录]`);
  if (command === 'setup') {
    const workspace = workspaceFor(path.resolve(project ?? '.'));
    installPlugin();
    await main(['enable', workspace.root]);
    if (process.exitCode !== 1) {
      console.log('在 Codex 的「设置 → Hooks」或 CLI 的 /hooks 中审核 Turn Files 的三个 hook。');
      console.log('然后运行 turn-files serve，打开 http://127.0.0.1:4317/，并在刚启用的项目中开始新回合。');
    }
  } else if (command === 'uninstall') {
    if (process.argv.length !== 3) throw new Error('用法  turn-files uninstall');
    uninstallPlugin();
  } else if (command === 'doctor') {
    const directory = dataDirectory();
    const cwd = fs.realpathSync(project ?? '.');
    let workspace;
    let count = 0;
    if (fs.existsSync(path.join(directory, 'records.sqlite'))) {
      const db = openStore(directory, { readOnly: true });
      try {
        workspace = matchWorkspace(db, cwd);
        if (workspace) count = db.prepare('SELECT count(*) AS count FROM turns WHERE root = ?').get(workspace.root).count;
      } finally {
        db.close();
      }
    }
    console.log(`项目  ${workspace?.root ?? cwd}`);
    console.log(`数据目录  ${directory}`);
    if (!workspace) console.log('此项目尚未启用。请在项目目录运行 turn-files setup。');
    else if (!count) console.log('此项目已启用，尚无记录。请在 Codex 的设置 → Hooks（CLI 用 /hooks）审核 Turn Files，再开始新回合。');
    else console.log(`此项目已保存 ${count} 条回合记录。`);
    try {
      const response = await fetch('http://127.0.0.1:4317/api/turns', { signal: AbortSignal.timeout(1800) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const served = await response.json();
      if (!Array.isArray(served.workspaces) || !Array.isArray(served.turns)) throw new Error('端口由其他服务占用');
      const matches = served.workspaces.some(enabled => enabled.root === workspace?.root);
      console.log('网页在线  http://127.0.0.1:4317/');
      if (workspace && !matches) console.log('网页当前使用另一份记录。请核对启动 Codex 与网页时的数据目录设置。');
    } catch {
      console.log('默认地址未检测到 Turn Files。运行 turn-files serve 后再打开网页。');
    }
  } else if (!command || command === '-h' || command === '--help') {
    console.log(`用法  turn-files <命令>
  setup [目录]    安装或升级 Codex 插件并启用项目
  uninstall      从 Codex 卸载插件，保留历史
  doctor [目录]   检查项目、记录和本地网页
  enable [目录]   仅启用项目记录
  disable [目录]  停止记录，保留历史
  status         列出已启用项目和数据路径
  serve [端口]    启动本地网页，默认端口 4317`);
  } else {
    await main(process.argv.slice(2));
  }
} catch (error) {
  console.error(`Turn Files：${error.message}`);
  process.exitCode = 1;
}
