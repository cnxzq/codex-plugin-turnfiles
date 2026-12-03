import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { git } from './snapshot.mjs';
import { fileSummary, overview, publicTurn, readTurn, unpack } from './store.mjs';

const resources = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function displayFile(change, directory) {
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

export function createWebServer(db, directory) {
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

  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const port = server.address()?.port;
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return json(response, 403, { error: '仅支持本机访问' });
    if (request.method !== 'GET') return json(response, 405, { error: '只读服务' });

    try {
      const url = new URL(request.url, `http://${host}`);
      if (url.origin !== `http://${host}`) return json(response, 403, { error: '无效请求来源' });
      const resource = resources.get(url.pathname);
      if (resource) {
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
      if (url.pathname === '/api/turns') return json(response, 200, overview(db));
      const match = /^\/api\/turns\/([a-f0-9]{64})(\/file)?$/.exec(url.pathname);
      if (!match) return json(response, 404, { error: '页面不存在' });
      let row = readTurn(db, match[1]);
      if (!row) return json(response, 404, { error: '回合不存在或已过期' });
      let view = await getResult(row);
      if (row.status === 'running') {
        const updated = readTurn(db, row.id);
        if (!updated) return json(response, 404, { error: '回合不存在或已过期' });
        if (updated.status !== row.status) {
          row = updated;
          view = await getResult(row);
        }
      }
      if (response.destroyed) return;
      const { result, liveError } = view;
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
