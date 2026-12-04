import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { git } from '../plugin/snapshot.mjs';
import { openStore, turnKey } from '../plugin/store.mjs';
import { createWebServer } from '../plugin/web.mjs';

const program = fileURLToPath(new URL('../plugin/turn-files.mjs', import.meta.url));
const npmProgram = fileURLToPath(new URL('../bin/turn-files.mjs', import.meta.url));
const manifests = JSON.parse(fs.readFileSync(new URL('../plugin/hooks/hooks.json', import.meta.url), 'utf8'));

async function fixture(t, isGit = true, options = {}) {
  const sandbox = fs.mkdtempSync(path.join(process.env.CODEX_TURN_FILES_TEST_TMP || os.tmpdir(), 'turn-files-'));
  const root = path.join(sandbox, '测试 repo');
  const directory = path.join(sandbox, 'data');
  fs.mkdirSync(root);
  const env = { ...process.env, CODEX_TURN_FILES_DATA: directory };
  const session = 'session-1';
  const write = (name, text) => fs.writeFileSync(path.join(root, name), text);
  const repo = (...args) => {
    const result = git(args, root);
    assert.equal(result.status, 0, result.stderr.toString());
  };
  const cli = (args, input) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', program, ...args], {
      cwd: root, env, input, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return result.stdout;
  };
  const payload = (event, turn = 'one', sessionId = session, cwd = root, details = {}) => JSON.stringify({
    cwd, session_id: sessionId, turn_id: turn, hook_event_name: event,
    prompt: 'never-retain-this-prompt', last_assistant_message: 'never-retain-this-response',
    ...details,
  });
  const hook = (...args) => JSON.parse(cli(['hook'], payload(...args)));
  if (isGit) repo('init', '--quiet');
  const db = openStore(directory);
  const server = createWebServer(db, directory, { workspaceDirectory: root, ...options });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const get = async url => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = (endpoint, body, origin = url) => fetch(`${url}${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body),
  });
  const turnUrl = (turn = 'one', sessionId = session) => `/api/turns/${turnKey(sessionId, turn)}`;
  const diff = (name, turn, sessionId) => get(`${turnUrl(turn, sessionId)}/file?${new URLSearchParams({ path: name })}`);
  return { cli, directory, diff, env, get, hook, payload, port, post, repo, root, turnUrl, url, write };
}

test('Git working tree, live preview, archived diff, empty turn and privacy exclusions', async t => {
  const f = await fixture(t);
  f.write('.gitignore', 'ignored.txt\n');
  f.write('编辑 #1.txt', 'committed\n');
  f.write('remove.txt', '原内容\n');
  f.repo('add', '.');
  f.repo('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'baseline');
  f.write('编辑 #1.txt', 'before this turn\n');
  f.write('pre-existing.txt', 'already present\n');
  f.hook('UserPromptSubmit');
  assert.deepEqual((await f.get('/api/turns')).turns, []);
  f.cli(['enable']);
  assert.deepEqual(f.hook('UserPromptSubmit'), {});
  assert.equal((await f.get('/api/turns')).turns[0].status, 'running');
  f.write('编辑 #1.txt', 'after this turn\n');
  f.write('new.txt', '<img src=x onerror=alert(1)>\n');
  f.write('empty.txt', '');
  f.write('ignored.txt', 'ignored\n');
  f.write('.env', 'private\n');
  fs.unlinkSync(path.join(f.root, 'remove.txt'));
  f.repo('add', '-A');
  f.repo('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'inside turn');
  // A duplicate start must preserve the original baseline, including uncommitted edits.
  f.hook('UserPromptSubmit');
  const [firstPreview, secondPreview, overview] = await Promise.all([
    f.get(f.turnUrl()), f.get(f.turnUrl()), f.get('/api/turns'),
  ]);
  assert.deepEqual(firstPreview.counts, { added: 2, modified: 1, deleted: 1 });
  assert.deepEqual(secondPreview, firstPreview);
  assert.equal(overview.turns[0].status, 'running');
  assert.match((await f.diff('编辑 #1.txt')).patch, /-before this turn\n\+after this turn/);
  assert.match(f.hook('Stop').systemMessage, /新增 2，修改 1，删除 1/);
  assert.equal((await f.get(f.turnUrl())).status, 'completed');
  assert.match((await f.diff('remove.txt')).patch, /-原内容/);
  assert.equal((await f.diff('empty.txt')).patch, '');
  assert.match((await f.diff('new.txt')).patch, /\+<img src=x onerror=alert\(1\)>/);
  f.write('编辑 #1.txt', 'changed later\n');
  assert.match((await f.diff('编辑 #1.txt')).patch, /\+after this turn/);
  f.hook('UserPromptSubmit', 'two');
  f.hook('Stop', 'two');
  assert.deepEqual((await f.get(f.turnUrl('two'))).counts, { added: 0, modified: 0, deleted: 0 });
  assert.equal((await f.get('/api/turns')).turns.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.get('/api/turns')), /never-retain/);
  f.cli(['disable']);
  f.hook('UserPromptSubmit', 'three');
  assert.equal((await f.get('/api/turns')).turns.length, 2);
});

test('plain folder, independent sessions, repeated Stop and interrupted or incomplete turns', async t => {
  const f = await fixture(t, false);
  f.cli(['enable']);
  f.hook('UserPromptSubmit');
  f.write('file.bin', Buffer.from([0, 0xff, 12]));
  f.hook('UserPromptSubmit', 'one', 'another-session');
  f.write('source.txt', 'first iteration\n');
  f.hook('Stop');
  f.write('source.txt', 'second iteration\n');
  f.hook('Stop');
  assert.match((await f.diff('source.txt')).patch, /\+second iteration/);
  assert.equal((await f.diff('file.bin')).note, 'binary');
  f.hook('Interrupt', 'one', 'another-session');
  const alternate = await f.get(f.turnUrl('one', 'another-session'));
  assert.equal(alternate.status, 'interrupted');
  assert.deepEqual(alternate.counts, { added: 1, modified: 0, deleted: 0 });
  f.hook('Stop', 'missing-start');
  assert.equal((await f.get(f.turnUrl('missing-start'))).status, 'incomplete');
  f.hook('UserPromptSubmit', 'lost-stop');
  f.hook('UserPromptSubmit', 'next');
  assert.equal((await f.get(f.turnUrl('lost-stop'))).message, '未收到结束事件');
});

test('shipped shell hook command reads JSON and writes a valid response', async t => {
  const f = await fixture(t);
  f.cli(['enable']);
  const { command, commandWindows } = manifests.hooks.UserPromptSubmit[0].hooks[0];
  const pluginRoot = path.dirname(program);
  const windows = process.platform === 'win32';
  const args = windows ? ['-NoProfile', '-NonInteractive', '-Command', commandWindows] : ['-c', command];
  const result = spawnSync(windows ? 'powershell.exe' : '/bin/sh', args, {
    cwd: f.root, env: { ...f.env, PLUGIN_ROOT: pluginRoot }, input: f.payload('UserPromptSubmit'),
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout), {});
  assert.equal((await f.get(f.turnUrl())).status, 'running');
});

test('a nested Git checkout requires its own opt-in', async t => {
  const f = await fixture(t);
  const nested = path.join(f.root, 'nested');
  fs.mkdirSync(nested);
  f.repo('-C', nested, 'init', '--quiet');
  f.cli(['enable']);
  assert.deepEqual(f.hook('UserPromptSubmit', 'one', 'session-1', nested), {});
  assert.equal((await f.get('/api/turns')).turns.length, 0);
  f.cli(['enable', nested]);
  f.hook('UserPromptSubmit', 'one', 'session-1', nested);
  assert.equal((await f.get(f.turnUrl())).root, fs.realpathSync(nested));
});

test('web server limits access to the expected origin and only exposes registered resources', async t => {
  const f = await fixture(t, false);
  function request(url, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port: f.port, path: url, headers, method }, response => {
        response.resume();
        resolve(response);
      }).on('error', reject).end();
    });
  }
  assert.equal((await request('/api/turns', { host: `other.example:${f.port}` })).statusCode, 403);
  assert.equal((await request('/api/turns', { origin: 'https://other.example' })).statusCode, 403);
  assert.equal((await request('/api/turns', { 'sec-fetch-site': 'same-site' })).statusCode, 403);
  assert.equal((await request('/api/turns', {}, 'POST')).statusCode, 405);
  assert.equal((await request('/records.sqlite')).statusCode, 404);
  const page = await request('/');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await request('/app.js')).statusCode, 200);
});

test('web controls can add, pause and resume a workspace without discarding history', async t => {
  const f = await fixture(t, false);
  const command = action => ({ action, root: f.root });
  assert.equal((await f.post('/api/workspaces', command('add'), null)).status, 403);
  assert.equal((await f.post('/api/workspaces', command('add'), 'https://example.org')).status, 403);
  assert.equal((await f.post('/api/workspaces', { action: 'add', root: './relative' })).status, 400);
  assert.equal((await f.post('/api/workspaces', command('add'))).status, 200);
  f.hook('UserPromptSubmit', 'one', 'session-old');
  f.write('first.txt', 'saved\n');
  f.hook('Stop', 'one', 'session-old');
  assert.equal((await f.post('/api/workspaces', command('pause'))).status, 200);
  let state = await f.get('/api/turns');
  assert.equal(state.workspaces[0].enabled, false);
  f.hook('UserPromptSubmit', 'one', 'session-while-paused');
  assert.equal((await f.get('/api/turns')).turns.length, 1);
  assert.equal((await f.post('/api/workspaces', command('resume'))).status, 200);
  f.hook('UserPromptSubmit', 'one', 'session-new');
  state = await f.get('/api/turns');
  assert.equal(state.workspaces[0].enabled, true);
  assert.equal(state.turns[0].status, 'running');
  assert.equal(state.turns[1].status, 'completed');
  assert.match((await f.diff('first.txt', 'one', 'session-old')).patch, /\+saved/);
});

test('workspace dropdown suggests the launch directory and direct child Git projects', async t => {
  const f = await fixture(t, false);
  const suggested = path.join(f.root, 'another project');
  fs.mkdirSync(suggested);
  fs.mkdirSync(path.join(f.root, 'ordinary directory'));
  f.repo('-C', suggested, 'init', '-q');
  const options = await f.get('/api/workspace-options');
  assert.deepEqual(options.directories, [f.root, suggested]);
  const added = await f.post('/api/workspaces', { action: 'add', root: suggested });
  assert.equal(added.status, 200);
  assert.equal((await added.json()).workspaces[0].root, suggested);
});

test('web uninstall rejects cross-origin and unconfirmed requests', async t => {
  let calls = 0;
  const f = await fixture(t, false, { uninstall: () => { calls += 1; } });
  assert.equal((await f.get('/api/turns')).canUninstall, true);
  const confirmed = { action: 'uninstall', confirm: true };
  assert.equal((await f.post('/api/installation', confirmed, null)).status, 403);
  assert.equal((await f.post('/api/installation', { action: 'uninstall' })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await f.post('/api/installation', confirmed)).status, 200);
  assert.equal((await f.get('/api/turns')).canUninstall, false);
  assert.equal((await f.post('/api/installation', confirmed)).status, 409);
  assert.equal(calls, 1);
});

test('stop closes only the selected Turn Files service and keeps recording enabled', async t => {
  const f = await fixture(t, false);
  f.cli(['enable']);
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const serve = spawn(process.execPath, [npmProgram, 'serve', String(port)], {
    cwd: f.root, env: f.env, windowsHide: true, stdio: 'ignore',
  });
  const exited = once(serve, 'exit');
  try {
    const endpoint = `http://127.0.0.1:${port}/api/service`;
    let response;
    for (let attempt = 0; attempt < 40; attempt++) {
      response = await fetch(endpoint, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.ok || serve.exitCode !== null) break;
      await delay(50);
    }
    assert.equal(response?.status, 200);
    const metadata = await response.json();
    assert.deepEqual(Object.keys(metadata), ['id']);

    const mismatched = spawnSync(process.execPath, [npmProgram, 'stop', String(port)], {
      cwd: f.root, env: { ...f.env, CODEX_TURN_FILES_DATA: path.join(f.directory, 'other') },
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(mismatched.status, 1);
    assert.match(mismatched.stderr, /另一份数据目录/);
    assert.equal((await fetch(endpoint)).status, 200);

    assert.match(f.cli(['stop', String(port)]), /已关闭网页服务/);
    assert.deepEqual(await exited, [0, null]);
    assert.match(f.cli(['stop', String(port)]), /没有运行网页服务/);
    assert.ok(!fs.readdirSync(f.directory).some(file => file.endsWith('.token')));

    f.hook('UserPromptSubmit');
    f.write('after-stop.txt', 'still recording\n');
    f.hook('Stop');
    assert.equal((await f.get('/api/turns')).turns[0].counts.added, 1);
  } finally {
    if (serve.exitCode === null && serve.signalCode === null) serve.kill();
    await exited;
  }
});

