import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexHome } from '../plugin/store.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const catalogPath = path.join('.agents', 'plugins', 'marketplace.json');
const marketplace = 'turn-files-local';
const pluginName = 'turn-files';
const selector = `${pluginName}@${marketplace}`;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function codexCommand() {
  if (process.platform !== 'win32') return ['codex'];
  const found = spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true });
  const paths = (found.stdout ?? '').split(/\r?\n/).filter(Boolean);
  // npm's Windows shims point at this JavaScript entry point. Running it with Node avoids shell quoting.
  for (const match of paths) {
    if (path.extname(match).toLowerCase() === '.exe') return [match];
    const npmEntry = path.join(path.dirname(match), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(npmEntry)) return [process.execPath, npmEntry];
  }
  return ['codex.exe'];
}

function getCodex() {
  const [command, ...prefix] = codexCommand();
  return (...args) => {
    const result = spawnSync(command, [...prefix, ...args], { encoding: 'utf8', windowsHide: true, timeout: 45_000 });
    if (result.error?.code === 'ENOENT') throw new Error('找不到 Codex CLI。请先安装 Codex 并确认 codex --version 可运行。');
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || 'Codex CLI 执行失败');
    return result.stdout;
  };
}

function writeCatalog(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = fs.mkdtempSync(path.join(path.dirname(file), '.turn-files-'));
  try {
    const stagedFile = path.join(temporary, 'marketplace.json');
    fs.writeFileSync(stagedFile, content);
    fs.renameSync(stagedFile, file);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function stagePlugin(marketRoot, version) {
  const versions = path.join(marketRoot, 'versions');
  fs.mkdirSync(versions, { recursive: true });
  const destination = path.join(versions, version);
  if (fs.existsSync(destination)) return;
  const staging = fs.mkdtempSync(path.join(versions, '.stage-'));
  try {
    const stagedPlugin = path.join(staging, 'plugin');
    fs.cpSync(path.join(source, 'plugin'), stagedPlugin, { recursive: true });
    try {
      fs.renameSync(stagedPlugin, destination);
    } catch (error) {
      if (!fs.existsSync(destination)) throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function onlyTurnFiles(root) {
  try {
    const existing = readJson(path.join(root, catalogPath));
    const [plugin] = existing.plugins;
    if (existing.name !== marketplace || existing.plugins.length !== 1 || plugin.name !== pluginName || plugin.source?.source !== 'local') return false;
    const manifestPath = path.resolve(root, plugin.source.path, '.codex-plugin', 'plugin.json');
    return readJson(manifestPath).name === pluginName;
  } catch {
    return false;
  }
}

function registeredMarketplace(run) {
  return JSON.parse(run('plugin', 'marketplace', 'list', '--json')).marketplaces.find(item => item.name === marketplace);
}

export function installPlugin() {
  const run = getCodex();
  const packageInfo = readJson(path.join(source, 'package.json'));
  const { version } = readJson(path.join(source, 'plugin', '.codex-plugin', 'plugin.json'));
  if (version !== packageInfo.version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('npm 包与 Codex 插件版本不一致');
  const marketRoot = path.join(codexHome(), 'turn-files-marketplace');
  const existing = registeredMarketplace(run);
  const changingSource = existing && path.relative(existing.root, marketRoot) !== '';
  if (changingSource && !onlyTurnFiles(existing.root)) {
    throw new Error(`发现同名的自定义插件来源 ${existing.root}。请先在 Codex 的插件来源中处理名称冲突，再运行 setup。`);
  }
  stagePlugin(marketRoot, version);
  const packageCatalog = readJson(path.join(source, catalogPath));
  packageCatalog.plugins[0].source.path = `./versions/${version}`;
  const managedCatalog = path.join(marketRoot, catalogPath);
  const previousCatalog = fs.existsSync(managedCatalog) ? fs.readFileSync(managedCatalog, 'utf8') : null;
  writeCatalog(managedCatalog, `${JSON.stringify(packageCatalog, null, 2)}\n`);
  let removedOldSource = false;
  let addedManagedSource = false;
  try {
    if (changingSource) {
      run('plugin', 'marketplace', 'remove', marketplace);
      removedOldSource = true;
    }
    if (!existing || changingSource) {
      run('plugin', 'marketplace', 'add', marketRoot, '--json');
      addedManagedSource = true;
    }
    const installed = JSON.parse(run('plugin', 'add', selector, '--json'));
    if (installed.version !== version) throw new Error(`请求安装 ${version}，Codex 返回的已安装版本为 ${installed.version}。`);
  } catch (error) {
    try {
      if (addedManagedSource) run('plugin', 'marketplace', 'remove', marketplace);
      if (previousCatalog !== null) writeCatalog(managedCatalog, previousCatalog);
      if (removedOldSource) {
        run('plugin', 'marketplace', 'add', existing.root, '--json');
        run('plugin', 'add', selector, '--json');
      }
    } catch (rollback) {
      throw new Error(`${error.message}\n恢复此前的插件来源时也遇到问题。${rollback.message}`);
    }
    throw error;
  }
  console.log(`已安装 Turn Files ${version}`);
}

export function uninstallPlugin({ quiet = false } = {}) {
  const run = getCodex();
  const existing = registeredMarketplace(run);
  run('plugin', 'remove', selector, '--json');
  if (existing && onlyTurnFiles(existing.root)) run('plugin', 'marketplace', 'remove', marketplace);
  if (!quiet) {
    console.log('已卸载 Codex 中的 Turn Files。回合历史仍可用 turn-files serve 查看。');
    console.log('如有正在使用插件的 Codex 会话，请重新打开 Codex。');
  }
}

export function registerMcp({ command, args, env }) {
  const run = getCodex();
  run('mcp', 'add', 'turn-files', '--env', `CODEX_TURN_FILES_DATA=${env.CODEX_TURN_FILES_DATA}`, '--', command, ...args);
  console.log('已将 turn-files MCP 添加到 Codex。重新打开 Codex 后可调用。');
}
