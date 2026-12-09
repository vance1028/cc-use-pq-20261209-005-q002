import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Archive } from '../src/report/archive.js';
import { pageOf, summaryOf } from '../src/report/query.js';
import { run } from '../src/main.js';

const a = '72'.repeat(16);
const b = '7b'.repeat(16);

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'lensline-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, archive: new Archive(root) };
}

function report(session = a) {
  return {
    workload: 'calibration',
    evidence: { session, clock: 'monotonic-ns', events: 9 },
    counts: { complete: 3 },
    coverage: { state: 'complete', notices: [] },
    sampling: { totals: { segments: 0, points: 0, byStatus: {} }, lanes: [] },
    lanes: [{ lane: 1 }],
    calls: [
      { entrySeq: 2, lane: 1 },
      { entrySeq: 3, lane: 2 },
      { entrySeq: 4, lane: 1 },
    ],
    mappings: [{ instance: 1, loadSeq: 1 }],
    samples: [],
    sampleSegments: [],
    diagnostics: [],
    metrics: [],
  };
}

test('concurrent identical archives give one immutable receipt and many idempotent retries', async t => {
  const { archive, root } = await workspace(t);
  const reportA = report();
  const receipts = await Promise.all(Array.from({ length: 12 }, () => archive.store(reportA)));
  assert.equal(receipts.filter(row => !row.reused).length, 1);
  assert.equal(new Set(receipts.map(row => row.digest)).size, 1);
  assert.deepEqual(await readdir(root), [a + '.json']);
  const stored = await archive.read(a);
  assert.equal(stored.digest, receipts[0].digest);
  assert.deepEqual(stored.report, reportA);
});

test('competing reports for one session cannot replace the winning evidence', async t => {
  const { root, archive } = await workspace(t);
  const left = report();
  const right = { ...left, workload: 'different' };
  const attempts = await Promise.allSettled([archive.store(left), archive.store(right)]);
  const [winner] = attempts.filter(result => result.status === 'fulfilled');
  const [loser] = attempts.filter(result => result.status === 'rejected');
  assert.equal(loser.reason.code, 'SESSION_COLLISION');
  assert.equal((await archive.read(a)).digest, winner.value.digest);
  assert.deepEqual(await readdir(root), [a + '.json']);
  await archive.store(report(b));
  assert.deepEqual(await archive.list(), [a, b]);
});

test('read refuses altered bytes and a session copied to an incompatible filename', async t => {
  const { root, archive } = await workspace(t);
  await archive.store(report());
  const path = join(root, a + '.json');
  const raw = await readFile(path, 'utf8');
  await writeFile(path, raw.replace('calibration', 'altered-set'));
  await assert.rejects(archive.read(a), { code: 'ARCHIVE_DIGEST' });
  await writeFile(join(root, b + '.json'), raw);
  await assert.rejects(archive.read(b), { code: 'ARCHIVE_FORMAT' });
  await assert.rejects(archive.read('../not-a-session'), { code: 'SESSION' });
});

test('listing ignores staged files and bad identifiers without opening evidence', async t => {
  const { root, archive } = await workspace(t);
  const empty = new Archive(join(root, 'missing'));
  assert.deepEqual(await empty.list(), []);
  await writeFile(join(root, '.' + a + '-staging.tmp'), 'incomplete');
  await writeFile(join(root, 'bad.json'), 'foreign');
  await mkdir(join(root, b + '.json'));
  assert.deepEqual(await archive.list(), []);
});

test('lane pagination advances by evidence sequence and stays bound to the verified digest', async t => {
  const { archive } = await workspace(t);
  const receipt = await archive.store(report());
  const verified = await archive.read(a);
  const first = pageOf(verified, 'calls', { lane: 1, limit: 1 });
  assert.deepEqual(first.items, [{ entrySeq: 2, lane: 1 }]);
  assert.equal(first.nextAfter, 2);
  assert.equal(first.digest, receipt.digest);
  const last = pageOf(verified, 'calls', { lane: 1, after: first.nextAfter, limit: 1 });
  assert.deepEqual(last.items, [{ entrySeq: 4, lane: 1 }]);
  assert.equal(last.nextAfter, null);
  assert.equal(last.digest, first.digest);
  assert.equal(summaryOf(verified).mappingCount, 1);
});

test('diagnostics with the same sequence stay together across archive pages', () => {
  const source = report();
  source.diagnostics = [
    { seq: 5, lane: 3, code: 'unload-with-open-call' },
    { seq: 5, lane: 4, code: 'unload-with-open-call' },
    { seq: 7, lane: 3, code: 'orphan-exit' },
  ];
  const snapshot = { report: source, digest: 'receipt' };
  const page = pageOf(snapshot, 'diagnostics', { limit: 1 });
  assert.equal(page.items.length, 2);
  assert.equal(page.nextAfter, 5);
  assert.deepEqual(pageOf(snapshot, 'diagnostics', { after: 5 }).items, [source.diagnostics[2]]);
  assert.throws(() => pageOf(snapshot, 'mappings', { lane: 3 }), { code: 'QUERY' });
});

test('sampling views page by their own cursors and keep lane filters on points only', () => {
  const source = report();
  source.samples = [
    { sample: 1, segment: 1, lane: 1, seq: 2, timeNs: '2', pc: '0x10', resolution: { status: 'resolved' } },
    { sample: 2, segment: 1, lane: 2, seq: 3, timeNs: '3', pc: '0x11', resolution: { status: 'unmapped' } },
    { sample: 3, segment: 2, lane: 1, seq: 4, timeNs: '4', pc: '0x12', resolution: { status: 'resolved' } },
  ];
  source.sampleSegments = [
    { segment: 1, lane: 1, startSeq: 2, endSeq: 3, points: 1, byStatus: { resolved: 1 } },
    { segment: 2, lane: 2, startSeq: 4, endSeq: 5, points: 1, byStatus: { unmapped: 1 } },
  ];
  const snapshot = { report: source, digest: 'receipt' };
  const laneOne = pageOf(snapshot, 'samples', { lane: 1 });
  assert.deepEqual(laneOne.items.map(row => row.sample), [1, 3]);
  assert.equal(pageOf(snapshot, 'sampling').items.length, 2);
  assert.throws(() => pageOf(snapshot, 'sampling', { lane: 1 }), { code: 'QUERY' });
  assert.throws(() => pageOf(snapshot, 'unknown'), { code: 'QUERY' });
});

test('CLI rejects unknown, duplicate and malformed options before reading evidence', async t => {
  const { root } = await workspace(t);
  await assert.rejects(run(['import', '--store', root]), { code: 'ARGUMENTS' });
  await assert.rejects(run(['list', '--store', root, '--store', root]), { code: 'ARGUMENTS' });
  await assert.rejects(run(['list', '--store', root, '--unknown', 'x']), { code: 'ARGUMENTS' });
  await assert.rejects(run(['show', '--store', root]), { code: 'ARGUMENTS' });
  assert.match(await run(['--help']), /Lensline/u);
});
