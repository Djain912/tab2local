import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, test } from 'vitest';
import { CLI, sandbox } from './sandbox.ts';

const { base, root, env, cli } = sandbox();

test('propose in one process, approve in another, undo from the terminal', async () => {
  cli('share', root, '--as', 'notes', '--propose');
  const review = spawn(process.execPath, [CLI, 'review', '--no-open', '--port', '18766'], { env });
  try {
    const link = await new Promise<string>((resolve, reject) => {
      let out = '';
      review.stdout.on('data', (d) => (out += d) && /(http:\S+)/.test(out) && resolve(/(http:\S+)/.exec(out)![1]!));
      review.stderr.on('data', (d) => reject(new Error(String(d))));
    });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'stdio'], env }));
    await client.callTool({ name: 'read_file', arguments: { path: 'notes/.env' } });
    await client.callTool({ name: 'search_files', arguments: { folder: 'notes', query: 'milk', by: 'content' } });
    const result = await client.callTool({ name: 'propose_changes', arguments: { title: 'New', files: [{ path: 'notes/new/idea.md', base_sha256: null, content: 'idea\n' }] } });
    const { change_id, next } = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(next).toContain(`http://127.0.0.1:18766/change/${change_id}`);

    const origin = new URL(link).origin;
    const login = await fetch(link, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const page = await (await fetch(`${origin}/change/${change_id}`, { headers: { cookie } })).text();
    const body = new URLSearchParams({ token: /name="token" value="([^"]+)"/.exec(page)![1]!, hash: /name="hash" value="([^"]+)"/.exec(page)![1]! });
    const approved = await fetch(`${origin}/change/${change_id}/approve`, { method: 'POST', body, headers: { cookie, origin }, redirect: 'manual' });
    expect(approved.status).toBe(303);
    expect(readFileSync(path.join(root, 'new', 'idea.md'), 'utf8')).toBe('idea\n');
    const status = await client.callTool({ name: 'get_change', arguments: { change_id } });
    expect((status.content as { text: string }[])[0]!.text).toContain('"status":"applied"');

    const second = JSON.parse(((await client.callTool({ name: 'propose_changes', arguments: { title: 'Again', files: [{ path: 'notes/b.md', base_sha256: null, content: 'b\n' }] } })).content as { text: string }[])[0]!.text).change_id;
    const form = new URLSearchParams({ token: body.get('token')!, message: 'Put it in idea.md' });
    await fetch(`${origin}/change/${second}/reject`, { method: 'POST', body: form, headers: { cookie, origin }, redirect: 'manual' });
    const answer = await client.callTool({ name: 'get_change', arguments: { change_id: second } });
    expect(JSON.parse((answer.content as { text: string }[])[0]!.text)).toMatchObject({ status: 'rejected', message_from_user: 'Put it in idea.md', explanation: expect.stringContaining('Do what the message says') });
    await client.close();

    expect(cli('review', '--no-open').stdout, 'a second start reuses the running page').toMatch(/already running[\s\S]*127\.0\.0\.1:18766/);
    expect(cli('undo', change_id)).toMatchObject({ status: 0, stdout: expect.stringContaining('Undone') });
    expect(existsSync(path.join(root, 'new'))).toBe(false);

    const log = readFileSync(path.join(base, 'data', 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(log).toContainEqual(expect.objectContaining({ by: 'user', action: 'approve', on: [change_id, 'notes/new/idea.md'], result: 'applied' }));
    expect(log).toContainEqual(expect.objectContaining({ by: 'ai: test', action: 'read_file', on: ['notes/.env'], result: 'refused' }));
    expect(JSON.stringify(log)).not.toContain('milk');
  } finally {
    // Windows holds the test folder until the process is gone.
    if (review.exitCode === null) {
      review.kill();
      await once(review, 'exit');
    }
  }
});
