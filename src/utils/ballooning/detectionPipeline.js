import {
  textAABB,
  textAxes,
  rotatedCanvasSize,
  mapRotatedBBox
} from './textGeometry.js';
import { enhanceDetections } from './engineeringDetection.js';
import { contextualFilter } from './contextualFilter.js';
import { normalizeCallout } from './calloutFormat.js';

export const DETECTION_PATTERNS = {
  tolerance:
    /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*\d+(?:\.\d+)?\s*(?:±|\+\/-|\+-|\+\s*-)\s*\d+(?:\.\d+)?\s*(?:THRU|ALL|DP|DEEP|TYP|PLACES|MAX|MIN)*\s*$/i,
  bilateral:
    /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*\d+(?:\.\d+)?\s*[+＋]\s*\d+(?:\.\d+)?\s*(?:\/|\s)\s*[-−]\s*\d+(?:\.\d+)?\s*(?:THRU|ALL|DP|DEEP|TYP|PLACES|MAX|MIN)*\s*$/i,
  diameter: /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*Ø\s*\d+(?:\.\d+)?\s*$/i,
  radius: /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*R\s*\d+(?:\.\d+)?\s*$/i,
  dimension:
    /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*\d{1,4}(?:\.\d{1,4})?(?:\s*(?:mm|in|inch|inches|THRU|ALL|DP|DEEP|TYP|PLACES|MAX|MIN|REF))*\s*$/i,
  smallTolerance: /^\s*[+\-±]?\s*0?\.\d{1,3}\s*$/,
  fit:
    /^\s*(?:(?:Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|u|⌵|x|X|×|\d+\s*[xX×])\s*)*\d+(?:\.\d+)?\s*[A-Za-z]{1,2}\d{1,2}(?:\s*\/\s*[A-Za-z]{1,2}\d{1,2})?\s*$/i,
  angle: /^\s*\d+(?:\.\d+)?\s*°\s*$/,
  angleTolerance:
    /^\s*\d+(?:\.\d+)?\s*°\s*±\s*\d+(?:\.\d+)?\s*$/,
  angularToleranceLine: /^\s*±\s*\d+(?:\.\d+)?\s*°\s*$/,
  bareFit:
    /^\s*[A-Za-z]{1,2}\d{1,2}(?:\s*\/\s*[A-Za-z]{1,2}\d{1,2})?\s*$/i,
  thread:
    /^\s*M\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\s*$/i,
  datumFeature: /^\s*\d+(?:\.\d+)?\s*[A-Z]\s*$/,
  symbol: /^\s*(Ø|R|SØ|SR|M|∅|Q|O|o|0|↧|v|V|⌴|U|⌵|x)\s*$/i
};

export const isDimensionPattern = (text) =>
  DETECTION_PATTERNS.dimension.test(text) ||
  DETECTION_PATTERNS.diameter.test(text) ||
  DETECTION_PATTERNS.radius.test(text) ||
  DETECTION_PATTERNS.tolerance.test(text) ||
  DETECTION_PATTERNS.bilateral.test(text) ||
  DETECTION_PATTERNS.fit.test(text) ||
  DETECTION_PATTERNS.thread.test(text) ||
  DETECTION_PATTERNS.angle.test(text) ||
  DETECTION_PATTERNS.angleTolerance.test(text);

export const detectionCenterX = (item) => {
  const x = Number(item.x || 0);
  const width = Number(item.width || 0);
  const axes = item.aabb || item.source === 'ocr' ? null : textAxes(item);

  if (axes) {
    return (
      x +
      axes.along[0] * (width / 2) +
      axes.up[0] * (Number(item.height || 0) / 2)
    );
  }

  return x + width / 2;
};

// PDF text y is the BASELINE (bottom), OCR and aabb y is the TOP.
export const detectionCenterY = (item) => {
  const y = Number(item.y || 0);
  const height = Number(item.height || 0);

  if (item.aabb || item.source === 'ocr') {
    return y + height / 2;
  }

  const axes = textAxes(item);

  if (axes) {
    return (
      y +
      axes.along[1] * (Number(item.width || 0) / 2) +
      axes.up[1] * (height / 2)
    );
  }

  return y - height / 2;
};

export const extractOcrWords = (data) => {
  const words = [];
  if (data && data.blocks) {
    data.blocks.forEach(block => {
      if (block.paragraphs) {
        block.paragraphs.forEach(para => {
          if (para.lines) {
            para.lines.forEach(line => {
              if (line.words) {
                words.push(...line.words);
              }
            });
          }
        });
      }
    });
  }
  return words;
};

/*
  Blank every row outside the band that actually holds glyphs.

  Rotating a diagonal callout upright is only half the job: Tesseract
  still has to choose ONE text line out of the picture, and the leader
  line, the dash pattern and the sheet edges that rode along in the
  crop compete with it - the engine locks onto that graphics cluster
  instead and a perfectly legible value comes back as "Ne". A row of
  glyphs carries several short dark runs; a row crossed by a single
  line carries one. Score the rows that way, keep the best cluster
  (padded so no descender is clipped) and white out the rest: the
  canvas keeps its size, so every box mapping downstream is untouched.
*/

