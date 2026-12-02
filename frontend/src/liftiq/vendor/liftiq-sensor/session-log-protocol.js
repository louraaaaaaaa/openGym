// VENDORED FROM packages/liftiq-sensor@0.1.0 — do not edit (run tools/vendor-sensor.mjs)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Session log protocol (protocol 1.2, docs/PROTOCOL.md section 7): the sensor records a whole machine visit to its flash and
// the app downloads it afterwards. Commands, status and the downloaded stream. Pure logic: no DOM, no Bluetooth.
//
// SESSION characteristic: WRITE = command, NOTIFY/READ = chunks [type u8][index u16 LE][len u8][payload], the same framing
// as the Lab capture (raw-protocol.js), so the chunk parser and the reassembler are shared.
// Stream = header (32 bytes) + blocks of [t_ms u32][25 x (ax, ay, az) int16, raw counts at the header's range].
import { SESSION_UUID, CAPABILITY_SESSION_LOG } from "./protocol.js";
import { RAW_CHUNK, RawDownload, parseRawChunk, parseRawInfo } from "./raw-protocol.js";

export { SESSION_UUID, CAPABILITY_SESSION_LOG, RAW_CHUNK as SESSION_CHUNK, parseRawChunk as parseSessionChunk, parseRawInfo as parseSessionInfo };

export const SESSION_CMD = Object.freeze({ START: 0x01, STOP: 0x02, DOWNLOAD: 0x03, RESEND: 0x04, ERASE: 0x05, STATUS: 0x06 });
export const SESSION_STATE = Object.freeze({ IDLE: 0, RECORDING: 1, STOPPED: 2, UPLOADING: 3, ERROR: 4 });
export const SESSION_ERROR = Object.freeze({ NONE: 0, NO_FLASH: 1, BAD_STATE: 2, FLASH: 3 });
export const SESSION_HEADER_BYTES = 32;
export const SESSION_MAGIC = "LQS1";
const ACCEL_LSB_PER_G = { 2: 16384, 4: 8192, 8: 4096, 16: 2048 };
const G_TO_MS2 = 9.81; // the firmware's conversion (live telemetry uses the same constant)

/** True when the sensor's INFO says it can log sessions (bit 1). */
export function hasSessionLog(info) {
  return Boolean(info && (info.capabilities & CAPABILITY_SESSION_LOG));
}

/** START takes the wall-clock start time (unix seconds) so the download knows when the session began. */
export function encodeSessionCommand(command, { epochS = 0, first = 0, count = 0 } = {}) {
  if (command === SESSION_CMD.START) {
    const b = new Uint8Array(5);
    b[0] = command;
    new DataView(b.buffer).setUint32(1, epochS >>> 0, true);
    return b;
  }
  if (command === SESSION_CMD.RESEND) {
    const b = new Uint8Array(5);
    const v = new DataView(b.buffer);
    b[0] = command;
    v.setUint16(1, first, true);
    v.setUint16(3, count, true);
    return b;
  }
  return new Uint8Array([command]);
}

/** STATUS chunk -> { state, error, full, recovered, sampleCount, capacitySamples, startEpochS, recordedS }. */
export function parseSessionStatus(chunk) {
  if (!chunk || chunk.type !== RAW_CHUNK.STATUS || chunk.length < 20) return null;
  const v = new DataView(chunk.payload.buffer, chunk.payload.byteOffset, chunk.payload.byteLength);
  const flags = v.getUint8(2);
  return {
    state: v.getUint8(0), error: v.getUint8(1), full: (flags & 1) !== 0, recovered: (flags & 2) !== 0,
    sampleCount: v.getUint32(4, true), capacitySamples: v.getUint32(8, true),
    startEpochS: v.getUint32(12, true), recordedS: v.getUint32(16, true),
  };
}

/** Reassembles a download (lost, repeated or reordered chunks); same as the Lab download. */
export class SessionDownload extends RawDownload {}

/**
 * Downloaded stream -> { header, samples: [{ t, ax, ay, az }] } in seconds since the start and m/s^2.
 * Inside a block the samples are 1/rate apart; each block carries its own start time, so flash-write stalls between
 * blocks appear as real time gaps. Throws on a stream that is not a session log.
 */
