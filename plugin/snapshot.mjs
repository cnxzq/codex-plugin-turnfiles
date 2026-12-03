import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_FILES = 25_000;
const MAX_TEXT = 128 * 1024;
const MAX_TEXT_TOTAL = 16 * 1024 * 1024;
const MAX_HASH_FILE = 16 * 1024 * 1024;
const MAX_HASH_TOTAL = 256 * 1024 * 1024;
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ignoredDirectories = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__']);
const plainIgnoredDirectories = new Set(['dist', 'build', 'target', '.cache', '.next', 'coverage']);

export function git(args, cwd, options = {}) {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const name of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG.*|EXTERNAL_DIFF|DIFF_OPTS|CEILING_DIRECTORIES)$/i.test(name)) {
      delete env[name];
    }
  }
  if (options.isolated) {
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  }
  const result = spawnSync('git', args, {
    cwd, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: options.timeout ?? 5000,
  });
  if (result.error) throw result.error;
  return result;
}

export function workspaceFor(directory) {
  const cwd = fs.realpathSync(directory);
  if (!fs.statSync(cwd).isDirectory()) throw new Error('请选择工作区目录');
  const result = git(['rev-parse', '--show-toplevel'], cwd);
  if (result.status === 0) {
    const root = fs.realpathSync(result.stdout.toString('utf8').replace(/\r?\n$/, ''));
    return { root, mode: 'git' };
  }
  if (!result.stderr.toString().includes('not a git repository')) {
    throw new Error(result.stderr.toString().trim() || '无法识别工作区');
  }
  return { root: cwd, mode: 'directory' };
}

export function contains(root, item) {
  const relative = path.relative(root, item);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function ignored(name, mode) {
  const lower = name.toLowerCase();
  return ignoredDirectories.has(lower) ||
    (mode === 'directory' && plainIgnoredDirectories.has(lower)) ||
    /^\.env(?:\.|$)|^\.envrc$|^\.npmrc$|^\.netrc$|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|\.(?:pem|key|pfx|p12)$/i.test(name);
}

function* pathsInDirectory(root, prefix, checkTime, stateDirectory) {
  checkTime();
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    if (ignored(entry.name, 'directory')) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (contains(stateDirectory, path.join(root, relative))) continue;
    if (entry.isDirectory()) yield* pathsInDirectory(root, relative, checkTime, stateDirectory);
    else yield relative;
  }
}

function gitPaths(root, timeout, stats) {
  const result = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root, { timeout });
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || '无法列出 Git 文件');
  const names = new Set();
  let start = 0;
  for (let end = result.stdout.indexOf(0); end !== -1; end = result.stdout.indexOf(0, start)) {
    try {
      const name = decode.decode(result.stdout.subarray(start, end));
      if (!name.split('/').some(part => ignored(part, 'git'))) names.add(name);
    } catch {
      stats.unreadable += 1;
    }
    start = end + 1;
  }
  return names;
}

function metadata(stat) {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode & 0o111n}`;
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function textContent(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return decode.decode(bytes);
  } catch {
    return null;
  }
}

function readEntry(full, stat, stats) {
  if (stat.isSymbolicLink()) {
    const bytes = fs.readlinkSync(full, { encoding: 'buffer' });
    const text = textContent(bytes);
    return { kind: 'link', digest: hash(bytes), stat: metadata(stat), text, note: text === null ? 'binary' : null };
  }
  if (!stat.isFile()) return null;
  const size = Number(stat.size);
  const entry = { kind: 'file', digest: null, stat: metadata(stat), exec: Number(stat.mode & 0o111n), text: null, note: 'limit' };
  if (size > MAX_HASH_FILE || stats.hashed + size > MAX_HASH_TOTAL) {
    stats.metadata += 1;
    return entry;
  }
  const handle = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const before = fs.fstatSync(handle, { bigint: true });
    if (!before.isFile() || before.ino !== stat.ino || metadata(before) !== entry.stat) return { kind: 'unknown' };
    const bytes = Buffer.allocUnsafe(size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(handle, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== size || metadata(fs.fstatSync(handle, { bigint: true })) !== entry.stat) return { kind: 'unknown' };
    const contents = bytes.subarray(0, used);
    stats.hashed += used;
    entry.digest = hash(contents);
    if (used <= MAX_TEXT && stats.text + used <= MAX_TEXT_TOTAL) {
      entry.text = textContent(contents);
      entry.note = entry.text === null ? 'binary' : null;
      if (entry.text !== null) stats.text += used;
    }
    return entry;
  } finally {
    fs.closeSync(handle);
  }
}

export function snapshot({ root, mode }, stateDirectory, timeLimit = 22_000) {
  const deadline = Date.now() + timeLimit;
  function checkTime() {
    if (Date.now() >= deadline) throw new Error('工作区扫描超时');
  }
  const stats = { hashed: 0, text: 0, unreadable: 0, metadata: 0 };
  const source = mode === 'git'
    ? gitPaths(root, Math.min(5000, timeLimit), stats)
    : pathsInDirectory(root, '', checkTime, stateDirectory);
  const entries = [];
  let visited = 0;
  const parents = new Map();
  for (const relative of source) {
    checkTime();
    if (++visited > MAX_FILES) throw new Error(`工作区扫描超过 ${MAX_FILES} 条文件路径`);
    if (relative.split('/').some(part => part === '' || part === '..' || part === '.')) continue;
    const full = path.resolve(root, relative);
    if (!contains(root, full) || contains(stateDirectory, full)) continue;
    const parent = path.dirname(full);
    try {
      if (!parents.has(parent)) parents.set(parent, path.relative(fs.realpathSync(parent), parent) === '');
      if (!parents.get(parent)) continue;
      const value = readEntry(full, fs.lstatSync(full, { bigint: true }), stats);
      if (value?.kind === 'unknown') stats.unreadable += 1;
      if (value) entries.push([relative, value]);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      stats.unreadable += 1;
      entries.push([relative, { kind: 'unknown' }]);
    }
  }
  return { entries, stats };
}

export function compare(before, after) {
  const left = new Map(before.entries);
  const right = new Map(after.entries);
  const files = [];
  for (const name of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const old = left.get(name);
    const next = right.get(name);
    if (old?.kind === 'unknown' || next?.kind === 'unknown') continue;
    if (old && next && old.kind === next.kind && old.exec === next.exec) {
      const equal = old.digest && next.digest ? old.digest === next.digest : old.stat === next.stat;
      if (equal) continue;
    }
    files.push({ name, status: !old ? 'added' : !next ? 'deleted' : 'modified', old, next });
  }
  return {
    files,
    warnings: {
      unreadable: before.stats.unreadable + after.stats.unreadable,
      metadata: before.stats.metadata + after.stats.metadata,
    },
  };
}
