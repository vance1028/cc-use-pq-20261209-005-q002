import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileWorkload, insertLoss, recordWorkload, shiftClock, withSampling } from '../tests/fixtures/native-workload.js';

const root = await mkdtemp(join(tmpdir(), 'lensline-acceptance-'));
const store = join(root, 'archive');
const goodA = '1'.repeat(32);
const goodB = '2'.repeat(32);
const gap = '3'.repeat(32);
const sampledA = '4'.repeat(32);
const sampledB = '5'.repeat(32);
const cli = (command, ...args) => JSON.parse(execFileSync(
  process.execPath, ['src/main.js', command, '--store', store, ...args], { encoding: 'utf8' },
));
const intake = input => [
  '--capture', input.capture, '--catalog', input.catalog, '--workload', input.workload,
];

try {
  const workload = await compileWorkload(root);
  const baseline = await recordWorkload(root, workload, 0, goodA);
  const candidate = await recordWorkload(root, workload, 1, goodB);
  const damaged = await recordWorkload(root, workload, 0, gap, insertLoss);
  assert.deepEqual(baseline.values, [108, 108]);
  assert.deepEqual(candidate.values, [116, 116]);

  const first = cli('ingest', ...intake(baseline));
  const second = cli('ingest', ...intake(candidate));
  const damagedResult = cli('ingest', ...intake(damaged));
  assert.equal(first.coverage.state, 'complete');
  assert.equal(second.coverage.state, 'complete');
  assert.equal(damagedResult.coverage.state, 'qualified');

  const retry = cli('ingest', ...intake(baseline));
  assert.equal(retry.reused, true);
  assert.equal(retry.digest, first.digest);
  const map = cli('read', '--session', goodA, '--view', 'mappings').items[0];
  assert.equal(BigInt(map.bias), baseline.events[0].bias);
  assert.equal(map.digest, workload.variants[0].digest);
  const calls = cli('read', '--session', goodA, '--view', 'calls').items;
  assert.equal(calls.length, 8);
  assert.equal(calls[1].resolution.symbol.name, 'calibrate');
  assert.equal(calls[1].parentSeq, calls[0].entrySeq);
  const children = calls.filter(call => call.parentSeq === calls[0].entrySeq);
  assert.equal(
    BigInt(calls[0].inclusiveNs) - BigInt(calls[0].exclusiveNs),
    children.reduce((total, call) => total + BigInt(call.inclusiveNs), 0n),
  );

  const validComparison = cli('compare', '--baseline', goodA, '--candidate', goodB);
  assert.deepEqual(validComparison.groups.map(group => group.status), ['comparable', 'comparable']);
  const qualifiedComparison = cli('compare', '--baseline', goodA, '--candidate', gap);
  assert.ok(qualifiedComparison.groups.every(group => group.status === 'evidence-limited'));
  const diagnoses = cli('read', '--session', gap, '--view', 'diagnostics').items;
  const partial = cli('read', '--session', gap, '--view', 'calls').items;
  assert.ok(diagnoses.some(row => row.code === 'reported-loss' && row.dropped === 3));
  assert.ok(partial.some(call => call.status === 'capture-loss' && call.inclusiveNs === null));
  assert.ok(partial.some(call => call.call === 20 && call.status === 'complete'));

  const broken = join(root, 'truncated.ctrc');
  await writeFile(broken, (await readFile(baseline.capture)).subarray(0, -5));
  const rejected = spawnSync(process.execPath, [
    'src/main.js', 'ingest', '--store', store, ...intake({ ...baseline, capture: broken }),
  ], { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).code, 'TRUNCATED');

  const mixedA = await recordWorkload(root, workload, 0, sampledA, withSampling(2000, [1, 2, 3]));
  const mixedB = await recordWorkload(root, workload, 1, sampledB, withSampling(8000, [1, 2]));
  const mixedReceiptA = cli('ingest', ...intake(mixedA));
  const mixedReceiptB = cli('ingest', ...intake(mixedB));
  assert.equal(mixedReceiptA.counts.calls, 8);
  assert.equal(mixedReceiptA.counts.complete, 8);
  assert.equal(mixedReceiptA.sampleCount, 3);
  const segment = cli('read', '--session', sampledA, '--view', 'sampling').items[0];
  assert.equal(segment.points, 3);
  assert.equal(segment.byStatus.resolved, 3);
  assert.equal(segment.closedBy, null);
  const points = cli('read', '--session', sampledA, '--view', 'samples').items;
  assert.equal(points.length, 3);
  assert.ok(points.every(point => point.resolution.status === 'resolved'));
  const verify = cli('verify', '--session', sampledA,
    '--capture', mixedA.capture, '--catalog', mixedA.catalog);
  assert.equal(verify.status, 'verified-replay');
  assert.equal(verify.samplingPoints, 3);
  assert.equal(verify.samplingSegments, 1);

  const alignedB = await recordWorkload(root, workload, 1, '6'.repeat(32), events =>
    withSampling(8000, [1, 2])(shiftClock(mixedA.events.find(event => event.kind === 'enter').time
      - events.find(event => event.kind === 'enter').time)(events)));
  cli('ingest', ...intake(alignedB));
  const overlapping = cli('compare', '--baseline', sampledA, '--candidate', '6'.repeat(32));
  assert.equal(overlapping.samplingBasis.state, 'shared');
  assert.ok(overlapping.samplingBasis.commonWindows[0].intervalMismatch);
  for (const group of overlapping.groups) {
    assert.equal(group.status, 'comparable');
    assert.ok(group.meanInclusiveDelta);
  }
  const sampledSymbol = overlapping.groups.find(group => group.symbol === 'collect_mean');
  assert.equal(sampledSymbol.sampleBasis.status, 'shared');
  assert.ok(sampledSymbol.sampleBasis.baseline.points >= 1);
  assert.ok(sampledSymbol.sampleBasis.candidate.points >= 1);
  const unsampledSymbol = overlapping.groups.find(group => group.symbol === 'calibrate');
  assert.equal(unsampledSymbol.sampleBasis.status, 'none');
  const mixedComparison = cli('compare', '--baseline', sampledA, '--candidate', sampledB);
  assert.equal(mixedComparison.samplingBasis.state, 'no-common-basis');
  assert.deepEqual(mixedComparison.samplingBasis.commonWindows, []);
  for (const group of mixedComparison.groups) {
    assert.equal(group.status, 'comparable');
    assert.ok(group.meanInclusiveDelta);
    assert.notEqual(group.sampleBasis.status, 'shared');
    assert.ok(group.limitations.some(item => item.area === 'sampling-basis'));
  }
  const pureToMixed = cli('compare', '--baseline', goodA, '--candidate', sampledB);
  assert.equal(pureToMixed.samplingBasis.state, 'no-common-basis');
  const collect = pureToMixed.groups.find(group => group.symbol === 'collect_mean');
  assert.equal(collect.status, 'comparable');
  assert.equal(collect.sampleBasis.status, 'candidate-only');
  assert.ok(collect.limitations.some(item => item.area === 'sampling-basis'));

  assert.deepEqual(cli('list').sessions,
    [goodA, goodB, gap, sampledA, sampledB, '6'.repeat(32)].sort());

  process.stdout.write(JSON.stringify({
    versions: workload.variants.map(variant => variant.digest),
    symbols: validComparison.groups.map(group => group.symbol),
    observedMean: { baseline: baseline.values[0], candidate: candidate.values[0] },
    cleanCalls: first.counts.complete,
    partialCalls: damagedResult.counts.incomplete,
    recoveredCalls: partial.filter(call => call.status === 'complete' && call.epoch === 1).length,
    suppressedComparisons: qualifiedComparison.groups.length,
    sampledPoints: mixedReceiptA.sampleCount,
    commonSamplingWindows: overlapping.samplingBasis.commonWindows.length,
    disjointBasis: mixedComparison.samplingBasis.state,
    oneSidedBasis: pureToMixed.samplingBasis.state,
    retryDigestMatched: retry.digest === first.digest,
    truncatedRejected: JSON.parse(rejected.stderr).code,
  }) + '\n');
} finally {
  await rm(root, { recursive: true, force: true });
}
