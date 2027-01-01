/** Notices when the user copies a change out of a chat, so that they do not have to paste it anywhere. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { MAX_CHARS } from './core/answer.ts';

/**
 * Runs in Windows PowerShell, because Node.js cannot reach the clipboard. It asks Windows for the number of the last copy,
 * and only reads the text when that changed. Text that is not a change stays in there and is forgotten, and what a password
 * manager marks as private is not read at all. Chrome, Edge and their relatives add the address of the page. Only the name
 * of its website leaves the helper, because the rest can name the chat. It ends with the process that started it.
 */
const script = (parent: number) => `
$ErrorActionPreference = 'Stop'
$parent = [Diagnostics.Process]::GetProcessById(${parent})
Add-Type -AssemblyName System.Windows.Forms
$api = Add-Type -PassThru -Namespace Tab2Local -Name Clipboard -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();'
$last = $api::GetClipboardSequenceNumber()
while (-not $parent.WaitForExit(300)) {
  $now = $api::GetClipboardSequenceNumber()
  if ($now -eq $last) { continue }
  try {
    $text = ''
    if (-not [Windows.Forms.Clipboard]::ContainsData('ExcludeClipboardContentFromMonitorProcessing')) { $text = [Windows.Forms.Clipboard]::GetText() }
  } catch { continue }
  $last = $now
  if ($text.Length -le ${MAX_CHARS} -and $text.Contains('TAB2LOCAL ')) {
    $site = ''
    try {
      $source = [Windows.Forms.Clipboard]::GetData('Chromium internal source URL')
      if ($source) {
        $site = '?'
        $name = ([Uri][Text.Encoding]::UTF8.GetString($source.ToArray()).Trim([char]0)).Host
        if ($name) { $site = $name }
      }
    } catch { }
    [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)) + ' ' + $site)
  }
  $text = $null
}`;

/** Calls back with each copied text that may hold a change, until the returned function is called. What was copied before does not count. `site` is empty if the browser does not say where the text is from, and "?" if that place has no name. */
export function watchClipboard(onText: (text: string, site: string) => void): () => void {
  const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = spawn(program, ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script(process.pid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let isStopped = false;
  const fail = (reason: string) => {
    if (!isStopped) console.error(`Tab2Local cannot notice what you copy from a chat. You can paste it on the page of the reading link instead. ${reason}`);
    isStopped = true;
  };
  let problem = '';
  helper.stderr.on('data', (data) => (problem = `${problem}${data}`.slice(0, 500)));
  helper.on('error', (error) => fail(error.message)).on('exit', () => fail(problem.trim()));
  createInterface({ input: helper.stdout }).on('line', (line) => {
    const [text = '', site = ''] = line.split(' ');
    if (!isStopped) onText(Buffer.from(text, 'base64').toString('utf8'), site);
  });
  return () => {
    isStopped = true;
    helper.kill();
  };
}