export const cleanAndGroupDetections = (detections, backingRatio) => {
    if (!detections || detections.length === 0) {
      return [];
    }

    const normalize = (value) =>
      String(value || '')
        .replace(/[−–—]/g, '-')
        .replace(/[＋]/g, '+')
        .replace(/[Øø]/g, 'Ø')
        .replace(/(\d),(\d)/g, '$1.$2')
        .replace(/\s+/g, ' ')
        .trim();

    const getNumber = (text) => {
      const match = normalize(text).match(
        /(?:Ø\s*|R\s*)?(\d+(?:\.\d+)?)/i
      );

      return match ? match[1] : null;
    };

    const isToleranceOnly = (text) => {
      const value = normalize(text);

      return (
        /^(?:±|\+\/-|\+-|\+\s*-)\s*\d+(?:\.\d+)?$/i.test(value) ||
        /^[+]\s*\d+(?:\.\d+)?\s*\/\s*[-−]\s*\d+(?:\.\d+)?$/i.test(value) ||
        /^[+-]?\s*0?\.\d{1,3}$/i.test(value)
      );
    };

    const isFullTolerance = (text) => {
      const value = normalize(text);

      return (
        /^\d+(?:\.\d+)?\s*(?:±|\+\/-|\+-|\+\s*-)\s*\d+(?:\.\d+)?$/i.test(value) ||
        /^\d+(?:\.\d+)?\s*[+＋]\s*\d+(?:\.\d+)?\s*\/\s*[-−]\s*\d+(?:\.\d+)?$/i.test(value)
      );
    };

    const isDimension = (text) => {
      const value = normalize(text);

      return (
        /^Ø\s*\d+(?:\.\d+)?$/i.test(value) ||
        /^R\s*\d+(?:\.\d+)?$/i.test(value) ||
        /^\d+(?:\.\d+)?(?:\s*(?:mm|in|inch|inches))?$/i.test(value)
      );
    };

    const center = (item) => ({
      /*
        ADD-ON: rotation-aware centre. A vertical PDF callout stores
        its baseline origin plus along-text width, so the old
        (x + width/2, y + height/2) put the centre a half-run away
        from the glyphs - tolerance stacking and dedup then missed
        vertical values. detectionCenterX/Y resolve the text matrix
        once; OCR items (no mat) keep the exact previous maths.
      */
      x: detectionCenterX(item),
      y: detectionCenterY(item)
    });

    const distance = (a, b) => {
      const ca = center(a);
      const cb = center(b);

      return Math.sqrt(
        Math.pow(ca.x - cb.x, 2) +
        Math.pow(ca.y - cb.y, 2)
      );
    };

    const sameLocation = (a, b) => {
      const d = distance(a, b);

      const sizeA = Math.max(
        Number(a.width || 0),
        Number(a.height || 0),
        10
      );

      const sizeB = Math.max(
        Number(b.width || 0),
        Number(b.height || 0),
        10
      );

      return d <= Math.max(12, Math.min(sizeA, sizeB) * 1.8);
    };

    /*
       STEP 1
       Normalize all text.
    */

    const normalized = detections
      .map((item) => ({
        ...item,
        text: normalize(item.text)
      }))
      .filter((item) => item.text);

    /*
       STEP 2
       Remove exact duplicate readings that are
       physically at the same location.
    */

    const unique = [];

    for (const item of normalized) {
      const duplicate = unique.some((existing) => {
        return (
          normalize(existing.text) ===
          normalize(item.text) &&
          sameLocation(existing, item)
        );
      });

      if (!duplicate) {
        unique.push(item);
      }
    }

    /*
       STEP 3
       Join tolerance-only text with the nearest
       dimension.
  
       Example:
  
         25
         ±0.05
  
       becomes:
  
         25 ±0.05
  
       Instead of two balloons.
    */

    const used = new Set();
    const grouped = [];

    for (let i = 0; i < unique.length; i++) {
      if (used.has(i)) {
        continue;
      }

      const current = unique[i];

      /*
         If this is already a complete reading,
         keep it as one characteristic.
      */

      if (isFullTolerance(current.text)) {
        grouped.push(current);
        used.add(i);
        continue;
      }

      /*
         If this is a normal dimension, search
         for a nearby tolerance.
      */

      if (isDimension(current.text)) {
        let bestToleranceIndex = -1;
        let bestDistance = Infinity;

        for (let j = 0; j < unique.length; j++) {
          if (i === j || used.has(j)) {
            continue;
          }

          const candidate = unique[j];

          if (!isToleranceOnly(candidate.text)) {
            continue;
          }

          const d = distance(
            current,
            candidate
          );

          /*
             Tolerance should be physically close
             to the dimension.
  
             The 45px value is deliberately limited
             so unrelated dimensions don't merge.
          */

          if (d < 45 * backingRatio && d < bestDistance) {
            bestDistance = d;
            bestToleranceIndex = j;
          }
        }

        if (bestToleranceIndex !== -1) {
          const tolerance =
            unique[bestToleranceIndex];

          let toleranceText =
            normalize(tolerance.text);

          /*
             Convert:
  
             0.02
  
             into:
  
             ±0.02
  
             ONLY when it is clearly attached
             to a dimension.
          */

          if (
            /^0?\.\d{1,3}$/i.test(
              toleranceText
            )
          ) {
            toleranceText =
              `±${toleranceText}`;
          }

          grouped.push({
            ...current,

            text:
              `${current.text} ${toleranceText}`,

            width:
              Math.max(
                Number(current.width || 0),
                Number(tolerance.width || 0)
              ),

            height:
              Math.max(
                Number(current.height || 0),
                Number(tolerance.height || 0)
              )
          });

          used.add(i);
          used.add(bestToleranceIndex);

          continue;
        }
      }

      /*
         Otherwise keep the original detection.
      */

      grouped.push(current);
      used.add(i);
    }

    /*
       STEP 4
       Final safety check.
  
       Never allow two characteristics to
       occupy essentially the same location.
    */

    const finalResult = [];

    for (const item of grouped) {
      const duplicate = finalResult.some(
        (existing) => {
          if (
            normalize(existing.text) ===
            normalize(item.text)
          ) {
            return sameLocation(
              existing,
              item
            );
          }

          /*
             If two different OCR readings are
             almost exactly on top of each other,
             keep only one.
          */

          return distance(
            existing,
            item
          ) < 8;
        }
      );

      if (!duplicate) {
        finalResult.push(item);
      }
    }

    return finalResult;
  };

