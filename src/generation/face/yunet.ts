/* YuNet face detector (MIT, Copyright (c) 2020 Shiqi Yu). Full notice in ./LICENSE.
 * yunet.onnx is face_detection_yunet_2026may.onnx from OpenCV Zoo
 * https://github.com/opencv/opencv_zoo/tree/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet
 * (229,738 bytes, sha256 ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0): the 2023mar weights
 * re-exported with dynamic height/width, so small frames run without resizing to 640x640.
 * Post-processing follows OpenCV's FaceDetectorYN (score = sqrt(cls * obj), box decode, NMS 0.3).
 */
import { fileURLToPath } from 'node:url';
import type { InferenceSession } from 'onnxruntime-node';
export type Detection = { x: number; y: number; width: number; height: number; score: number };
type Loaded = { Tensor: typeof import('onnxruntime-node').Tensor; yunet: InferenceSession };
let session: Promise<Loaded> | undefined;
// Loaded lazily: validation.ts imports face.ts, and most processes never detect faces. One thread: frames are tiny and ffmpeg shares the CPU.
const load = async (): Promise<Loaded> => {
  const { Tensor, InferenceSession } = await import('onnxruntime-node');
  return { Tensor, yunet: await InferenceSession.create(fileURLToPath(new URL('./yunet.onnx', import.meta.url)), { intraOpNumThreads: 1, interOpNumThreads: 1 }) };
};
export async function detect(bgr: Uint8Array, width: number, height: number, minScore = 0.5): Promise<Detection[]> {
  const { Tensor, yunet } = await (session ??= load().catch(error => { session = undefined; throw error; }));
  const padW = Math.ceil(width / 32) * 32, padH = Math.ceil(height / 32) * 32, plane = padW * padH;
  const input = new Float32Array(3 * plane);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = (y * width + x) * 3, q = y * padW + x;
    input[q] = bgr[p]!; input[plane + q] = bgr[p + 1]!; input[2 * plane + q] = bgr[p + 2]!;
  }
  const out = await yunet.run({ input: new Tensor('float32', input, [1, 3, padH, padW]) });
  const faces: Detection[] = [];
  for (const stride of [8, 16, 32]) {
    const [cls, obj, box] = ['cls', 'obj', 'bbox'].map(k => out[`${k}_${stride}`]!.data as Float32Array);
    const cols = padW / stride;
    for (let i = 0; i < cls!.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls![i]!)) * Math.min(1, Math.max(0, obj![i]!)));
      if (score < minScore) continue;
      const w = Math.exp(box![i * 4 + 2]!) * stride, h = Math.exp(box![i * 4 + 3]!) * stride;
      const col = i % cols, row = Math.floor(i / cols), cx = (col + box![i * 4]!) * stride, cy = (row + box![i * 4 + 1]!) * stride;
      faces.push({ x: cx - w / 2, y: cy - h / 2, width: w, height: h, score });
    }
  }
  faces.sort((a, b) => b.score - a.score);
  const iou = (a: Detection, b: Detection) => {
    const i = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return i / (a.width * a.height + b.width * b.height - i);
  };
  const kept: Detection[] = [];
  for (const f of faces) if (kept.every(g => iou(f, g) <= 0.3)) kept.push(f);
  return kept;
}