test('web shutdown requires known origin and confirmation', async t => {
  let calls = 0;
  const service = { id: 'test-id', token: 'private-test-token', stop: () => { calls += 1; } };
  const f = await fixture(t, false, { service });
  assert.equal((await f.get('/api/turns')).canStop, true);
  assert.equal((await f.post('/api/service', { confirm: true }, null)).status, 403);
  assert.equal((await f.post('/api/service', { confirm: true }, 'https://other.example')).status, 403);
  assert.equal((await f.post('/api/service', { confirm: false })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await f.post('/api/service', { confirm: true })).status, 200);
  assert.equal(calls, 1);
});

test('failed model attempts are hidden, and successful retries recover the same baseline', async t => {
  const f = await fixture(t, false);
  f.cli(['enable']);
  f.write('source.txt', 'original\n');
  f.hook('UserPromptSubmit');
  f.hook('PostModelRequest', 'one', 'session-1', f.root, { status: 'failed', agent_id: 'child' });
  assert.equal((await f.get('/api/turns')).turns.length, 1);
  f.hook('PostModelRequest', 'one', 'session-1', f.root, { status: 'failed' });
  assert.equal((await f.get('/api/turns')).turns.length, 0);
  assert.equal((await fetch(`${f.url}${f.turnUrl()}`)).status, 404);
  f.write('source.txt', 'fixed by retry\n');
  f.hook('PostModelRequest', 'one', 'session-1', f.root, { status: 'completed' });
  f.hook('Stop');
  assert.match((await f.diff('source.txt')).patch, /-original\n\+fixed by retry/);
});

