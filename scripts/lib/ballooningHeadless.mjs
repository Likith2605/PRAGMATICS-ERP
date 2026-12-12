import { join } from 'node:path';
import { createWorker } from 'tesseract.js';
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';

globalThis.DOMMatrix = DOMMatrix;
globalThis.ImageData = ImageData;
globalThis.Path2D = Path2D;

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

export { createCanvas, DOMMatrix, ImageData, Path2D };
export const { getDocument, OPS } = pdfjs;
export const toOcrImage = (canvas) => canvas.toBuffer('image/png');
export const createEnglishOcrWorker = (repoRoot) => createWorker('eng', 1, {
  langPath: join(repoRoot, 'public', 'tesseract'),
  gzip: true,
  logger: () => {}
});
