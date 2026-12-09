import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeCapture, readCapture } from '../src/capture/reader.js';
import { indexSymbols } from '../src/elf/image.js';
import { Replay } from '../src/replay/calls.js';
import { compareReports, projectMetrics } from '../src/report/metrics.js';

const first = '1'.repeat(64);
const second = '2'.repeat(64);
const bias = 0x700000000000n;

function image(symbols) {
  return { type: 'shared', ranges: [{ start: 0x20n, end: 0x100n }], symbols: indexSymbols(symbols) };
}

const standard = [
  { name: 'collect', start: 0x20n, end: 0x40n },
  { name: 'calibrate', start: 0x48n, end: 0x60n },
];

function artifacts(symbols = standard) {
  return new Map([
    [first, { digest: first, component: 'probe', size: 300, image: image(symbols) }],
    [second, { digest: second, component: 'probe', size: 400, image: image(symbols) }],
  ]);
}

const load = (instance = 1, artifact = first, base = bias) =>
  ({ kind: 'map', lane: 0, instance, bias: base, artifact });
const unmap = (instance = 1) => ({ kind: 'unmap', lane: 0, instance });
const begin = (call, address, lane = 1) => ({ kind: 'enter', call, lane, pc: bias + address });
const end = (call, lane = 1) => ({ kind: 'exit', call, lane });
const loss = (dropped, lane = 1) => ({ kind: 'loss', dropped, lane });
const enable = (intervalNs, lane = 1) => ({ kind: 'sample-enable', lane, intervalNs: BigInt(intervalNs) });
const disable = (lane = 1) => ({ kind: 'sample-disable', lane });
const sample = (address, lane = 1) => ({ kind: 'sample', lane, pc: bias + address });

function run(operations, catalog = artifacts()) {
  const replay = new Replay(catalog);
  let lastNs = 0n;
  for (const [index, [time, event]] of operations.entries()) {
    lastNs = BigInt(time);
    replay.accept({ ...event, seq: index + 1, time: lastNs });
  }
  return {
    workload: 'reference',
    ...projectMetrics(replay.finish({
      session: '0f'.repeat(16), clock: 'monotonic-ns', events: operations.length, lastNs,
    })),
  };
}

test('sampling frames round trip with zero-length disable payloads and a nonzero interval', async () => {
  const events = [
    { ...load(), time: 0n },
    { ...enable(1000n), time: 1n },
    { ...sample(0x20n), time: 2n },
    { ...disable(), time: 3n },
  ];
  const bytes = encodeCapture('ab'.repeat(16), events);
  const decoded = [];
  const summary = await readCapture([bytes], { onEvent: event => decoded.push(event) });
  assert.equal(summary.events, 4);
  assert.deepEqual(decoded[1], { kind: 'sample-enable', lane: 1, seq: 2, time: 1n, intervalNs: 1000n });
  assert.deepEqual(decoded[2], { kind: 'sample', lane: 1, seq: 3, time: 2n, pc: bias + 0x20n });
  assert.deepEqual(decoded[3], { kind: 'sample-disable', lane: 1, seq: 4, time: 3n });
  assert.throws(
    () => encodeCapture('ab'.repeat(16), [{ ...load(), time: 0n }, { ...enable(0n), time: 1n }]),
    { code: 'SAMPLING_INTERVAL' },
  );
});

test('coverage per enabled period is kept per lane and counts unresolved points by status', () => {
  const result = run([
    [0, load()],
    [1, enable(100n, 1)],
    [2, sample(0x20n, 1)],
    [3, sample(0x48n, 1)],
    [4, sample(0x40n, 1)],
    [5, sample(0x100n, 1)],
    [6, disable(1)],
    [7, enable(250n, 2)],
    [8, sample(0x20n, 2)],
    [9, disable(2)],
  ]);
  assert.equal(result.samples.length, 5);
  assert.deepEqual(result.samples.map(point => point.resolution.status), [
    'resolved', 'resolved', 'no-symbol', 'unmapped', 'resolved',
  ]);
  assert.deepEqual(result.sampleSegments, [
    {
      segment: 1, lane: 1, startSeq: 2, startNs: '1', intervalNs: '100',
      endSeq: 7, endNs: '6', closedBy: null, points: 4,
      byStatus: { resolved: 2, 'no-symbol': 1, unmapped: 1 },
    },
    {
      segment: 2, lane: 2, startSeq: 8, startNs: '7', intervalNs: '250',
      endSeq: 10, endNs: '9', closedBy: null, points: 1,
      byStatus: { resolved: 1 },
    },
  ]);
  assert.deepEqual(result.sampling.totals, {
    segments: 2, points: 5, byStatus: { resolved: 3, 'no-symbol': 1, unmapped: 1 },
  });
  assert.deepEqual(result.sampling.lanes, [{ lane: 1, segments: 1, points: 4 }, { lane: 2, segments: 1, points: 1 }]);
  assert.equal(result.counts.calls, 0);
});

