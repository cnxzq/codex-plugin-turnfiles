import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { git, workspaceFor } from './snapshot.mjs';
import { disableWorkspace, enableWorkspace, fileSummary, listWorkspaces, overview, publicTurn, readTurn, unpack } from './store.mjs';

const resources = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

export function displayFile(change, directory) {
  const { old, next } = change;
  const details = { oldKind: old?.kind, newKind: next?.kind, oldMode: old?.exec, newMode: next?.exec };
  if (old?.note === 'limit' || next?.note === 'limit') return { ...details, note: 'limit' };
  if (old?.note === 'binary' || next?.note === 'binary') return { ...details, note: 'binary' };
  const temp = fs.mkdtempSync(path.join(directory, 'diff-'));
  try {
    // Keep Git's input names constant. The real workspace path is never passed to diff.
    fs.writeFileSync(path.join(temp, 'before'), old?.text ?? '', { mode: 0o600 });
    fs.writeFileSync(path.join(temp, 'after'), next?.text ?? '', { mode: 0o600 });
    const diff = git([
      '--no-pager', 'diff', '--no-index', '--exit-code', '--no-color', '--no-ext-diff', '--no-textconv',
      '--text', '--unified=3', '--', 'before', 'after',
    ], temp, { isolated: true });
    if (diff.status !== 0 && diff.status !== 1) throw new Error(diff.stderr.toString().trim() || 'Git diff 失败');
    const output = diff.stdout.toString('utf8');
    const firstHunk = output.indexOf('\n@@ ');
    return { ...details, patch: firstHunk < 0 ? '' : output.slice(firstHunk + 1) };
  } finally {
    fs.rmSync(path.join(temp, 'before'), { force: true });
    fs.rmSync(path.join(temp, 'after'), { force: true });
    fs.rmdirSync(temp);
  }
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function requestJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    return { status: 415, error: '请从设置页面提交' };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 16_384) chunks.push(chunk);
  }
  if (size > 16_384) return { status: 413, error: '请求过长' };
  try {
    return { input: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { status: 400, error: '无效请求' };
  }
}

function changeWorkspace(input, response, db) {
  const { action, root } = input ?? {};
  if (!['add', 'resume', 'pause'].includes(action) || typeof root !== 'string' || !path.isAbsolute(root)) {
    return json(response, 400, { error: '请输入工作区的绝对目录路径' });
  }
  const previous = action === 'add' ? null : db.prepare('SELECT root, mode FROM workspaces WHERE root = ?').get(root);
  if (action !== 'add' && !previous) return json(response, 404, { error: '工作区不存在' });
  if (action === 'pause') {
    disableWorkspace(db, previous.root);
  } else {
    try {
      if (previous && !fs.statSync(previous.root).isDirectory()) throw new Error('该路径已不是一个目录');
      enableWorkspace(db, previous ?? workspaceFor(root));
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) {
        return json(response, 400, { error: '无法打开此目录，请检查路径和访问权限' });
      }
      return json(response, 400, { error: error.message });
    }
  }
  return json(response, 200, { workspaces: listWorkspaces(db) });
}

function workspaceSuggestions(directory) {
  const suggestions = new Set();
  try {
    suggestions.add(workspaceFor(directory).root);
  } catch {
    // Manual entry remains available if the launch directory cannot be resolved.
  }
  try {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (suggestions.size >= 50) break;
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const child = path.join(directory, entry.name);
      if (fs.existsSync(path.join(child, '.git'))) suggestions.add(child);
    }
  } catch {
    // The launch directory might have moved since the server started.
  }
  return { directories: [...suggestions] };
}

function scanLive({ root, mode, baseline }, directory) {
  return new Promise(resolve => {
    const worker = new Worker(new URL('./live-preview.mjs', import.meta.url), {
      workerData: { workspace: { root, mode }, directory, baseline },
    });
    const until = setTimeout(() => {
      void worker.terminate();
      finish({ result: null, liveError: '实时扫描超时，请稍后刷新。' });
    }, 6000);
    function finish(value) {
      clearTimeout(until);
      resolve(value);
    }
    worker.once('message', finish);
    worker.once('error', error => finish({ result: null, liveError: error.message }));
    worker.once('exit', () => finish({ result: null, liveError: '实时扫描已退出。' }));
  });
}

