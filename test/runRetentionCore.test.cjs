const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getRelatedRunFilePaths, pruneRunFiles } = require('../out/runRetentionCore');

test('pruning preserves a demo claimed during enumeration, then removes its complete file set', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cmsis-retention-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const demo = path.join(root, 'create-demo-old.md');
  const newest = path.join(root, 'new.md');
  const vanished = path.join(root, 'deleted.md');
  const files = getRelatedRunFilePaths(demo);
  assert.ok(files.includes(demo + '.demo.failure.json'));
  assert.ok(files.includes(demo + '.demo.failure.png'));
  await Promise.all([...files, newest, vanished].map((file) => fs.writeFile(file, 'fixture')));
  await fs.utimes(demo, 10, 10);
  const pending = new Set();
  const stat = fs.stat;
  const hook = t.mock.method(fs, 'stat', async (file, ...args) => {
    if (file === demo) pending.add(demo);
    if (file === vanished) await fs.unlink(vanished);
    return stat(file, ...args);
  });
  await pruneRunFiles(root, 1, pending);
  for (const file of files) await fs.access(file);
  hook.mock.restore();
  pending.delete(demo);
  await pruneRunFiles(root, 1, pending);
  assert.deepEqual(await fs.readdir(root), ['new.md']);
});
