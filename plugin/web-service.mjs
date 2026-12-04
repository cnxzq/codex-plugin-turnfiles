import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createWebServer } from './web.mjs';

export function webPort(value = '4317') {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('端口必须在 1 到 65535 之间');
  return Number(value);
}

function address(port) {
  return `http://127.0.0.1:${port}`;
}

function serviceFile(directory, port, id) {
  return path.join(directory, `web-${port}-${id}.token`);
}

export function launchWebService(db, directory, port, options) {
  const id = randomUUID();
  const token = randomBytes(32).toString('hex');
  const file = serviceFile(directory, port, id);
  let ownsFile = false;
  const stop = () => {
    if (!server.listening) return;
    server.close();
    const deadline = setTimeout(() => server.closeAllConnections(), 2500);
    deadline.unref();
    server.once('close', () => clearTimeout(deadline));
  };
  const server = createWebServer(db, directory, { ...options, service: { id, token, stop } });

  server.once('close', () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    db.close();
    try {
      if (ownsFile) fs.rmSync(file, { force: true });
    } catch (error) {
      console.error(`Turn Files：${error.message}`);
    }
  });
  server.once('error', error => {
    process.exitCode = 1;
    console.error(`Turn Files：${error.message}`);
    server.close();
  });
  server.listen(port, '127.0.0.1', () => {
    try {
      fs.writeFileSync(file, token, { mode: 0o600, flag: 'wx' });
      ownsFile = true;
    } catch (error) {
      process.exitCode = 1;
      console.error(`Turn Files：无法保存网页服务信息。${error.message}`);
      stop();
      return;
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log(`Turn Files  ${address(port)}\n关闭网页服务可按 Ctrl+C，或在另一终端运行 turn-files stop${port === 4317 ? '' : ` ${port}`}。`);
  });
}

function serviceRequest(port, token) {
  return new Promise((resolve, reject) => {
    const body = '{"confirm":true}';
    const options = token ? {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    } : { method: 'GET' };
    const request = http.request(`${address(port)}/api/service`, options, response => {
      let content = '';
      response.setEncoding('utf8');
      response.on('error', reject);
      response.on('data', chunk => {
        content += chunk;
        if (content.length > 4096) request.destroy(new Error('网页服务响应格式异常'));
      });
      response.on('end', () => {
        try {
          resolve(response.statusCode === 200 ? JSON.parse(content) : {});
        } catch {
          resolve({});
        }
      });
    });
    request.setTimeout(4000, () => request.destroy(new Error('网页服务没有及时响应')));
    request.on('error', error => {
      if (error.code === 'ECONNREFUSED') resolve(null);
      else reject(error);
    });
    request.end(token ? body : undefined);
  });
}

export async function stopWebService(directory, port) {
  const running = await serviceRequest(port);
  if (running === null) return false;
  if (typeof running.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(running.id)) {
    throw new Error(`${address(port)} 没有提供关闭接口。若正在运行旧版 Turn Files，请在它的终端按 Ctrl+C。`);
  }
  let token;
  try {
    token = fs.readFileSync(serviceFile(directory, port, running.id), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('此端口的 Turn Files 使用了另一份数据目录。请使用启动服务时的 CODEX_HOME 或 CODEX_TURN_FILES_DATA。');
  }
  const result = await serviceRequest(port, token);
  if (result !== null && result.stopped !== true) throw new Error('网页服务未接受关闭请求');
  return true;
}
