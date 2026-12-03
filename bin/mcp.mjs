import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { dataDirectory, fileSummary, listWorkspaces, openStore, overview, publicTurn } from '../plugin/store.mjs';
import { createTurnReader, displayFile } from '../plugin/web.mjs';

const readOnly = { readOnlyHint: true, openWorldHint: false };
const key = z.string().regex(/^[a-f0-9]{64}$/).describe('Record ID returned by list_turns');
const offsetInput = z.number().int().min(0).default(0);

function reply(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

export async function startMcp() {
  const directory = dataDirectory();
  const read = createTurnReader(directory);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const server = new McpServer({ name: 'turn-files', version });

  async function withStore(empty, action) {
    if (!fs.existsSync(path.join(directory, 'records.sqlite'))) return empty();
    const db = openStore(directory);
    try {
      return await action(db);
    } finally {
      db.close();
    }
  }

  async function withTurn(id, action) {
    return withStore(
      () => { throw new Error('No Turn Files data yet.'); },
      async db => {
        const view = await read(db, id);
        if (!view) throw new Error('Turn not found or expired.');
        return action(view);
      },
    );
  }

  server.registerTool('list_workspaces', {
    description: 'List local Turn Files workspaces and whether recording is enabled or paused.', annotations: readOnly,
  }, () => withStore(() => reply({ workspaces: [] }), db => reply({ workspaces: listWorkspaces(db) })));

  server.registerTool('list_turns', {
    description: 'List recent Codex turns, newest first. Find a record ID for get_turn or get_file_diff.',
    annotations: readOnly,
    inputSchema: {
      workspace: z.string().optional().describe('Exact workspace root returned by list_workspaces'),
      session: z.string().optional().describe('Exact Codex session ID'),
      limit: z.number().int().min(1).max(100).default(20),
    },
  }, ({ workspace, session, limit }) => withStore(() => reply({ turns: [] }), db => {
    const visible = overview(db).turns.filter(turn => (!workspace || turn.root === workspace) && (!session || turn.session === session));
    return reply({ turns: visible.slice(0, limit) });
  }));

  server.registerTool('get_turn', {
    description: 'Get a saved or live turn and a page of file changes, including new, modified and deleted files.',
    annotations: readOnly,
    inputSchema: { id: key, offset: offsetInput, limit: z.number().int().min(1).max(500).default(100) },
  }, ({ id, offset, limit }) => withTurn(id, ({ row, result, liveError }) => {
    const summary = result ? fileSummary(result) : {};
    const total = result?.files.length ?? 0;
    const files = result?.files.slice(offset, offset + limit).map(({ name, status }) => ({ name, status })) ?? [];
    return reply({ ...publicTurn(row), ...summary, files, total, next_offset: offset + limit < total ? offset + limit : null, liveError });
  }));

  server.registerTool('get_file_diff', {
    description: 'Get unified diff hunks for one recorded file. Use the exact path from get_turn and page with next_offset.',
    annotations: readOnly,
    inputSchema: {
      id: key,
      path: z.string().min(1),
      offset: offsetInput,
      max_chars: z.number().int().min(256).max(65_536).default(16_384),
    },
  }, ({ id, path: name, offset, max_chars: length }) => withTurn(id, ({ result, liveError }) => {
    const file = result?.files.find(change => change.name === name);
    if (!file) throw new Error(liveError ?? 'File diff unavailable. Check get_turn for files and scan status.');
    const { patch = '', ...details } = displayFile(file, directory);
    let end = Math.min(offset + length, patch.length);
    const boundary = patch.charCodeAt(end);
    if (boundary >= 0xdc00 && boundary <= 0xdfff) end -= 1;
    return reply({ name, status: file.status, ...details, patch: patch.slice(offset, end), next_offset: end < patch.length ? end : null });
  }));

  await server.connect(new StdioServerTransport());
}
