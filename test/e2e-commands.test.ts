import { spawn } from 'node:child_process';
import { renameSync } from 'node:fs';
import { expect, test } from 'vitest';
import { sandbox } from './sandbox.ts';

const { root, env, cli } = sandbox();

test('share, folders, unshare and their errors', () => {
  expect(cli('folders').stdout).toContain('No folder is shared');
  expect(cli('share', root)).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining('as "my-notes"') });
  expect(cli('share', root, '--as', 'notes')).toMatchObject({ status: 1, stderr: expect.stringContaining('unshare my-notes') });
  expect(cli('unshare', 'my-notes').status).toBe(0);
  expect(cli('share', root, '--as', 'notes', '--propose').stdout).toContain('Nothing changes until you approve');
  expect(cli('folders').stdout).toMatch(/^notes\s+propose\s+.*My notes/);
  expect(cli('doctor')).toMatchObject({ status: 0, stdout: expect.stringMatching(/ok +Folder "notes" \(propose\)[\s\S]*off +Chat websites are not set up/) });
  renameSync(root, `${root}2`);
  expect(cli('doctor')).toMatchObject({ status: 1, stdout: expect.stringContaining('problem  Folder "notes" is not there') });
  renameSync(`${root}2`, root);
  expect(cli('share')).toMatchObject({ status: 1, stderr: expect.stringContaining('Usage: tab2local share') });
  expect(cli('share', 'a', 'b').status).toBe(1);
  expect(cli('nope').stderr).toContain('There is no command "nope"');
  expect(cli('share', '--bogus')).toMatchObject({ status: 1, stderr: expect.not.stringMatching(/\n\s+at /) });
  expect(cli('review', '--port', '80').stderr).toContain('1024');
  expect(cli('undo', 'nope').stderr).toContain('There is no change');
  const connect = cli('connect').stdout;
  expect(connect).toContain(`--env "TAB2LOCAL_HOME=${env.TAB2LOCAL_HOME}" -- "`);
  expect(JSON.parse(connect.slice(connect.indexOf('{'), connect.lastIndexOf('}') + 1)).mcpServers.tab2local.env).toEqual({ TAB2LOCAL_HOME: env.TAB2LOCAL_HOME });
  expect(cli().stdout).toContain('tab2local review');
  for (const how of ['--no-open', '--background']) expect(cli('start', how), how).toMatchObject({ status: 1, stderr: expect.stringMatching(/tailscale\.com\/download[\s\S]*tab2local start --url https:\/\//) });
  for (const url of ['http://example.com', 'example', 'https://user:pw@example.com']) expect(cli('start', '--no-open', '--url', url).stderr, url).toContain('starts with https://');
  expect(cli('pair').stdout).toMatch(/^\s+[A-Z0-9]{4}-[A-Z0-9]{4}\n/);
  expect(cli('revoke').stdout).toContain('No app is connected');
  expect(cli('phone')).toMatchObject({ status: 1, stderr: expect.stringContaining('tab2local phone --url https://') });
  expect(cli('phone', '--url', 'http://pc.example.ts.net:8443').status).toBe(1);
  expect(cli('phone', '--url', 'https://pc.example.ts.net:8443/x').stdout).toMatch(/https:\/\/pc\.example\.ts\.net:8443\n[\s\S]*PIN {2}\d{3} \d{3}\n/);
  expect(cli('phone').stdout, 'it remembers the address').toContain('https://pc.example.ts.net:8443');
  expect(cli('phone', '--off').stdout).toContain('can no longer open');
}, 90_000); // About 30 starts of the program, 9 s on a quiet computer.

test('a port taken by another program is explained', async () => {
  const other = spawn(process.execPath, ['-e', "require('http').createServer((q,s)=>s.end('hi')).listen(18799,'127.0.0.1',()=>console.log('up'))"]);
  await new Promise((resolve) => other.stdout.once('data', resolve));
  try {
    expect(cli('review', '--no-open', '--port', '18799')).toMatchObject({ status: 1, stderr: expect.stringContaining('Port 18799 is used by another program') });
  } finally {
    other.kill();
  }
});