export function parseSessionStream(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < SESSION_HEADER_BYTES) throw new Error("session stream too short");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (magic !== SESSION_MAGIC) throw new Error(`not a session log (magic "${magic}")`);
  const flags = v.getUint8(20) === 0xff ? 0 : v.getUint8(20);
  const header = {
    version: b[4], rateHz: b[5], rangeG: b[6], blockSamples: b[7], startEpochS: v.getUint32(8, true),
    sampleCount: v.getUint32(12, true), blockCount: v.getUint32(16, true), full: (flags & 1) !== 0, recovered: (flags & 2) !== 0,
  };
  const lsb = ACCEL_LSB_PER_G[header.rangeG];
  if (header.version !== 1 || !lsb || !header.rateHz || !header.blockSamples) throw new Error("unsupported session log header");
  const blockBytes = 4 + header.blockSamples * 6;
  const available = Math.floor((b.length - SESSION_HEADER_BYTES) / blockBytes);
  const blocks = Math.min(header.blockCount, available);
  const total = Math.min(header.sampleCount, blocks * header.blockSamples);
  const scale = G_TO_MS2 / lsb;
  const samples = [];
  for (let k = 0; k < blocks && samples.length < total; k++) {
    const off = SESSION_HEADER_BYTES + k * blockBytes;
    const t0 = v.getUint32(off, true) / 1000;
    for (let i = 0; i < header.blockSamples && samples.length < total; i++) {
      const p = off + 4 + i * 6;
      samples.push({
        t: Math.round((t0 + i / header.rateHz) * 1e6) / 1e6,
        ax: v.getInt16(p, true) * scale, ay: v.getInt16(p + 2, true) * scale, az: v.getInt16(p + 4, true) * scale,
      });
    }
  }
  if (blocks < header.blockCount) header.truncated = true;
  return { header, samples };
}

/**
 * Builds a stream exactly as the firmware stores it (tests and the simulator). samples: [{ t, ax, ay, az }] in m/s^2;
 * each block's time is the time of its first sample. Options: startEpochS, rangeG (8), rateHz (50), blockSamples (25),
 * full / recovered flags.
 */
export function encodeSessionStream(samples, { startEpochS = 0, rangeG = 8, rateHz = 50, blockSamples = 25, full = false, recovered = false } = {}) {
  const lsb = ACCEL_LSB_PER_G[rangeG];
  const blockBytes = 4 + blockSamples * 6;
  const blocks = Math.ceil(samples.length / blockSamples);
  const out = new Uint8Array(SESSION_HEADER_BYTES + blocks * blockBytes);
  const v = new DataView(out.buffer);
  out.fill(0xff, 0, SESSION_HEADER_BYTES);
  out.set([0x4c, 0x51, 0x53, 0x31, 1, rateHz, rangeG, blockSamples]);
  v.setUint32(8, startEpochS >>> 0, true);
  v.setUint32(12, samples.length, true);
  v.setUint32(16, blocks, true);
  v.setUint8(20, (full ? 1 : 0) | (recovered ? 2 : 0));
  const t0 = samples.length ? samples[0].t : 0;
  const q = (x) => Math.max(-32768, Math.min(32767, Math.round((x / G_TO_MS2) * lsb)));
  for (let k = 0; k < blocks; k++) {
    const off = SESSION_HEADER_BYTES + k * blockBytes;
    v.setUint32(off, Math.round((samples[k * blockSamples].t - t0) * 1000), true);
    for (let i = 0; i < blockSamples; i++) {
      const s = samples[k * blockSamples + i];
      if (!s) break;
      const p = off + 4 + i * 6;
      v.setInt16(p, q(s.ax), true);
      v.setInt16(p + 2, q(s.ay), true);
      v.setInt16(p + 4, q(s.az), true);
    }
  }
  return out;
}

/** Splits a stream into the chunks the firmware would send: INFO, DATA..., DONE (for tests and the simulator). */
export function chunkSessionStream(stream, payloadSize = 180) {
  const totalChunks = Math.ceil(stream.length / payloadSize);
  const info = (type) => {
    const p = new Uint8Array(8);
    const v = new DataView(p.buffer);
    v.setUint16(0, payloadSize, true);
    v.setUint16(2, totalChunks, true);
    v.setUint32(4, stream.length, true);
    return { type, index: totalChunks, length: 8, payload: p };
  };
  const data = [];
  for (let i = 0; i < totalChunks; i++) {
    const payload = stream.slice(i * payloadSize, Math.min(stream.length, (i + 1) * payloadSize));
    data.push({ type: RAW_CHUNK.DATA, index: i, length: payload.length, payload });
  }
  return [info(RAW_CHUNK.INFO), ...data, info(RAW_CHUNK.DONE)];
}
