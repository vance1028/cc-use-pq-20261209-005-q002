import { addressText } from './mappings.js';
import { requireEvidence } from '../errors.js';

export class SamplingLedger {
  #lanes = new Map();
  #segments = [];
  #samples = [];

  constructor(maps, reserveLane) {
    this.maps = maps;
    this.reserveLane = reserveLane;
  }

  #lane(id) {
    let lane = this.#lanes.get(id);
    if (!lane) {
      this.reserveLane(id);
      lane = { id, open: null, segments: [], points: 0, samples: 0 };
      this.#lanes.set(id, lane);
    }
    return lane;
  }

  #closeSegment(lane, event, reason) {
    const segment = lane.open;
    requireEvidence(segment, 'SAMPLING_STATE', 'No active sampling period on this lane', {
      seq: event.seq, lane: lane.id,
    });
    segment.endSeq = event.seq;
    segment.endNs = event.time.toString();
    if (reason !== null) segment.closedBy = reason;
    lane.open = null;
    lane.segments.push(segment);
    this.#segments.push(segment);
  }

  enable(event) {
    const lane = this.#lane(event.lane);
    requireEvidence(!lane.open, 'SAMPLING_STATE', 'Sampling period is already active', {
      seq: event.seq, lane: lane.id,
    });
    requireEvidence(event.intervalNs > 0n, 'SAMPLING_INTERVAL', 'Sampling interval must be nonzero', {
      seq: event.seq, lane: lane.id,
    });
    lane.open = {
      lane: lane.id,
      startSeq: event.seq,
      startNs: event.time.toString(),
      intervalNs: event.intervalNs.toString(),
      endSeq: null,
      endNs: null,
      closedBy: null,
      byStatus: {},
      points: 0,
    };
  }

  disable(event) {
    const lane = this.#lane(event.lane);
    this.#closeSegment(lane, event, null);
  }

  sample(event) {
    const lane = this.#lane(event.lane);
    requireEvidence(lane.open, 'SAMPLING_STATE', 'Sample arrived while sampling was disabled', {
      seq: event.seq, lane: lane.id,
    });
    const resolution = this.maps.resolve(event.pc);
    const segment = lane.open;
    segment.points += 1;
    segment.byStatus[resolution.status] = (segment.byStatus[resolution.status] ?? 0) + 1;
    lane.samples += 1;
    lane.points += 1;
    this.#samples.push({
      sample: lane.samples,
      segment,
      lane: lane.id,
      seq: event.seq,
      timeNs: event.time.toString(),
      pc: addressText(event.pc),
      resolution,
    });
  }

  interrupt(event, reason) {
    const lane = this.#lanes.get(event.lane);
    if (lane?.open) this.#closeSegment(lane, event, reason);
  }

  finish(evidence) {
    for (const lane of this.#lanes.values()) {
      if (!lane.open) continue;
      const event = { seq: evidence.events + 1, time: BigInt(evidence.lastNs), lane: lane.id };
      this.#closeSegment(lane, event, 'open-at-seal');
    }
    const ordered = [...this.#segments].sort((left, right) =>
      (left.lane - right.lane)
      || (BigInt(left.startNs) < BigInt(right.startNs) ? -1
        : BigInt(left.startNs) > BigInt(right.startNs) ? 1 : 0)
      || (left.startSeq - right.startSeq),
    );
    const numbering = new Map();
    const sampleSegments = ordered.map((segment, index) => {
      numbering.set(segment, index + 1);
      return { ...segment, segment: index + 1 };
    });
    const samples = this.#samples
      .sort((left, right) => left.seq - right.seq)
      .map(({ segment, ...row }) => ({ ...row, segment: numbering.get(segment) }));
    const totals = { segments: sampleSegments.length, points: samples.length, byStatus: {} };
    for (const segment of sampleSegments) {
      for (const [status, count] of Object.entries(segment.byStatus)) {
        totals.byStatus[status] = (totals.byStatus[status] ?? 0) + count;
      }
    }
    const lanes = [...this.#lanes.values()]
      .sort((left, right) => left.id - right.id)
      .map(lane => ({ lane: lane.id, segments: lane.segments.length, points: lane.points }));
    return { sampleSegments, samples, sampling: { totals, lanes } };
  }
}