export function createTurnReader(directory) {
  let liveCache;
  async function getResult(turn) {
    if (turn.result) return { result: unpack(turn.result), liveError: null };
    if (publicTurn(turn).status !== 'running' || !turn.baseline) return { result: null, liveError: null };
    if (liveCache?.id === turn.id && (liveCache.pending || Date.now() - liveCache.at < 2500)) return liveCache.promise;
    if (liveCache?.pending) {
      return { result: null, liveError: '另一个回合正在生成预览，请稍后刷新。' };
    }
    const active = { id: turn.id, pending: true };
    liveCache = active;
    active.promise = scanLive(turn, directory).finally(() => {
      active.pending = false;
      active.at = Date.now();
    });
    return active.promise;
  }

  return async function read(db, id) {
    let row = readTurn(db, id);
    if (!row || row.model_failed) return null;
    let view = await getResult(row);
    if (row.status === 'running') {
      const updated = readTurn(db, id);
      if (!updated || updated.model_failed) return null;
      if (updated.status !== row.status) {
        row = updated;
        view = await getResult(row);
      }
    }
    return { row, ...view };
  };
}

export function createWebServer(db, directory, { uninstall, service, workspaceDirectory = process.cwd() } = {}) {
  const read = createTurnReader(directory);
  let canUninstall = typeof uninstall === 'function';

  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const port = server.address()?.port;
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(response, 403, { error: '仅支持本机访问' });
    try {
      const url = new URL(request.url, `http://${host}`);
      if (url.origin !== `http://${host}`) return json(response, 403, { error: '无效请求来源' });
      const resource = resources.get(url.pathname);
      if (request.method === 'GET' && resource) {
        const [name, type] = resource;
        const body = fs.readFileSync(new URL(`./web/${name}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': type });
        response.end(body);
        return;
      }
      if ((request.headers.origin && request.headers.origin !== url.origin) ||
          ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) {
        return json(response, 403, { error: '无效请求来源' });
      }
      if (request.method === 'POST' && ['/api/workspaces', '/api/installation', '/api/service'].includes(url.pathname)) {
        const cliStop = url.pathname === '/api/service' && service && request.headers.authorization === `Bearer ${service.token}`;
        if (!cliStop && request.headers.origin !== url.origin) return json(response, 403, { error: '无效请求来源' });
        const { input, status, error } = await requestJson(request);
        if (status) return json(response, status, { error });
        if (url.pathname === '/api/workspaces') return changeWorkspace(input, response, db);
        if (url.pathname === '/api/service') {
          if (!service) return json(response, 404, { error: '当前实例未提供关闭接口' });
          if (input?.confirm !== true) return json(response, 400, { error: '确认后才能关闭服务' });
          response.once('finish', service.stop);
          return json(response, 200, { stopped: true });
        }
        if (!canUninstall) return json(response, 409, { error: '当前网页不能卸载插件' });
        if (input?.action !== 'uninstall' || input?.confirm !== true) return json(response, 400, { error: '确认后才能卸载' });
        await uninstall();
        canUninstall = false;
        return json(response, 200, { uninstalled: true });
      }
      if (request.method !== 'GET') return json(response, 405, { error: '不支持此请求方法' });
      if (url.pathname === '/api/service' && service) return json(response, 200, { id: service.id });
      if (url.pathname === '/api/workspace-options') return json(response, 200, workspaceSuggestions(workspaceDirectory));
      if (url.pathname === '/api/turns') return json(response, 200, { ...overview(db), canUninstall, canStop: Boolean(service) });
      const match = /^\/api\/turns\/([a-f0-9]{64})(\/file)?$/.exec(url.pathname);
      if (!match) return json(response, 404, { error: '页面不存在' });
      const view = await read(db, match[1]);
      if (response.destroyed) return;
      if (!view) return json(response, 404, { error: '回合不存在或已过期' });
      const { row, result, liveError } = view;
      if (match[2]) {
        const file = result?.files.find(change => change.name === url.searchParams.get('path'));
        return file ? json(response, 200, displayFile(file, directory)) : json(response, 404, { error: '文件差异已不可用' });
      }
      const summary = result ? fileSummary(result) : {};
      const files = result?.files.map(({ name, status }) => ({ name, status })) ?? [];
      return json(response, 200, { ...publicTurn(row), ...summary, files, liveError });
    } catch (error) {
      return json(response, 500, { error: error.message });
    }
  });
  return server;
}