test('existing workspaces remain enabled after database migration', t => {
  const root = fs.mkdtempSync(path.join(process.env.CODEX_TURN_FILES_TEST_TMP || os.tmpdir(), 'turn-files-migrate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'records.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE workspaces (root TEXT PRIMARY KEY, mode TEXT NOT NULL)');
  old.prepare('INSERT INTO workspaces VALUES (?, ?)').run(root, 'directory');
  old.close();
  const upgraded = openStore(root);
  try {
    assert.equal(upgraded.prepare('SELECT enabled FROM workspaces').get().enabled, 1);
  } finally {
    upgraded.close();
  }
});

test('the Codex plugin data directory imports legacy history once and preserves the original SQLite file', async t => {
  const f = await fixture(t, false);
  const home = path.join(f.root, 'test codex home');
  const previous = path.join(home, 'turn-files');
  const current = path.join(home, 'plugins', 'data', 'turn-files-turn-files-local');
  fs.mkdirSync(previous, { recursive: true });
  const oldFile = path.join(previous, 'records.sqlite');
  const database = new DatabaseSync(oldFile);
  database.exec(`
    CREATE TABLE workspaces (root TEXT PRIMARY KEY, mode TEXT NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY, root TEXT, mode TEXT, session TEXT, turn TEXT, status TEXT, started INTEGER,
      finished INTEGER, message TEXT, summary TEXT, baseline BLOB, result BLOB);
  `);
  database.prepare('INSERT INTO workspaces VALUES (?, ?)').run(f.root, 'directory');
  database.prepare(`INSERT INTO turns (id, root, mode, session, turn, status, started)
    VALUES ('existing', ?, 'directory', 'old-session', 'old-turn', 'completed', 1)`).run(f.root);
  database.close();
  const before = fs.readFileSync(oldFile);

  const env = { ...f.env, CODEX_HOME: home };
  delete env.PLUGIN_DATA;
  delete env.CODEX_TURN_FILES_DATA;
  const run = (args, input, environment = env) => spawnSync(process.execPath, [program, ...args], {
    cwd: f.root, env: environment, input, encoding: 'utf8', windowsHide: true,
  });
  const status = run(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes(current));
  assert.ok(status.stdout.includes(f.root));
  assert.equal(run(['disable', f.root]).status, 0);
  const again = run(['status'], undefined, { ...env, CODEX_TURN_FILES_DATA: previous });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /已停止/);
  assert.equal(run(['enable', f.root]).status, 0);

  const hook = run(['hook'], f.payload('UserPromptSubmit'), { ...env, PLUGIN_DATA: current });
  assert.equal(hook.status, 0, hook.stderr);
  const upgraded = new DatabaseSync(path.join(current, 'records.sqlite'), { readOnly: true });
  try {
    assert.equal(upgraded.prepare("SELECT status FROM turns WHERE id = 'existing'").get().status, 'completed');
    assert.equal(upgraded.prepare("SELECT status FROM turns WHERE session = 'session-1'").get().status, 'running');
  } finally {
    upgraded.close();
  }
  assert.deepEqual(fs.readFileSync(oldFile), before);
});

test('MCP stdio lists workspaces and retrieves a paginated file list and unified diff', async t => {
  const f = await fixture(t, false);
  f.cli(['enable']);
  f.hook('UserPromptSubmit');
  f.write('1.txt', 'new\n');
  f.write('2.txt', 'second\n');
  f.hook('Stop');
  const client = new Client({ name: 'turn-files-tests', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--disable-warning=ExperimentalWarning', npmProgram, 'mcp'], env: f.env, stderr: 'pipe',
  }));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(item => item.name), ['list_workspaces', 'list_turns', 'get_turn', 'get_file_diff']);
  const workspaces = await client.callTool({ name: 'list_workspaces', arguments: {} });
  assert.equal(workspaces.structuredContent.workspaces[0].enabled, true);
  const list = await client.callTool({ name: 'list_turns', arguments: { workspace: f.root } });
  const { id } = list.structuredContent.turns[0];
  const turn = await client.callTool({ name: 'get_turn', arguments: { id, limit: 1 } });
  assert.equal(turn.structuredContent.next_offset, 1);
  const diff = await client.callTool({ name: 'get_file_diff', arguments: { id, path: '1.txt' } });
  assert.match(diff.structuredContent.patch, /\+new/);
  const unrelated = await client.callTool({ name: 'get_file_diff', arguments: { id, path: '../secret.txt' } });
  assert.equal(unrelated.isError, true);
});
