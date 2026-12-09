import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeCapture } from '../../src/capture/reader.js';
import { sha256 } from '../../src/capture/wire.js';

const driverSource = fileURLToPath(new URL('./probe_driver.c', import.meta.url));
const pluginSource = fileURLToPath(new URL('./probe_plugin.c', import.meta.url));

export async function compileWorkload(root) {
  const driver = join(root, 'probe-driver');
  execFileSync('clang', ['-Wall', '-Wextra', '-Werror', driverSource, '-ldl', '-o', driver]);
  const variants = [];
  for (const variant of [1, 2]) {
    const name = 'probe-' + variant + '.so';
    const file = join(root, name);
    execFileSync('clang', [
      '-O0', '-shared', '-fPIC', '-fno-semantic-interposition', '-Wl,--build-id',
      '-Wall', '-Wextra', '-Werror', '-DFIXTURE_VARIANT=' + variant,
      pluginSource, '-o', file,
    ]);
    const digest = sha256(await readFile(file));
    variants.push({ file, name, digest });
  }
  const catalog = join(root, 'catalog.json');
  await writeFile(catalog, JSON.stringify({
    version: 1,
    artifacts: variants.map(({ name, digest }) => ({
      file: name,
      component: 'mean-probe',
      sha256: digest,
    })),
  }));
  return { driver, catalog, variants };
}

function parseTrace(stdout, artifact) {
  const events = [];
  let values;
  for (const line of stdout.trim().split('\n')) {
    const [type, timestamp, idText, address] = line.split(' ');
    if (type === 'VALUE') {
      values = [Number(timestamp), Number(idText)];
      continue;
    }
    const time = BigInt(timestamp);
    const id = Number(idText);
    switch (type) {
      case 'M':
        events.push({ kind: 'map', time, instance: id, bias: BigInt('0x' + address), artifact });
        break;
      case 'U':
        events.push({ kind: 'unmap', time, instance: id });
        break;
      case 'E':
        events.push({ kind: 'enter', time, lane: 1, call: id, pc: BigInt('0x' + address) });
        break;
      case 'X':
        events.push({ kind: 'exit', time, lane: 1, call: id });
        break;
      default:
        throw new Error('Unexpected local probe output');
    }
  }
  if (!values) throw new Error('Local probe did not finish');
  return { events, values };
}

export function shiftClock(deltaNs) {
  const delta = BigInt(deltaNs);
  return events => events.map(event => ({ ...event, time: event.time + delta }));
}

export function withSampling(intervalNs, pointOffsets, anchorNs) {
  return function sample(events) {
    const firstCall = events.findIndex(event => event.kind === 'enter');
    if (firstCall < 0) throw new Error('Fixture produced no instrumented call');
    const lastCall = events.findLastIndex(event => event.kind === 'exit');
    const start = anchorNs === undefined ? events[firstCall].time : BigInt(anchorNs);
    const end = events[lastCall].time;
    const basePc = events[firstCall].pc;
    const synthetic = [
      { kind: 'sample-enable', time: start, lane: 1, intervalNs: BigInt(intervalNs) },
      ...pointOffsets.map((offset, index) => ({
        kind: 'sample',
        time: start + BigInt(offset),
        lane: 1,
        pc: basePc + BigInt(index),
      })),
      { kind: 'sample-disable', time: end, lane: 1 },
    ];
    const merged = [
      ...events.slice(0, firstCall),
      ...synthetic,
      ...events.slice(firstCall),
    ];
    return merged
      .map((event, index) => ({ event, index }))
      .sort((left, right) =>
        left.event.time < right.event.time ? -1
          : left.event.time > right.event.time ? 1
            : left.index - right.index,
      )
      .map(({ event }) => event);
  };
}

export async function recordWorkload(root, workload, index, session, transform = events => events) {
  const variant = workload.variants[index];
  const stdout = execFileSync(workload.driver, [variant.file], { encoding: 'utf8' });
  const trace = parseTrace(stdout, variant.digest);
  const values = trace.values;
  const events = transform(trace.events);
  const capture = join(root, session + '.ctrc');
  await writeFile(capture, encodeCapture(session, events));
  return { capture, catalog: workload.catalog, workload: 'three-readings-v1', values, events };
}

export function insertLoss(events) {
  const after = events.findIndex(event => event.kind === 'enter' && event.call === 11);
  if (after < 0) throw new Error('Fixture did not enter its calibration call');
  return [
    ...events.slice(0, after + 1),
    { kind: 'loss', time: events[after].time, lane: 1, dropped: 3 },
    ...events.slice(after + 1),
  ];
}
