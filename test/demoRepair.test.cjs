const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { renderWithRepairs } = require('../out/workflows/demoRepair');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-repair-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const storyboard = path.join(directory, 'saved.json');
  const prefix = path.join(directory, 'failure');
  const scene = { command: 'report.export', clicks: ['Export'], expected: 'Report saved', narration: 'Export the report and confirm Report saved.' };
  const original = JSON.stringify({ version: 1, scenes: [scene] });
  await fs.writeFile(storyboard, original);
  const fail = async (evidence) => {
    await fs.writeFile(prefix + '.json', JSON.stringify({
      phase: 'verify', scene: 1, command: scene.command, expected: scene.expected,
      message: 'could not click', target: 'Export', clickIndex: 0, ...evidence
    }));
    throw new Error('scene validation');
  };
  return { directory, storyboard, prefix, original, fail, dirty: () => false, progress() {}, suggest() { assert.fail('Unexpected model request'); } };
}

test('repair revalidates each correction, saving only the passing candidate', async t => {
  const f = await fixture(t);
  let attempts = 0;
  const notes = await renderWithRepairs({ ...f, record: async candidate => {
    assert.equal(await fs.readFile(f.storyboard, 'utf8'), f.original);
    const [scene] = JSON.parse(await fs.readFile(candidate, 'utf8')).scenes;
    attempts++;
    if (attempts === 1) return f.fail({ frames: [{ textSample: ['EXPORT'] }] });
    assert.deepEqual(scene.clicks, ['EXPORT']);
    if (attempts === 2) return f.fail({ message: 'expected text was already visible before the command', expectedControl: 'Status' });
    assert.equal(scene.expectedIn, 'Status');
    assert.equal(scene.expected, 'Report saved');
  } });
  assert.equal(attempts, 3);
  assert.equal(notes.length, 2);
  assert.equal(JSON.parse(await fs.readFile(f.storyboard, 'utf8')).scenes[0].expectedIn, 'Status');
});

test('model corrections must use observed labels; repeated and unsupported repairs preserve the original', async t => {
  const f = await fixture(t);
  let attempts = 0;
  await assert.rejects(renderWithRepairs({ ...f,
    record: async () => { attempts++; return f.fail({ frames: [{ nearbyLabels: [], textSample: ['Save report'] }] }); },
    suggest: async () => JSON.stringify({ clicks: ['Save report'], expected: 'Report saved' })
  }), /scene validation/);
  assert.equal(attempts, 2);
  assert.equal(await fs.readFile(f.storyboard, 'utf8'), f.original);
});

test('a concurrent user edit wins over a repaired storyboard', async t => {
  const f = await fixture(t);
  let first = true;
  await assert.rejects(renderWithRepairs({ ...f, record: async () => {
    if (first) { first = false; return f.fail({ frames: [{ textSample: ['EXPORT'] }] }); }
    await fs.writeFile(f.storyboard, 'user edit');
  } }), /changed during rendering/);
  assert.equal(await fs.readFile(f.storyboard, 'utf8'), 'user edit');
});

test('a continuation keeps both original scenes and all their checks, and cannot widen across unrelated commands', async t => {
  const f = await fixture(t);
  const draft = JSON.parse(f.original);
  const previous = draft.scenes[0];
  draft.scenes.push({ ...previous, clicks: ['View'], narration: 'Inspect the exported file.', expected: 'report.pdf' });
  await fs.writeFile(f.storyboard, JSON.stringify(draft));
  let attempts = 0;
  const notes = await renderWithRepairs({ ...f, record: async candidate => {
    if (!attempts++) return f.fail({ scene: 2, expected: 'report.pdf', message: 'expected text was already visible before the command' });
    const saved = JSON.parse(await fs.readFile(candidate, 'utf8'));
    assert.deepEqual(saved.scenes, [previous, { ...draft.scenes[1], verifyFrom: 1 }]);
  } });
  assert.equal(notes.length, 1);
  previous.command = 'report.preview';
  await fs.writeFile(f.storyboard, JSON.stringify(draft));
  await assert.rejects(renderWithRepairs({ ...f, record: () => f.fail({ scene: 2, expected: 'report.pdf',
    message: 'expected text was already visible before the command' }) }), /scene validation/);
});
