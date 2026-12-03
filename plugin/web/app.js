const get = id => document.getElementById(id);
const stateNames = { running: '进行中', completed: '已完成', interrupted: '已中断', incomplete: '记录不完整' };
const changeNames = { added: '新增', modified: '修改', deleted: '删除' };
const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const directoryName = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const systemTheme = matchMedia('(prefers-color-scheme: dark)');

function applyTheme() {
  const selection = get('theme').value;
  document.documentElement.dataset.theme = selection === 'system' ? (systemTheme.matches ? 'dark' : 'light') : selection;
}

try {
  const savedTheme = localStorage.getItem('turn-files-theme');
  if (['light', 'dark'].includes(savedTheme)) get('theme').value = savedTheme;
} catch {
  // The page can still be used if the browser disallows local storage.
}
get('theme').addEventListener('change', () => {
  applyTheme();
  try {
    localStorage.setItem('turn-files-theme', get('theme').value);
  } catch {
    // Keep the selected theme for this page even without persistence.
  }
});
systemTheme.addEventListener('change', applyTheme);
applyTheme();

let epoch = 0;
let project = '';
let turnId = /^[a-f0-9]{64}$/.test(location.hash.slice(1)) ? location.hash.slice(1) : '';
let fileName = '';
let latest = true;
let appliedHistory = '';
let appliedFiles = '';
let appliedPatch = '';
let archivedDetail;
let archivedPatch;
let controller;
let refreshTimer;
let emptyKey;
let workspaceKey;
let workspaceMutation = false;

function element(tag, content, className = '') {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}