test('one explicit call stays a single call regardless of how many sample points land inside it', () => {
  const result = run([
    [0, load()],
    [1, begin(10, 0x20n)],
    [2, enable(50n)],
    [3, sample(0x20n)],
    [4, sample(0x24n)],
    [5, sample(0x30n)],
    [6, disable()],
    [7, end(10)],
  ]);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].call, 10);
  assert.equal(result.calls[0].status, 'complete');
  assert.equal(result.calls[0].inclusiveNs, '6');
  assert.equal(result.samples.length, 3);
  assert.equal(result.counts.calls, 1);
  assert.equal(result.counts.complete, 1);
  assert.equal(result.metrics[0].complete, 1);
});

test('sample attribution follows the load state provable at sample time, including after unload', () => {
  const result = run([
    [0, load()],
    [1, enable(100n)],
    [2, sample(0x20n)],
    [3, unmap()],
    [4, sample(bias)],
    [5, load(2, second)],
    [6, sample(0x20n)],
    [7, disable()],
  ]);
  assert.deepEqual(result.samples.map(point => [point.resolution.status, point.resolution.artifact ?? null]), [
    ['resolved', first],
    ['unmapped', null],
    ['resolved', second],
  ]);
  assert.deepEqual(result.sampleSegments[0].byStatus, { resolved: 2, unmapped: 1 });
});

test('loss closes the active sampling period and a later re-enable starts a fresh segment', () => {
  const result = run([
    [0, load()],
    [1, enable(100n)],
    [2, sample(0x20n)],
    [3, loss(4)],
    [5, enable(100n)],
    [6, sample(0x48n)],
    [7, disable()],
  ]);
  assert.equal(result.sampleSegments.length, 2);
  assert.equal(result.sampleSegments[0].closedBy, 'capture-loss');
  assert.equal(result.sampleSegments[0].endSeq, 4);
  assert.equal(result.sampleSegments[1].closedBy, null);
  assert.deepEqual(result.sampleSegments.map(segment => segment.byStatus), [
    { resolved: 1 }, { resolved: 1 },
  ]);
});

test('a sampling period still open at seal is finalized with its evidence intact', () => {
  const result = run([
    [0, load()],
    [1, enable(100n)],
    [2, sample(0x20n)],
    [3, sample(0x48n)],
  ]);
  assert.equal(result.sampleSegments.length, 1);
  assert.deepEqual(result.sampleSegments[0], {
    segment: 1, lane: 1, startSeq: 2, startNs: '1', intervalNs: '100',
    endSeq: 5, endNs: '3', closedBy: 'open-at-seal', points: 2, byStatus: { resolved: 2 },
  });
});

test('sampling state violations are explicit evidence errors', () => {
  assert.throws(() => run([[1, load()], [2, enable(100n)], [3, enable(100n)]]), { code: 'SAMPLING_STATE' });
  assert.throws(() => run([[1, load()], [2, sample(0x20n)]]), { code: 'SAMPLING_STATE' });
  assert.throws(() => run([[1, load()], [2, enable(100n)], [3, disable()], [4, disable()]]), {
    code: 'SAMPLING_STATE',
  });
});

