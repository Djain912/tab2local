/** Runs one approve or undo with a planned failure. Usage: <data folder> <approve|undo> <id> <fault>:<n> */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const [dir, action, id, plan] = process.argv.slice(2) as [string, string, string, string];
const [fault, n] = plan.split(':') as [string, string];
let count = 0;

if (fault.startsWith('crash')) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const now = ++count === Number(n);
    if (now && fault === 'crash-before-rename') process.exit(99);
    rename(from, to);
    if (now) process.exit(99);
  };
} else if (fault === 'save-during-rename') {
  // An editor holds the file, so the rename fails. It saves its own text and lets go before the retry.
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (++count !== Number(n)) return rename(from, to);
    fs.writeFileSync(to, 'my own work');
    throw Object.assign(new Error('locked'), { code: 'EPERM' });
  };
} else {
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    if (++count === Number(n)) throw Object.assign(new Error(fault), { code: fault });
    write(file, data, options);
  };
}
syncBuiltinESMExports();

const { approve, undo } = await import('../src/core/apply.ts');
const { changeFiles, changeHash } = await import('../src/core/changes.ts');
const { openStore } = await import('../src/core/store.ts');
const store = openStore(dir);
const result = action === 'undo' ? undo(store, id) : approve(store, id, changeHash(changeFiles(store, id)));
console.log(JSON.stringify(result));
