import { carouselLimits } from './config.js';
import type { Slot } from './service.js';

export const assetPath = (uid: string, projectId: string, outputId: string, attempt: number, slide: number) => `accounts/${uid}/projects/${projectId}/outputs/${outputId}/attempt-${attempt}/slide-${slide}.png`;
export const videoPath = (uid: string, projectId: string, outputId: string, attempt: number) => `accounts/${uid}/projects/${projectId}/outputs/${outputId}/attempt-${attempt}/clip.mp4`;
export function slotAssetPaths(uid: string, projectId: string, slot: Pick<Slot, 'id' | 'feature'>, attempts: number): string[] {
  if (slot.feature !== 'carousels' && slot.feature !== 'short_videos') return [];
  const paths: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (slot.feature === 'short_videos') paths.push(videoPath(uid, projectId, slot.id, attempt));
    else for (let slide = 1; slide <= carouselLimits.maxSlides; slide++) paths.push(assetPath(uid, projectId, slot.id, attempt, slide));
  }
  return paths;
}