test('comparison keeps exact timing for clean captures and reports shared sampling basis', () => {
  const left = run([
    [0, load()],
    [1, enable(100n)],
    [2, sample(0x20n)],
    [10, begin(1, 0x20n)], [22, end(1)],
    [23, disable()],
  ]);
  const right = run([
    [0, load(1, second)],
    [1, enable(100n)],
    [3, sample(0x20n)],
    [5, begin(1, 0x20n)], [9, end(1)],
    [10, disable()],
  ]);
  const report = compareReports(left, right);
  assert.equal(report.samplingBasis.state, 'shared');
  assert.equal(report.samplingBasis.commonWindows.length, 1);
  const window = report.samplingBasis.commonWindows[0];
  assert.deepEqual([window.startNs, window.endNs], ['1', '10']);
  assert.equal(window.intervalMismatch, false);
  const collect = report.groups.find(group => group.symbol === 'collect');
  assert.equal(collect.status, 'comparable');
  assert.equal(collect.sampleBasis.status, 'shared');
  assert.deepEqual(collect.meanInclusiveDelta, { numeratorNs: '-8', denominator: '1' });
  assert.ok(!('limitations' in collect));
});

test('different sampling intervals flag mismatched observation cadence inside common windows', () => {
  const left = run([
    [0, load()], [1, enable(100n)], [2, sample(0x20n)], [8, disable()],
  ]);
  const right = run([
    [0, load(1, second)], [1, enable(400n)], [2, sample(0x20n)], [8, disable()],
  ]);
  const window = compareReports(left, right).samplingBasis.commonWindows[0];
  assert.equal(window.intervalMismatch, true);
  assert.equal(window.baseline.intervalNs, '100');
  assert.equal(window.candidate.intervalNs, '400');
});

test('non-overlapping enabled periods leave the difference without a common observation basis', () => {
  const left = run([
    [0, load()], [1, enable(100n)], [2, sample(0x20n)], [4, disable()],
    [10, begin(1, 0x20n)], [22, end(1)],
  ]);
  const right = run([
    [0, load(1, second)], [5, enable(100n)], [6, sample(0x20n)], [9, disable()],
    [10, begin(1, 0x20n)], [14, end(1)],
  ]);
  const report = compareReports(left, right);
  assert.equal(report.samplingBasis.state, 'no-common-basis');
  assert.deepEqual(report.samplingBasis.commonWindows, []);
  const collect = report.groups.find(group => group.symbol === 'collect');
  assert.equal(collect.status, 'comparable');
  assert.equal(collect.sampleBasis.status, 'no-shared-window');
  assert.deepEqual(collect.sampleBasis.baseline, { status: 'baseline-only', points: 1 });
  assert.deepEqual(collect.sampleBasis.candidate, { status: 'candidate-only', points: 1 });
  assert.ok(collect.limitations.some(item => item.area === 'sampling-basis'));
});

test('a one-sided scheme marks which side lacks the observation channel', () => {
  const left = run([
    [0, load()], [1, enable(100n)], [2, sample(0x20n)], [4, disable()],
    [10, begin(1, 0x20n)], [22, end(1)],
  ]);
  const right = run([
    [0, load(1, second)], [10, begin(1, 0x20n)], [14, end(1)],
  ]);
  const report = compareReports(left, right);
  assert.equal(report.samplingBasis.state, 'no-common-basis');
  const collect = report.groups.find(group => group.symbol === 'collect');
  assert.equal(collect.sampleBasis.status, 'baseline-only');
  assert.equal(collect.sampleBasis.baseline.status, 'baseline-only');
  assert.equal(collect.sampleBasis.candidate.status, 'none');
});

test('unresolved sample points never create a symbol basis or a timing metric', () => {
  const result = run([
    [0, load()],
    [1, enable(100n)],
    [2, sample(0x40n)],
    [3, sample(0x100n)],
    [4, disable()],
  ]);
  assert.deepEqual(result.metrics, []);
  assert.deepEqual(result.sampling.totals.byStatus, { 'no-symbol': 1, unmapped: 1 });
  const right = run([
    [0, load(1, second)],
    [1, enable(100n)], [2, sample(0x40n)], [3, disable()],
  ]);
  const report = compareReports(result, right);
  assert.equal(report.samplingBasis.state, 'shared');
  assert.equal(report.samplingBasis.commonWindows.length, 1);
  assert.deepEqual(report.groups, []);
});