export const detectDiameterSymbol = async ({ pdfPage, item, displayScale, createCanvas, renderCache, logger = console }) => {
  if (!renderCache) throw new Error('A render cache is required.');
  const getSymbolRender = async () => {
    if (!pdfPage) return null;

    const scale = 6;
    const cached = renderCache.current;

    if (
      cached &&
      cached.page === pdfPage &&
      cached.scale === scale
    ) {
      return cached;
    }

    const viewport = pdfPage.getViewport({ scale });
    const canvas = createCanvas();
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);

    const ctx = canvas.getContext('2d');
    ctx.filter = 'grayscale(1) contrast(160%) brightness(105%)';
    await pdfPage.render({ canvasContext: ctx, viewport }).promise;

    const entry = { page: pdfPage, scale, canvas };
    renderCache.current = entry;
    return entry;
  };

  const detect = async (item) => {
    try {
      if (!pdfPage || !item || !item.height || !displayScale) {
        return false;
      }

      const cachedBefore = !!(
        renderCache.current &&
        renderCache.current.page === pdfPage &&
        renderCache.current.scale === 6
      );
      const render = await getSymbolRender();
      if (!render) return false;

      const ratio = render.scale / displayScale;

      const h = item.height;
      let x1;
      let y1;
      let x2;
      let y2;

      if (item.mat) {
        const [A, B, C, D] = item.mat;
        const uxN = Math.hypot(A, B) || 1;
        const uyN = Math.hypot(C, D) || 1;
        const ux = [A / uxN, B / uxN];
        const uy = [C / uyN, D / uyN];
        const px = [-1.35 * h, -0.12 * h];
        const qy = [-0.05 * h, 1.05 * h];
        const xs = [];
        const ys = [];

        for (const p of px) {
          for (const q of qy) {
            xs.push(item.x + p * ux[0] + q * uy[0]);
            ys.push(item.y + p * ux[1] + q * uy[1]);
          }
        }

        x1 = Math.min(...xs);
        x2 = Math.max(...xs);
        y1 = Math.min(...ys);
        y2 = Math.max(...ys);
      } else {
        x1 = item.x - 1.35 * h;
        x2 = item.x - 0.12 * h;
        y1 = item.y - 1.05 * h;
        y2 = item.y + 0.05 * h;
      }

      const sx = x1 * ratio;
      const sy = y1 * ratio;
      const sw = (x2 - x1) * ratio;
      const sh = (y2 - y1) * ratio;

      if (!(sw > 1) || !(sh > 1)) return false;

      const crop = createCanvas();
      crop.width = Math.ceil(sw);
      crop.height = Math.ceil(sh);

      const ctx = crop.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(render.canvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height);

      const data = ctx.getImageData(0, 0, crop.width, crop.height).data;
      const rowCount = new Array(crop.height).fill(0);

      for (let y = 0; y < crop.height; y++) {
        for (let x = 0; x < crop.width; x++) {
          const i = (y * crop.width + x) * 4;
          const gray =
            0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          if (gray < 170) rowCount[y]++;
        }
      }

      const maxRow = Math.max(...rowCount) / crop.width;

      const cy0 = Math.floor(crop.height * 0.3);
      const cy1 = Math.ceil(crop.height * 0.7);
      const cx0 = Math.floor(crop.width * 0.3);
      const cx1 = Math.ceil(crop.width * 0.7);

      let centerDark = 0;
      let centerTotal = 0;

      for (let y = cy0; y < cy1; y++) {
        for (let x = cx0; x < cx1; x++) {
          const i = (y * crop.width + x) * 4;
          const gray =
            0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          centerTotal++;
          if (gray < 170) centerDark++;
        }
      }

      const centerDensity = centerTotal ? centerDark / centerTotal : 0;

      if (typeof window !== 'undefined' && globalThis.window?.__slotDebug) {
        let totalDark = 0;
        const totalPx = crop.width * crop.height;
        for (let y = 0; y < crop.height; y++) {
          for (let x = 0; x < crop.width; x++) {
            const i = (y * crop.width + x) * 4;
            const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            if (gray < 170) totalDark++;
          }
        }
        logger.log(
          '[diameter-detect] slot',
          JSON.stringify(item.text), 'pos=', Math.round(item.x) + ',' + Math.round(item.y),
          'rect=', [x1, y1, x2, y2].map((v) => Math.round(v)).join(','),
          'crop=', crop.width + 'x' + crop.height,
          'ctr=', centerDensity.toFixed(3), 'maxRow=', maxRow.toFixed(3),
          'totalDark=', (totalDark / totalPx).toFixed(3),
          'cached=', cachedBefore, 'ratio=', ratio.toFixed(2)
        );
      }

      return centerDensity >= 0.145 && maxRow < 0.5;
    } catch (error) {
      logger.warn('[diameter-detect] slot analysis failed:', error);
      return false;
    }
  };
  return detect(item);
};

