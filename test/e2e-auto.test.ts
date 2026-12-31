import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, test } from 'vitest';
import { CLI, sandbox } from './sandbox.ts';

test('a chat learns in the same call that its change was applied, was held back, or waits', async () => {
  const { root, env, cli } = sandbox();
  cli('share', root, '--as', 'notes', '--propose');
  const review = spawn(process.execPath, [CLI, 'review', '--port', '18768', '--no-open'], { env });
  let out = '';
  review.stdout.on('data', (d) => (out += d));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'stdio'], env, stderr: 'ignore' }));
  const add = async (name: string, content = 'x\n') => {
    const { content: blocks } = await client.callTool({ name: 'propose_changes', arguments: { title: 'Add', files: [{ path: `notes/${name}`, base_sha256: null, content }] } });
    return JSON.parse((blocks as { text: string }[])[0]!.text) as { status: string; explanation: string; next?: string };
  };
  try {
    await expect.poll(() => out, { timeout: 40_000 }).toContain('/login?key=');
    const origin = 'http://127.0.0.1:18768';
    const login = await fetch(/http:\S+/.exec(out)![0], { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const page = await (await fetch(`${origin}/folder/notes`, { headers: { cookie } })).text();
    const token = /name="token" value="([^"]+)"/.exec(page)![1]!;
    await fetch(`${origin}/folder/notes/access`, { method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({ token, access: 'auto' }) });
    expect(cli('folders').stdout).toContain('notes  automatic');

    expect(await add('new.ts')).toMatchObject({ status: 'applied', explanation: expect.stringMatching(/^It was applied\..*Applied automatically\.$/) });
    expect(readFileSync(path.join(root, 'new.ts'), 'utf8')).toBe('x\n');
    expect(await add('package.json', '{}\n')).toMatchObject({ status: 'pending', explanation: expect.stringContaining('Not applied automatically'), next: expect.stringContaining('/change/') });
    expect(existsSync(path.join(root, 'package.json'))).toBe(false);

    review.kill();
    await once(review, 'exit');
    expect(await add('later.ts'), 'nothing runs that could apply it').toMatchObject({ status: 'pending', explanation: expect.stringMatching(/by itself, without asking/) });
    expect(existsSync(path.join(root, 'later.ts'))).toBe(false);
  } finally {
    await client.close();
    if (review.exitCode === null && review.signalCode === null) {
      review.kill();
      await once(review, 'exit');
    }
  }
}, 90_000);