async function load(url, signal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

function showNote(id, text) {
  get(id).textContent = text;
  get(id).hidden = !text;
}

function showEmpty(data, problem = '') {
  const empty = get('empty');
  const visible = (data.workspaces ?? []).filter(item => !project || item.root === project);
  const enabled = visible.filter(item => item.enabled);
  const key = JSON.stringify([Boolean(problem), visible]);
  if (key === emptyKey) return;
  emptyKey = key;
  if (problem) {
    empty.replaceChildren(
      element('h2', '无法读取本地记录'),
      element('p', '确认网页服务正在运行，再点击右上角的「刷新」。'),
      element('code', 'turn-files serve'),
    );
    return;
  }
  if (!enabled.length) {
    const manage = element('button', '管理工作区', 'manage-button');
    manage.type = 'button';
    manage.addEventListener('click', () => {
      get('workspace-panel').open = true;
      get(project ? 'workspace-list' : 'workspace-directory').scrollIntoView({ block: 'nearest' });
    });
    empty.replaceChildren(
      element('h2', visible.length ? '监听已停止' : '启用工作区记录'),
      element('p', visible.length ? '恢复后，Codex 的新回合会继续记录。' : '在「工作区监听」中添加项目目录，再在 Codex 的「设置 → Hooks」审核 Turn Files。使用 CLI 时输入 /hooks。'),
      manage,
    );
    return;
  }
  const names = enabled.map(item => directoryName(item.root)).join('、');
  empty.replaceChildren(
    element('h2', '等待第一轮记录'),
    element('p', `已启用的工作区  ${names}`),
    element('p', '首次安装或更新后，请在 Codex 的「设置 → Hooks」审核 Turn Files。使用 CLI 时输入 /hooks。'),
    element('p', '在已启用的项目里发起新回合，文件变更会自动出现。'),
  );
}

async function changeWorkspace(action, root) {
  if (workspaceMutation) return;
  workspaceMutation = true;
  const submit = get('workspace-form').querySelector('button');
  submit.disabled = true;
  showNote('workspace-message', '正在保存…');
  try {
    const response = await fetch('/api/workspaces', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, root }), signal: AbortSignal.timeout(12_000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (action === 'add') {
      get('workspace-directory').value = '';
      project = '';
      latest = true;
    }
    showNote('workspace-message', action === 'pause' ? '已停止监听，历史记录仍可查看。' : '已启用，新的回合将自动记录。');
    showWorkspaceSettings(result.workspaces);
    void refresh();
  } catch (error) {
    showNote('workspace-message', error.message);
  } finally {
    workspaceMutation = false;
    submit.disabled = false;
  }
}

async function uninstallPlugin() {
  if (!window.confirm('卸载 Codex 中的 Turn Files？已保存的历史仍可在此网页查看。')) return;
  const button = get('uninstall');
  button.disabled = true;
  showNote('uninstall-message', '正在卸载…');
  try {
    const response = await fetch('/api/installation', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'uninstall', confirm: true }), signal: AbortSignal.timeout(60_000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    get('uninstall-panel').hidden = true;
    showNote('uninstall-message', '已卸载。重新打开 Codex 后停止记录。历史仍可浏览。');
  } catch (error) {
    showNote('uninstall-message', error.message);
  } finally {
    button.disabled = false;
  }
}

function showWorkspaceSettings(workspaces) {
  const key = JSON.stringify(workspaces);
  if (key === workspaceKey) return;
  if (workspaceKey === undefined && !workspaces.length) get('workspace-panel').open = true;
  workspaceKey = key;
  const enabled = workspaces.filter(item => item.enabled).length;
  const paused = workspaces.length - enabled;
  get('workspace-count').textContent = `${enabled} 监听中 · ${paused} 已停止`;
  const list = get('workspace-list');
  list.replaceChildren();
  for (const workspace of workspaces) {
    const row = element('div', '', 'workspace-row');
    const name = element('strong', directoryName(workspace.root));
    const fullPath = element('div', workspace.root, 'workspace-location');
    const status = element('span', workspace.enabled ? '监听中' : '已停止', `state ${workspace.enabled ? 'running' : ''}`);
    const button = element('button', workspace.enabled ? '停止' : '恢复');
    button.type = 'button';
    button.setAttribute('aria-label', `${button.textContent} ${name.textContent} 的监听`);
    button.addEventListener('click', () => changeWorkspace(workspace.enabled ? 'pause' : 'resume', workspace.root));
    const actions = element('div', '', 'workspace-controls');
    actions.append(status, button);
    row.append(name, fullPath, actions);
    list.append(row);
  }
}

function showPatch(file, text = '') {
  const key = JSON.stringify([fileName, file, text]);
  if (key === appliedPatch) return;
  appliedPatch = key;
  get('filename').textContent = fileName || '文件差异';
  get('filename').title = fileName;
  const patch = get('patch');
  patch.replaceChildren();
  if (text || !file) {
    patch.append(element('p', text, 'quiet'));
    return;
  }
  const type = kind => kind === 'link' ? '符号链接' : '常规文件';
  if (file.oldKind === 'link' || file.newKind === 'link') {
    const kinds = [file.oldKind, file.newKind].filter(Boolean).map(type);
    patch.append(element('p', `类型 ${kinds.join(' → ')}`, 'diff-note'));
  }
  if (file.oldMode !== undefined && file.newMode !== undefined && file.oldMode !== file.newMode) {
    const mode = bits => (bits ? '可执行' : '不可执行');
    patch.append(element('p', `权限 ${mode(file.oldMode)} → ${mode(file.newMode)}`, 'diff-note'));
  }
  if (!file.patch) {
    const note = { binary: '二进制文件或非 UTF-8 文本。', limit: '文件或工作区超出文本保存上限。' }[file.note];
    patch.append(element('p', note || '文件内容没有可显示的文本差异。', 'quiet'));
    return;
  }
  const lines = document.createDocumentFragment();
  let before = 0;
  let after = 0;
  for (const line of file.patch.replace(/\n$/, '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    const marker = line[0];
    const row = element('div', '', 'diff-line');
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      row.classList.add('hunk');
    } else if (marker === '+') row.classList.add('added');
    else if (marker === '-') row.classList.add('deleted');
    row.append(
      element('span', marker === ' ' || marker === '-' ? before++ : '', 'line-number'),
      element('span', marker === ' ' || marker === '+' ? after++ : '', 'line-number'),
      element('code', line.replace(/\r$/, '')),
    );
    lines.append(row);
  }
  patch.append(lines);
}

function showHistory(data, turns) {
  const roots = [...new Set([...data.workspaces.map(item => item.root), ...data.turns.map(item => item.root)])];
  const key = JSON.stringify([roots, turns, project, turnId]);
  if (key === appliedHistory) return;
  appliedHistory = key;
  const projectList = get('project');
  projectList.replaceChildren(new Option('所有工作区', ''));
  for (const root of roots) {
    const option = new Option(directoryName(root), root);
    option.title = root;
    projectList.add(option);
  }
  projectList.value = project;
  const list = get('turns');
  const previousScroll = list.scrollTop;
  list.replaceChildren();
  if (!turns.length) list.append(element('p', '暂无回合记录。', 'quiet'));
  for (const turn of turns) {
    const button = element('button', '', 'turn');
    button.type = 'button';
    button.setAttribute('aria-current', String(turn.id === turnId));
    const label = element('strong', directoryName(turn.root));
    label.title = turn.root;
    const meta = element('span', '', 'history-meta');
    meta.append(element('span', clock.format(turn.started)), element('span', stateNames[turn.status], `state ${turn.status}`));
    const counts = turn.counts;
    if (counts) meta.append(element('span', `+${counts.added}  ~${counts.modified}  −${counts.deleted}`, 'mini-counts'));
    button.append(label, meta);
    button.addEventListener('click', () => {
      latest = false;
      selectTurn(turn.id);
      refresh();
    });
    list.append(button);
  }
  list.scrollTop = previousScroll;
}

function selectTurn(id) {
  if (id !== turnId) fileName = '';
  turnId = id;
  const url = `${location.pathname}${turnId ? `#${turnId}` : ''}`;
  history.replaceState(null, '', url);
}

function showDetail(turn) {
  const time = clock.format(turn.started);
  get('time').textContent = turn.finished ? `${time} → ${clock.format(turn.finished)}` : time;
  get('state').textContent = stateNames[turn.status];
  get('state').className = `state ${turn.status}`;
  get('workspace').textContent = directoryName(turn.root);
  get('workspace-path').textContent = `${turn.root} · 会话 ${turn.session.slice(-8)} · 回合 ${turn.turn.slice(-8)}`;
  get('workspace-path').title = `${turn.root}\n${turn.session}\n${turn.turn}`;
  const counts = Object.entries(changeNames).map(([status, label]) => {
    const node = element('div', '', `count ${status}`);
    node.append(element('strong', turn.counts?.[status] ?? '—'), element('span', label));
    return node;
  });
  get('counts').replaceChildren(...counts);
  const warnings = [turn.message];
  if (turn.liveError) warnings.push(`实时预览暂不可用。${turn.liveError}`);
  if (turn.warnings?.unreadable) warnings.push('部分路径无法读取或在扫描时改变，清单可能不完整。');
  if (turn.warnings?.metadata) warnings.push('部分大文件仅按文件大小和时间判断变更。');
  if (turn.status === 'running') warnings.push('实时预览会更新。回合结束后保存最终差异。');
  showNote('note', warnings.filter(Boolean).join(' '));
  if (!turn.files.some(file => file.name === fileName)) fileName = turn.files[0]?.name ?? '';
  const key = JSON.stringify([turn.id, turn.files, fileName, turn.status]);
  if (key === appliedFiles) return;
  appliedFiles = key;
  const list = get('files');
  const previousScroll = list.scrollTop;
  list.replaceChildren();
  if (!turn.files.length) {
    const message = turn.counts ? '当前没有文件变化。' : '没有可用的文件清单。';
    list.append(element('p', message, 'quiet'));
  }
  for (const file of turn.files) {
    const button = element('button', '', 'file');
    button.type = 'button';
    button.title = file.name;
    button.setAttribute('aria-current', String(file.name === fileName));
    button.append(element('span', changeNames[file.status], `file-status ${file.status}`), element('span', file.name));
    button.addEventListener('click', () => {
      fileName = file.name;
      showPatch(null, '正在读取差异…');
      refresh();
    });
    list.append(button);
  }
  list.scrollTop = previousScroll;
}

async function refresh() {
  clearTimeout(refreshTimer);
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const request = ++epoch;
  try {
    const data = await load('/api/turns', signal);
    if (request !== epoch) return;
    get('connection').textContent = '本地已连接';
    showWorkspaceSettings(data.workspaces);
    get('uninstall-panel').hidden = !data.canUninstall;
    const turns = project ? data.turns.filter(item => item.root === project) : data.turns;
    if (!turns.some(turn => turn.id === turnId) || latest) selectTurn(turns[0]?.id ?? '');
    showHistory(data, turns);
    get('empty').hidden = Boolean(turnId);
    get('detail').hidden = !turnId;
    if (!turnId) {
      showEmpty(data);
    } else {
      const url = `/api/turns/${turnId}`;
      const record = turns.find(item => item.id === turnId);
      const key = record.status === 'running' ? null : JSON.stringify([turnId, record.status, record.finished, record.message]);
      const turn = key && archivedDetail?.key === key ? archivedDetail.turn : await load(url, signal);
      if (request !== epoch) return;
      if (key && turn.status === record.status) archivedDetail = { key, turn };
      showDetail(turn);
      if (fileName) {
        const selected = fileName;
        const file = key && archivedPatch?.key === key && archivedPatch.path === selected
          ? archivedPatch.file : await load(`${url}/file?${new URLSearchParams({ path: selected })}`, signal);
        if (request !== epoch || selected !== fileName) return;
        if (key && turn.status === record.status) archivedPatch = { key, path: selected, file };
        showPatch(file);
      } else showPatch(null, '文件发生变化后，可在这里查看差异。');
    }
    showNote('problem', '');
  } catch (error) {
    if (request !== epoch) return;
    get('connection').textContent = '刷新未完成';
    showNote('problem', error.message);
    if (!turnId) showEmpty({}, error.message);
  } finally {
    if (request === epoch && !document.hidden) refreshTimer = setTimeout(refresh, 5000);
  }
}

if (turnId) latest = false;
get('project').addEventListener('change', event => {
  project = event.target.value;
  latest = true;
  selectTurn('');
  refresh();
});
get('refresh').addEventListener('click', refresh);
get('uninstall').addEventListener('click', uninstallPlugin);
get('workspace-form').addEventListener('submit', event => {
  event.preventDefault();
  const root = get('workspace-directory').value.trim();
  if (root) void changeWorkspace('add', root);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(refreshTimer);
  else refresh();
});
refresh();
