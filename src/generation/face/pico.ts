/* MIT, Copyright (c) 2013 Nenad Markus. Full notice in ./LICENSE.
 * Minimal TypeScript port of https://github.com/nenadmarkus/picojs (unpack/run/cluster).
 * facefinder is the MIT-licensed cascade from https://github.com/nenadmarkus/pico/tree/c2e81f9d/rnt/cascades (239,632 bytes).
 * The cascade is used unchanged, in the format consumed by pico.unpack_cascade.
 */
export type Detection = [row: number, column: number, size: number, score: number];
export function unpackCascade(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const depth = view.getInt32(8, true), trees = view.getInt32(12, true), leaves = 2 ** depth;
  const codes = new Int8Array(trees * 4 * leaves), predictions = new Float32Array(trees * leaves), thresholds = new Float32Array(trees);
  let pos = 16;
  for (let t = 0; t < trees; t++) {
    codes.set(new Int8Array(bytes.buffer, bytes.byteOffset + pos, 4 * leaves - 4), t * 4 * leaves + 4);
    pos += 4 * leaves - 4;
    for (let i = 0; i < leaves; i++, pos += 4) predictions[t * leaves + i] = view.getFloat32(pos, true);
    thresholds[t] = view.getFloat32(pos, true); pos += 4;
  }
  return (row: number, col: number, size: number, pixels: Uint8Array, width: number) => {
    const r = 256 * row, c = 256 * col;
    let score = 0;
    for (let t = 0; t < trees; t++) {
      let node = 1;
      for (let d = 0; d < depth; d++) {
        const k = t * 4 * leaves + 4 * node;
        node = 2 * node + Number(pixels[((r + codes[k]! * size) >> 8) * width + ((c + codes[k + 1]! * size) >> 8)]!
          <= pixels[((r + codes[k + 2]! * size) >> 8) * width + ((c + codes[k + 3]! * size) >> 8)]!);
      }
      score += predictions[t * leaves + node - leaves]!;
      if (score <= thresholds[t]!) return -1;
    }
    return score - thresholds[trees - 1]!;
  };
}
export function detect(pixels: Uint8Array, width: number, height: number, classify: ReturnType<typeof unpackCascade>): Detection[] {
  const detections: Detection[] = [];
  for (let size = 30; size <= Math.min(width, height); size *= 1.1) {
    const step = Math.max(1, Math.floor(0.1 * size)), offset = Math.floor(size / 2 + 1);
    for (let row = offset; row <= height - offset; row += step) for (let col = offset; col <= width - offset; col += step) {
      const score = classify(row, col, size, pixels, width);
      if (score > 0) detections.push([row, col, size, score]);
    }
  }
  detections.sort((a, b) => b[3] - a[3]);
  const assigned = new Set<number>(), clusters: Detection[] = [];
  for (let i = 0; i < detections.length; i++) {
    if (assigned.has(i)) continue;
    const a = detections[i]!, sum: Detection = [0, 0, 0, 0]; let count = 0;
    for (let j = i; j < detections.length; j++) {
      const b = detections[j]!;
      const overlap = [0, 1].map(k => Math.max(0, Math.min(a[k]! + a[2] / 2, b[k]! + b[2] / 2) - Math.max(a[k]! - a[2] / 2, b[k]! - b[2] / 2)));
      const area = overlap[0]! * overlap[1]!;
      if (area / (a[2] ** 2 + b[2] ** 2 - area) > 0.2) {
        assigned.add(j); count++; for (let k = 0; k < 4; k++) sum[k]! += b[k]!;
      }
    }
    clusters.push([sum[0] / count, sum[1] / count, sum[2] / count, sum[3]]);
  }
  return clusters;
}