export const runDetectionPipeline = async ({
  pdfPage,
  displayScale: requestedDisplayScale = 1,
  backingRatio = 2,
  roiRect = null,
  roiRectCanvas = null,
  createCanvas,
  ocrWorker,
  toOcrImage = (image) => image,
  renderCache = { current: null },
  logger = console,
  onProgress = () => {}
}) => {
  if (!pdfPage) throw new Error('A PDF page is required.');
  if (typeof createCanvas !== 'function') throw new Error('A canvas factory is required.');
  const baseViewport = pdfPage.getViewport({ scale: 1 });
  const displayScale = Number(requestedDisplayScale) || 1;
const tolerancePattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:Ø\s*)?\d+(?:\.\d+)?(?:\s*[A-Za-z0-9]+)*\s*(?:±|\+\/-|\+-|\+\s*-)\s*\d+(?:\.\d+)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const bilateralTolerancePattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:Ø\s*)?\d+(?:\.\d+)?(?:\s*[A-Za-z0-9]+)*\s*[+＋]\s*\d+(?:\.\d+)?\s*\/\s*[-−]\s*\d+(?:\.\d+)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const unilateralTolerancePattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:Ø\s*)?\d+(?:\.\d+)?\s*[+＋\-−]\s*\d+(?:\.\d+)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const diameterPattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:C\/BORE\s*)?Ø\s*\d+(?:\.\d+)?(?:(?:\s*[x×]\s*\d+(?:\.\d+)?)?(?:\s*DP)?)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const radiusPattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:SR|CR)?\s*R\s*\d+(?:\.\d+)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const dimensionPattern =
        /^\s*(?:\d+[Xx*]\s*)?\d+(?:\.\d+)?(?:\s*(?:mm|in|inch|inches))?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const fitPattern =
        /^\s*(?:\d+[Xx*]\s*)?(?:Ø\s*)?\d+(?:\.\d+)?\s*[A-Za-z]{1,2}\d{1,2}(?:\s*\/\s*[A-Za-z]{1,2}\d{1,2})?(?:\s*(?:±|\+\/-|\+-|\+\s*-)\s*\d+(?:\.\d+)?)?(?:\s*[+＋]\s*\d+(?:\.\d+)?\s*\/?\s*[-−]?\s*\d+(?:\.\d+)?)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const anglePattern =
        /^\s*(?:\d+[Xx*]\s*)?\d+(?:\.\d+)?\s*°\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const angleTolerancePattern =
        /^\s*(?:\d+[Xx*]\s*)?\d+(?:\.\d+)?\s*°\s*±\s*\d+(?:\.\d+)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const angularToleranceLinePattern =
        /^\s*±\s*\d+(?:\.\d+)?\s*°\s*$/i;

      const bareFitPattern =
        /^\s*[A-Za-z]{1,2}\d{1,2}(?:\s*\/\s*[A-Za-z]{1,2}\d{1,2})?\s*$/i;

      const threadPattern =
        /^\s*(?:\d+[Xx*]\s*)?M\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\s*(?:THRU|TYP|REF|BSC|DP|MAX|MIN|C\/BORE|C\/SINK|DEEP|HOLES|PLACES|PLCS|\(.*?\))*\s*$/i;

      const datumFeaturePattern =
        /^\s*\d+(?:\.\d+)?\s*[A-Z]\s*$/i;

      /*
        Standalone small tolerance.
      */
      const smallTolerancePattern =
        /^\s*[+-±]?\s*0?\.\d{1,3}\s*$/;

      /* =========================================================
         3. NORMALIZE TEXT
      ========================================================= */

      const normalizeText = (value) => {
        return String(value || '')
          .replace(/[−–—]/g, '-')
          .replace(/[＋]/g, '+')
          .replace(/[Øø]/g, 'Ø')
          .replace(/^[OQo](?=\d)/, 'Ø') // Fix O/Q misread as diameter
          .replace(/^0(?=[1-9])/, 'Ø') // Fix 0 misread as diameter (022 -> Ø22)
          .replace(/(\d),(\d)/g, '$1.$2')
          .replace(/\s+/g, ' ')
          .replace(/\s*\.\s*/g, '.') // Remove spaces around decimal
          .replace(/\s*\+\s*/g, '+') // Remove spaces around plus
          .replace(/\s*\-\s*/g, '-') // Remove spaces around minus
          .replace(/\s*±\s*/g, '±') // Remove spaces around plus/minus
          .replace(/\s*\/\s*/g, '/') // Remove spaces around slash
          .trim();
      };

      /* =========================================================
         4. CHARACTERISTIC CHECK
      ========================================================= */

      const isCharacteristicText = (rawText) => {
        const text = normalizeText(rawText);

        if (!text) {
          return false;
        }

        /*
          Ignore obvious non-dimension text.
        */

        if (
          /^(A[0-4]|REV|DATE|DESCRIPTION|WEIGHT|SHEET|SCALE)$/i.test(
            text
          )
        ) {
          return false;
        }

        /*
          Ignore dates.
        */

        if (
          /^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}$/.test(
            text
          )
        ) {
          return false;
        }

        /*
          Ignore drawing / part numbers.
        */

        if (
          /\d+[-_/]\d+[-_/]\d+/.test(text)
        ) {
          return false;
        }

        /*
          Ignore long numbers.
        */

        if (
          /^\d{4,}$/.test(text)
        ) {
          return false;
        }

        /*
          Accept engineering characteristics.
        */

        if (
          tolerancePattern.test(text) ||
          bilateralTolerancePattern.test(text) ||
          unilateralTolerancePattern.test(text) ||
          diameterPattern.test(text) ||
          radiusPattern.test(text) ||
          dimensionPattern.test(text) ||
          smallTolerancePattern.test(text) ||
          fitPattern.test(text) ||
          anglePattern.test(text) ||
          angleTolerancePattern.test(text) ||
          angularToleranceLinePattern.test(text) ||
          bareFitPattern.test(text) ||
          threadPattern.test(text) ||
          datumFeaturePattern.test(text)
        ) {
          return true;
        }

        return false;
      };

      /* =========================================================
         4.5 DETECT GARBLED / CUSTOM-ENCODED FONTS
         ---------------------------------------------------------
         Some engineering PDFs use custom font encodings where
         characters are shifted (e.g. by 29 positions). This makes
         the PDF text layer unreadable. If we detect this, we skip
         the text layer entirely and go straight to OCR.
      ========================================================= */

      const textContent =
        await pdfPage.getTextContent();

      const detected = [];
      const allTextItems = [];

      logger.log('=== AUTO-DETECT DEBUG ===');
      logger.log('Total PDF text items:', textContent.items.length);

      const nonEmptyItems = textContent.items.filter(
        (item) => item.str && item.str.trim()
      );
      const textLayerDigitItemCount = nonEmptyItems.filter((item) =>
        /\d/.test(item.str)
      ).length;

      let garbledCount = 0;

      for (const item of nonEmptyItems) {
        const str = item.str.trim();
        let controlChars = 0;

        for (let i = 0; i < str.length; i++) {
          const code = str.charCodeAt(i);
          // Control characters: ASCII 0-31 (excluding tab=9, newline=10, carriage return=13)
          if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
            controlChars++;
          }
        }

        // If more than 30% of the characters in this item are control chars, it's garbled
        if (controlChars / str.length > 0.3) {
          garbledCount++;
        }
      }

      const isGarbledPDF =
        nonEmptyItems.length > 0 &&
        garbledCount / nonEmptyItems.length > 0.4;

      logger.log(
        'Garbled font check:',
        garbledCount, 'of', nonEmptyItems.length,
        'items have control chars. isGarbled =', isGarbledPDF
      );

      /* =========================================================
         5. READ SELECTABLE PDF TEXT (skip if garbled)
      ========================================================= */

      if (!isGarbledPDF) {
        for (
          const item of textContent.items
        ) {
          if (
            !item.str ||
            !item.str.trim()
          ) {
            continue;
          }

          const pdfX = item.transform?.[4] || 0;
          const pdfY = item.transform?.[5] || 0;
          const point = baseViewport.convertToViewportPoint(pdfX, pdfY);
          const x = point[0] * displayScale;
          const y = point[1] * displayScale;
          const width = Number(item.width || 0) * displayScale;
          const height = Number(item.height || 0) * displayScale;

          const vt = baseViewport.transform;
          const tr = item.transform || [1, 0, 0, 1, 0, 0];

          const mat = [
            (vt[0] * tr[0] + vt[2] * tr[1]) * displayScale,
            (vt[1] * tr[0] + vt[3] * tr[1]) * displayScale,
            (vt[0] * tr[2] + vt[2] * tr[3]) * displayScale,
            (vt[1] * tr[2] + vt[3] * tr[3]) * displayScale
          ];

          /*
            allTextItems keeps the raw baseline origin, run width and
            text matrix: detectDiameterSymbol still needs them to map
            a glyph slot back through the text matrix, and
            detectionCenterX/Y project the centre along the real text
            direction. Only the pre-resolved centre is published, so
            consumers that just want "where is this on the page" get a
            rotation-correct answer without re-deriving it.
          */
          allTextItems.push({
            text: item.str.trim(),
            x, y, width, height,
            mat,
            source: 'pdf',
            ...textAABB({ x, y, width, height, mat }, { center: true })
          });

          const text = normalizeText(item.str);

          // Only filter out pure text blocks without numbers
          const passes = /\d/.test(text);
          if (!passes) {
            logger.log('REJECTED (no digits):', JSON.stringify(text));
            continue;
          }



          logger.log('ACCEPTED:', JSON.stringify(text), 'at', Math.round(x), Math.round(y));

          /*
            The raw baseline origin, run width and text matrix travel
            with the item so the clustering helpers can resolve the
            true box at any rotation. Re-deriving it here from x/y/width
            alone is what made a callout written up the page look like
            one long horizontal run.
          */
          detected.push({
            text,
            x,
            y,
            mat,
            width,
            height,
            confidence: 1,
            source: 'pdf'
          });
        }
      } else {
        logger.log('PDF text layer is garbled (custom font encoding). Skipping to OCR...');
      }

      /* =========================================================
         6. REMOVE DUPLICATE / OVERLAPPING DETECTIONS
      ========================================================= */

      logger.log('Total ACCEPTED before dedup:', detected.length);

      /* =========================================================
         7. OCR FALLBACK
      ========================================================= */
      
      const uniqueDetected = cleanAndGroupDetections(detected, backingRatio);
      let finalDetected = uniqueDetected;

      /*
        ADD-ON: OCR fallback now runs for EVERY Auto Detect pass.
        The old gate (`detected.length < 10 || dimensionLikeCount < 10`)
        skipped OCR whenever the PDF text layer had many items -
        but those items are often title-block labels, notes and BOM
        rows while the actual dimensions are vector art or vertical
        text the layer never carried. Skipping OCR on such sheets
        left 90% of the drawing unballooned. Running OCR always
        supplements the text layer with what the pixels actually
        show; cleanAndGroupDetections collapses duplicates so a
        callout found by both paths becomes one detection.
      */
      const dimensionLikeCount = detected.filter((item) => isDimensionPattern(item.text)).length;
      const textLayerCandidateCount = dimensionLikeCount;
      let ocrCandidateCount = 0;
      let ocrCandidateConfidenceValues = [];
      let ocrCandidateMissingConfidenceCount = 0;
      let ocrCandidateLowConfidenceCount = 0;

      onProgress('Scanning vector shapes and vertical text...');

      try {
          const ocrScale = Math.min(Math.max(4, displayScale), 6);
          const ocrViewport = pdfPage.getViewport({ scale: ocrScale });
          const ocrCanvas = createCanvas();
          const ocrContext = ocrCanvas.getContext('2d');
          ocrCanvas.width = Math.ceil(ocrViewport.width);
          ocrCanvas.height = Math.ceil(ocrViewport.height);
          
          ocrContext.filter = 'grayscale(1) blur(0.4px) contrast(175%) brightness(107%)';
          await pdfPage.render({ canvasContext: ocrContext, viewport: ocrViewport }).promise;

          /*
            ADD-ON: ROI crop for every OCR pass.
            ---------------------------------------------------------
            When the operator selected an area, the three rotated
            recognitions (and the upright ones) run on that crop
            instead of the whole sheet - a full-page pass at 6 px/pt
            costs minutes per orientation, the same crop costs
            seconds. ocrRegion holds the crop origin in ocrCanvas
            pixels; it is added back during mapping so every word
            still comes out in full-page coordinates.
          */
          let ocrRegion = null;
          if (roiRect) {
            const roi = roiRectCanvas;
            const k = ocrScale / displayScale;
            const margin = 25 * backingRatio * k;
            let rx = Math.min(roi.x1, roi.x2) * k - margin;
            let ry = Math.min(roi.y1, roi.y2) * k - margin;
            let rw = Math.abs(roi.x1 - roi.x2) * k + margin * 2;
            let rh = Math.abs(roi.y1 - roi.y2) * k + margin * 2;

            rx = Math.max(0, rx);
            ry = Math.max(0, ry);
            rw = Math.min(rw, ocrCanvas.width - rx);
            rh = Math.min(rh, ocrCanvas.height - ry);

            if (rw > 8 && rh > 8) {
              ocrRegion = {
                x: Math.round(rx),
                y: Math.round(ry),
                width: Math.round(rw),
                height: Math.round(rh)
              };
            }
          }

          let workCanvas = ocrCanvas;
          if (ocrRegion) {
            const cropCanvas = createCanvas();
            cropCanvas.width = ocrRegion.width;
            cropCanvas.height = ocrRegion.height;
            cropCanvas.getContext('2d').drawImage(
              ocrCanvas,
              ocrRegion.x, ocrRegion.y, ocrRegion.width, ocrRegion.height,
              0, 0, ocrRegion.width, ocrRegion.height
            );
            workCanvas = cropCanvas;
          }

          if (!ocrWorker) throw new Error('An OCR worker is required.');
          await ocrWorker.setParameters({
            tessedit_pageseg_mode: '11'
          });

          const recognizePass = async (psm, source = workCanvas) => {
            await ocrWorker.setParameters({ tessedit_pageseg_mode: String(psm) });
            const r = await ocrWorker.recognize(toOcrImage(source), {}, { blocks: true });
            return extractOcrWords(r.data) || [];
          };
          const sameSpot = (a, b) => {
            const d = Math.hypot(
              (a.bbox.x0 + a.bbox.x1) / 2 - (b.bbox.x0 + b.bbox.x1) / 2,
              (a.bbox.y0 + a.bbox.y1) / 2 - (b.bbox.y0 + b.bbox.y1) / 2
            );
            const sa = Math.max(a.bbox.x1 - a.bbox.x0, a.bbox.y1 - a.bbox.y0, 1);
            const sb = Math.max(b.bbox.x1 - b.bbox.x0, b.bbox.y1 - b.bbox.y0, 1);
            return d <= Math.max(14, Math.min(sa, sb) * 1.6);
          };

          /*
            Two page-segmentation modes: sparse text finds most labels,
            the uniform-block pass picks up dims tucked between dense
            extension lines. Dedupe so nothing is counted twice.
          */
          let words = await recognizePass(11);
          for (const extra of await recognizePass(6)) {
            if (!words.some(w => String(w.text || '').trim() === String(extra.text || '').trim() && sameSpot(w, extra))) {
              extra.__pass2 = true;
              words.push(extra);
            }
          }

          /*
            ADD-ON: rotated OCR supplement for Auto Detect.
            ---------------------------------------------------------
            The passes above only ever see the page upright, so a
            scanned drawing whose dimensions are vertical or
            upside-down yields nothing. Three more recognitions run
            on COPIES of the already-rendered ocrCanvas rotated by
            90/180/270 - no second PDF render - and every word's
            bounding box is inverse-mapped through mapRotatedBBox
            (the same centre-rotation inverse the Manual Detect
            reader uses) back into unrotated page pixels, so the
            scale conversion below and all downstream clustering /
            balloon anchoring are untouched.

            Each orientation is isolated: a failure or an empty read
            costs that angle only. All words land in the SAME pool as
            the upright ones, and cleanAndGroupDetections already
            collapses same-text-same-location duplicates across
            passes, so a callout readable at two angles becomes one
            detection.
          */
          const rotatedPasses = [
            { name: 'cw90', rotation: Math.PI / 2 },
            { name: 'flip180', rotation: Math.PI },
            { name: 'ccw90', rotation: -Math.PI / 2 }
          ];

          for (const pass of rotatedPasses) {
            try {
              onProgress(`Scanning rotated text (${pass.name})...`);

              /*
                ADD-ON: coarse-to-fine cost cap. A full page at 6 px/pt
                is ~18-35 MP; rotating and recognising that three times
                can stall the tab for minutes. When the working canvas
                exceeds ~8 MP it is downscaled once (to at most 8 MP)
                and only the rotated copies use the smaller bitmap -
                ROI crops are already small and keep full resolution.
                Mapped boxes are scaled back up by 1/rotScale below.
              */
              const maxRotPixels = 8000000;
              const rotScale = Math.min(
                1,
                Math.sqrt(maxRotPixels / Math.max(1, workCanvas.width * workCanvas.height))
              );

              let rotSource = workCanvas;
              if (rotScale < 1) {
                const small = createCanvas();
                small.width = Math.max(1, Math.round(workCanvas.width * rotScale));
                small.height = Math.max(1, Math.round(workCanvas.height * rotScale));
                small.getContext('2d').drawImage(
                  workCanvas,
                  0, 0, small.width, small.height
                );
                rotSource = small;
              }

              const size = rotatedCanvasSize(rotSource.width, rotSource.height, pass.rotation);
              const rotCanvas = createCanvas();
              rotCanvas.width = size.width;
              rotCanvas.height = size.height;
              const rotCtx = rotCanvas.getContext('2d');
              /* Transparent corners would read as black-on-black. */
              rotCtx.fillStyle = '#ffffff';
              rotCtx.fillRect(0, 0, rotCanvas.width, rotCanvas.height);
              rotCtx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
              rotCtx.rotate(pass.rotation);
              rotCtx.drawImage(rotSource, -rotSource.width / 2, -rotSource.height / 2);

              let passWords = await recognizePass(11, rotCanvas);
              /*
                The uniform-block retry is only worth its seconds when
                the sparse pass came back thin on digits - a rotated
                angle that already read five numbers does not need it.
                */
              const passDigitCount = passWords.filter(w => /\d/.test(String(w.text || ''))).length;
              if (passDigitCount < 5) {
                for (const extra of await recognizePass(6, rotCanvas)) {
                  if (!passWords.some(w => String(w.text || '').trim() === String(extra.text || '').trim() && sameSpot(w, extra))) {
                    extra.__pass2 = true;
                    passWords.push(extra);
                  }
                }
              }

              for (const word of passWords) {
                if (!word.text || !word.bbox) continue;
                const mapped = mapRotatedBBox(word.bbox, pass.rotation, rotSource.width, rotSource.height);
                words.push({
                  ...word,
                  bbox: {
                    x0: mapped.x / rotScale,
                    y0: mapped.y / rotScale,
                    x1: (mapped.x + mapped.width) / rotScale,
                    y1: (mapped.y + mapped.height) / rotScale
                  },
                  __rotated: pass.name
                });
              }

              logger.log(`[AutoDetect] OCR ${pass.name}: ${passWords.length} words`);
            } catch (passError) {
              /* One bad orientation must never abort the whole scan. */
              logger.warn(`[AutoDetect] OCR ${pass.name} failed:`, passError && passError.message);
            }
          }

          await ocrWorker.setParameters({ tessedit_pageseg_mode: '11' });

          const ocrDetected = [];
          /* Words live in workCanvas pixels; shift by the crop origin
             (0,0 when no ROI) to get full ocrCanvas pixels. */
          const regionX = ocrRegion ? ocrRegion.x : 0;
          const regionY = ocrRegion ? ocrRegion.y : 0;
          for (const word of words) {
            if (!word.text || !word.text.trim()) continue;
            let text = word.text;
            
            const x = ((regionX + word.bbox.x0) / ocrScale) * displayScale;
            const y = ((regionY + word.bbox.y0) / ocrScale) * displayScale;
            const width = ((word.bbox.x1 - word.bbox.x0) / ocrScale) * displayScale;
            const height = ((word.bbox.y1 - word.bbox.y0) / ocrScale) * displayScale;
            
            /*
              Second-pass words are detection candidates only - they
              are noisier, and feeding them into the page-context
              model makes the table/grid filter reject real view
              dimensions.
            */
            if (!word.__pass2) {
              allTextItems.push({
                text: word.text.trim(),
                x, y, width, height,
                centerX: x + width / 2,
                centerY: y + height / 2
              });
            }

            if (!/\d/.test(text)) continue;

            ocrDetected.push({
              text,
              x,
              y,
              width: ((word.bbox.x1 - word.bbox.x0) / ocrScale) * displayScale,
              height: ((word.bbox.y1 - word.bbox.y0) / ocrScale) * displayScale,
              confidence: word.confidence,
              ocrConfidence: word.confidence,
              source: 'ocr'
            });
          }

          const ocrCandidates = ocrDetected.filter((item) => isDimensionPattern(item.text));
          ocrCandidateCount = ocrCandidates.length;
          for (const candidate of ocrCandidates) {
            const confidence = Number(candidate.ocrConfidence);
            if (candidate.ocrConfidence == null || !Number.isFinite(confidence)) {
              ocrCandidateMissingConfidenceCount += 1;
            } else {
              ocrCandidateConfidenceValues.push(confidence);
              if (confidence < 80) ocrCandidateLowConfidenceCount += 1;
            }
          }
          finalDetected = cleanAndGroupDetections([...finalDetected, ...ocrDetected], backingRatio);

        } catch (ocrError) {
          logger.error('OCR failed:', ocrError);
          return {
            detections: [],
            errorMessage: 'OCR failed. Please use a clearer drawing.',
            textLayerItemCount: nonEmptyItems.length,
            textLayerDigitItemCount,
            isGarbledPDF,
            ocrCandidateConfidenceValues,
            ocrCandidateMissingConfidenceCount,
            ocrCandidateLowConfidenceCount,
            lowConfidenceCount: 0
          };
        }

      /* =========================================================
         8. CHECK RESULT
      ========================================================= */

      if (finalDetected.length === 0) {
        return {
          detections: [],
          noCandidates: true,
          textLayerCandidateCount,
          ocrCandidateCount,
          lowConfidenceCount: 0,
          ocrCandidateLowConfidenceCount,
          ocrCandidateConfidenceValues,
          ocrCandidateMissingConfidenceCount,
          textLayerItemCount: nonEmptyItems.length,
          textLayerDigitItemCount,
          isGarbledPDF
        };
      }

      if (roiRect) {
          /* The box is stored page-relative; convert back to the
             current canvas pixels so the filter matches whatever
             zoom level detection runs at. */
          const roi = roiRectCanvas;
          const minX = Math.min(roi.x1, roi.x2);
          const maxX = Math.max(roi.x1, roi.x2);
          const minY = Math.min(roi.y1, roi.y2);
          const maxY = Math.max(roi.y1, roi.y2);

          finalDetected = finalDetected.filter(item => {
             /* ADD-ON: rotation-aware centre so a vertical callout
                whose glyphs sit inside the box is not rejected because
                its baseline-origin centre fell outside. */
             const centerX = detectionCenterX(item);
             const centerY = detectionCenterY(item);
             return centerX >= minX && centerX <= maxX &&
                    centerY >= minY && centerY <= maxY;
          });
        }

        let limited = enhanceDetections(finalDetected, baseViewport.width * displayScale, baseViewport.height * displayScale, backingRatio, true);
      limited = contextualFilter(limited, allTextItems, baseViewport.width * displayScale, baseViewport.height * displayScale, backingRatio);

      /* =========================================================
         10.5 ATTACH VECTOR DIAMETER SYMBOLS
         ---------------------------------------------------------
         Ø is frequently drawn as vector art, so the text layer
         only contains the number. For every accepted candidate
         without a symbol, inspect the pixel slot before the
         matching number and force the Ø symbol when a ring glyph
         is present.
      ========================================================= */

      if (!isGarbledPDF && limited.length > 0) {
        const pdfRaw = allTextItems.filter(
          (t) => t.mat && t.source === 'pdf' && /\d/.test(t.text)
        );

        for (const item of limited) {
          try {
            if (
              item.type === 'Angle' ||
              item.type === 'Thread' ||
              item.type === 'Radius'
            ) {
              continue;
            }

            const currentValue = String(item.value || item.text || '');

            if (/^(SØ|SR|R|M)/i.test(currentValue.trim())) continue;

            /*
              Multi-line groups ("10 5.5") can mangle the parsed
              value, so try every number in spec + value, in
              order, until a geometric Ø is confirmed.
              Tolerance-only numbers (0.05) are filtered per
              number below.
            */
            const numbers = [];
            const numRe = /\d+(?:\.\d+)?/g;
            const sourceText = `${item.specification || ''} ${currentValue}`;
            let numMatch;
            while ((numMatch = numRe.exec(sourceText))) {
              const n = numMatch[0];
              if (
                !numbers.includes(n) &&
                !DETECTION_PATTERNS.smallTolerance.test(n)
              ) {
                numbers.push(n);
              }
            }
            if (numbers.length === 0) continue;

            const itemCenterX =
              item.centerX != null ? item.centerX : detectionCenterX(item);
            const itemCenterY =
              item.centerY != null ? item.centerY : detectionCenterY(item);

            for (const num of numbers) {
              const near = pdfRaw
                .filter((t) => {
                  const m = String(t.text).match(/^\s*(\d+(?:\.\d+)?)/);
                  if (!m || Number(m[1]) !== Number(num)) return false;

                  return (
                    Math.hypot(
                      detectionCenterX(t) - itemCenterX,
                      detectionCenterY(t) - itemCenterY
                    ) < 120 * backingRatio
                  );
                })
                .sort(
                  (a, b) =>
                    Math.hypot(
                      detectionCenterX(a) - itemCenterX,
                      detectionCenterY(a) - itemCenterY
                    ) -
                    Math.hypot(
                      detectionCenterX(b) - itemCenterX,
                      detectionCenterY(b) - itemCenterY
                    )
                );

              if (near.length === 0) {
                if (globalThis.window?.__slotDebug) {
                  logger.log(
                    '[diameter-detect] no pdf item for', num,
                    'near', Math.round(itemCenterX) + ',' + Math.round(itemCenterY)
                  );
                }
                continue;
              }
              if (!(await detectDiameterSymbol({ pdfPage, item: near[0], displayScale, createCanvas, renderCache, logger }))) continue;

              const origSpec = String(
                item.specification || item.text || ''
              );
              const merged = normalizeCallout({
                specification: origSpec,
                value: num,
                plusTolerance: item.plusTolerance,
                minusTolerance: item.minusTolerance,
                type: 'Diameter'
              });

              if (merged) {
                const qtyM = currentValue.match(
                  /^\s*([1-9]\d*)\s*[x×]\s+/i
                );
                let newSpec;
                let newVal = String(merged.value || '');

                /*
                  Quantity rows and stacked split parts keep the
                  original note text ("2 × 5.5 THRU ALL",
                  "3 x 4.2 12") with only the Ø symbol injected -
                  normalizeCallout rebuilds the spec from the bare
                  number and would drop quantity, depth and THRU
                  wording.
                */
                if (
                  (item.splitPart || qtyM) &&
                  origSpec.includes(num) &&
                  !/[\u00d8\u2300]/.test(origSpec)
                ) {
                  newSpec = origSpec.replace(
                    new RegExp(
                      `(^|[^\\d.])(${num.replace(/\./g, '\\.')})(?![\\d.])`
                    ),
                    '$1\u00d8 $2'
                  );
                } else {
                  newSpec = String(merged.specification || '');
                  if (qtyM && !newSpec.includes(qtyM[1])) {
                    newSpec = `${qtyM[1]} X ${newSpec}`;
                  }
                }

                /*
                  Keep the quantity prefix ("3 × 4.2 12" ->
                  "3 X Ø 4.2") - otherwise the rebuilt value
                  would lose it.
                */
                if (qtyM && !newVal.includes(qtyM[1])) {
                  newVal = `${qtyM[1]} X ${newVal}`;
                }

                Object.assign(item, merged, {
                  specification: newSpec,
                  value: newVal,
                  text: newSpec
                });
                logger.log(
                  '[diameter-detect] auto Ø before',
                  num,
                  '->',
                  newVal
                );
              }
              break;
            }
          } catch (error) {
            logger.warn('[diameter-detect] auto failed:', error);
          }
        }
      }

      const detectionProvenance = limited.map((item) => ({
        source: item.sourceHint || 'unknown',
        ocrConfidence: item.ocrConfidenceHint
      }));
      const detectionConfidenceValues = [];
      let detectionConfidenceMissingCount = 0;
      let lowConfidenceCount = 0;
      for (const item of detectionProvenance) {
        if (item.source !== 'ocr') continue;
        const confidence = Number(item.ocrConfidence);
        if (item.ocrConfidence == null || !Number.isFinite(confidence)) {
          detectionConfidenceMissingCount += 1;
        } else {
          detectionConfidenceValues.push(confidence);
          if (confidence < 80) lowConfidenceCount += 1;
        }
      }
      const detections = limited.map(({ sourceHint, ocrConfidenceHint, ...item }) => item);

      return {
        detections,
        detectionProvenance,
        noCandidates: false,
        textLayerCandidateCount,
        ocrCandidateCount,
        lowConfidenceCount,
        detectionConfidenceValues,
        detectionConfidenceMissingCount,
        ocrCandidateLowConfidenceCount,
        ocrCandidateConfidenceValues,
        ocrCandidateMissingConfidenceCount,
        textLayerItemCount: nonEmptyItems.length,
        textLayerDigitItemCount,
        isGarbledPDF
      };

};
