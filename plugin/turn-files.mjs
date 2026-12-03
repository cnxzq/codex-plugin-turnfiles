import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, snapshot, workspaceFor } from './snapshot.mjs';
import { dataDirectory, disableWorkspace, enableWorkspace, fileSummary, finishTurn, listWorkspaces, matchWorkspace, openStore, readTurn, recordModelOutcome, startTurn, turnKey, unpack } from './store.mjs';
import { createWebServer } from './web.mjs';

const DEFAULT_PORT = 4317;

function runHook(directory) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { session_id: session, turn_id: turn, hook_event_name: event, cwd } = input;
  if (!['UserPromptSubmit', 'PostModelRequest', 'Stop', 'Interrupt'].includes(event)) return {};
  if (event === 'PostModelRequest' && (input.agent_id || input.agent_type || !['completed', 'failed'].includes(input.status))) return {};
  if (![session, turn, cwd].every(value => typeof value === 'string' && value.length > 0)) {
    return { systemMessage: 'Turn Files：当前 Codex 未提供完整的回合信息。' };
  }
  if (!fs.existsSync(path.join(directory, 'records.sqlite'))) return {};
  const db = openStore(directory);
  try {
    const started = Date.now();
    const id = turnKey(session, turn);
    if (event === 'PostModelRequest') {
      recordModelOutcome(db, id, input.status === 'failed');
      return {};
    }
    const row = readTurn(db, id);
    const workspace = row ?? matchWorkspace(db, cwd);
    if (!workspace) return {};
    const record = { ...workspace, id, session, turn };
    if (event === 'UserPromptSubmit') {
      if (row) return {};
      try {
        startTurn(db, record, snapshot(workspace, directory), null, started);
      } catch (error) {
        startTurn(db, record, null, error.message, started);
        return { systemMessage: `Turn Files：未能建立基线。${error.message}` };
      }
      return {};
    }
    if (!row) {
      startTurn(db, record, null, '缺少回合开始快照', started);
      return { systemMessage: 'Turn Files：缺少回合开始快照。' };
    }
    if (!row.baseline || (event === 'Interrupt' && row.status === 'completed')) return {};
    const status = event === 'Interrupt' ? 'interrupted' : 'completed';
    try {
      const final = snapshot(workspace, directory, event === 'Interrupt' ? 1300 : undefined);
      const result = compare(unpack(row.baseline), final);
      finishTurn(db, record, status, result, null, started);
      const { counts, warnings } = fileSummary(result);
      const partial = warnings.unreadable ? '，有路径未能读取' : '';
      return { systemMessage: `Turn Files：新增 ${counts.added}，修改 ${counts.modified}，删除 ${counts.deleted}${partial}。` };
    } catch (error) {
      if (!row.result) finishTurn(db, record, 'incomplete', null, error.message, started);
      return { systemMessage: `Turn Files：未能保存回合差异。${error.message}` };
    }
  } finally {
    db.close();
  }
}

const help = `用法  node plugin/turn-files.mjs <命令>
  enable [目录]   启用记录，默认为当前目录
  disable [目录]  停止记录并保留历史
  status         显示数据位置和启用的工作区
  serve [端口]    启动本地只读网页，默认端口 4317
`;

export async function main([command, argument, ...extra] = process.argv.slice(2), options = {}) {
  const directory = dataDirectory();
  if (command === 'hook') {
    let output;
    try {
      output = runHook(directory);
    } catch (error) {
      output = { systemMessage: `Turn Files：${error.message}` };
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return;
  }
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(help);
    return;
  }
  try {
    if (extra.length || !['enable', 'disable', 'status', 'serve'].includes(command) || (command === 'status' && argument)) {
      throw new Error(help.trim());
    }
    const db = openStore(directory);
    if (command === 'serve') {
      const port = argument === undefined ? DEFAULT_PORT : Number(argument);
      if (!/^\d+$/.test(String(port)) || port < 1 || port > 65535) {
        db.close();
        throw new Error('端口必须在 1 到 65535 之间');
      }
      const server = createWebServer(db, directory, options);
      server.once('error', error => {
        db.close();
        process.exitCode = 1;
        console.error(`Turn Files：${error.message}`);
      });
      server.listen(port, '127.0.0.1', () => console.log(`Turn Files  http://127.0.0.1:${port}`));
      return;
    }
    try {
      if (command === 'status') {
        console.log(`数据目录  ${directory}`);
        const rows = listWorkspaces(db);
        for (const { root, mode, enabled } of rows) console.log(`${enabled ? '监听中' : '已停止'}  ${mode}  ${root}`);
        if (!rows.length) console.log('尚未启用工作区');
        return;
      }
      const cwd = path.resolve(argument ?? '.');
      if (command === 'enable') {
        const workspace = workspaceFor(cwd);
        enableWorkspace(db, workspace);
        console.log(`已启用  ${workspace.root}`);
      } else {
        const workspace = db.prepare('SELECT root FROM workspaces WHERE root = ?').get(cwd) ?? matchWorkspace(db, cwd, { includePaused: true });
        if (!workspace) throw new Error('此目录未启用记录');
        disableWorkspace(db, workspace.root);
        console.log(`已停用  ${workspace.root}`);
      }
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(`Turn Files：${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
