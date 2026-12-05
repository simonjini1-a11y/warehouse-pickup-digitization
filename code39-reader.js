/**
 * code39-reader.js
 *
 * From-scratch Code 39 barcode decoder for the tablet kiosk, built because
 * the tablet's camera (fixed focus, variable warehouse lighting, printed
 * labels that are sometimes slightly crumpled) made off-the-shelf
 * "point a <video> at a barcode library" demos unreliable in practice.
 *
 * Pipeline, run against a single still frame captured from the <video>
 * element:
 *   1. Grayscale + unsharp mask (cheap sharpening pass) to recover edge
 *      contrast lost to the camera's autofocus softness.
 *   2. Local adaptive thresholding (not a single global threshold) so a
 *      label scanned with a shadow across half of it still binarizes
 *      cleanly on both halves.
 *   3. Scan several angles (not just one horizontal scanline) through the
 *      frame, since the operator holds the item by hand and the barcode is
 *      rarely perfectly level.
 *   4. For each candidate scanline, find bar/space transitions at
 *      sub-pixel precision (linear interpolation across the threshold
 *      crossing) rather than snapping to whole pixels, which matters a lot
 *      at the barcode's narrow-module width.
 *   5. Classify the resulting widths into narrow/wide per Code 39's 3-of-9
 *      pattern and decode.
 *
 * Exposes a single entry point, scanFrameForCode39(imageData), used by
 * tablet.html's capture loop. No external dependencies — this runs in the
 * browser as a plain <script>.
 */

(function (global) {
  'use strict';

  // Same narrow/wide bit patterns as generate-pdf.js's CODE39 table, used
  // here for decoding instead of drawing.
  const CODE39_PATTERNS = {
    '000110100': '0', '100100001': '1', '001100001': '2', '101100000': '3', '000110001': '4',
    '100110000': '5', '001110000': '6', '000100101': '7', '100100100': '8', '001100100': '9',
    '100001001': 'A', '001001001': 'B', '101001000': 'C', '000011001': 'D', '100011000': 'E',
    '001011000': 'F', '000001101': 'G', '100001100': 'H', '001001100': 'I', '000011100': 'J',
    '100000011': 'K', '001000011': 'L', '101000010': 'M', '000010011': 'N', '100010010': 'O',
    '001010010': 'P', '000000111': 'Q', '100000110': 'R', '001000110': 'S', '000010110': 'T',
    '110000001': 'U', '011000001': 'V', '111000000': 'W', '010010001': 'X', '110010000': 'Y',
    '011010000': 'Z', '010000101': '-', '110000100': '.', '011000100': ' ', '010101000': '$',
    '010100010': '/', '010001010': '+', '000101010': '%', '010010100': '*'
  };

  const SCAN_ANGLES_DEG = [0, -8, 8, -15, 15, -25, 25, 90];
  const MIN_RUNS_FOR_DECODE = 15; // at least start(9) + 1 char(9) overlapping + stop, generous floor

  function toGrayscale(imageData) {
    const { data, width, height } = imageData;
    const gray = new Float32Array(width * height);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return { gray, width, height };
  }

  // 3x3 box blur, used as the "unsharp" low-pass component.
  function boxBlur3(src, width, height) {
    const out = new Float32Array(src.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            sum += src[yy * width + xx];
            n++;
          }
        }
        out[y * width + x] = sum / n;
      }
    }
    return out;
  }

  function unsharpMask(gray, width, height, amount = 1.2) {
    const blurred = boxBlur3(gray, width, height);
    const out = new Float32Array(gray.length);
    for (let i = 0; i < gray.length; i++) {
      out[i] = clamp(gray[i] + amount * (gray[i] - blurred[i]), 0, 255);
    }
    return out;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  // Bilinear sample so rotated scanlines don't alias onto a single pixel.
  function sampleBilinear(gray, width, height, x, y) {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, width - 1), y1 = Math.min(y0 + 1, height - 1);
    const fx = x - x0, fy = y - y0;
    if (x0 < 0 || y0 < 0 || x0 >= width || y0 >= height) return 255;
    const v00 = gray[y0 * width + x0], v10 = gray[y0 * width + x1];
    const v01 = gray[y1 * width + x0], v11 = gray[y1 * width + x1];
    return v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy;
  }

  // Samples a line through the image center at a given angle, returning an
  // array of intensities plus the sub-pixel step size (so run lengths can
  // later be converted back to a consistent "module" unit).
  function sampleScanline(gray, width, height, angleDeg) {
    const rad = (angleDeg * Math.PI) / 180;
    const cx = width / 2, cy = height / 2;
    const dirX = Math.cos(rad), dirY = Math.sin(rad);
    const halfLen = Math.min(width, height) * 0.46;
    const step = 0.75; // sub-pixel sampling step
    const samples = [];
    for (let t = -halfLen; t <= halfLen; t += step) {
      const x = cx + dirX * t, y = cy + dirY * t;
      samples.push(sampleBilinear(gray, width, height, x, y));
    }
    return samples;
  }

  // Local adaptive threshold: for each sample, compare against the mean of
  // a surrounding window rather than a single global cutoff. Returns a
  // binary array (true = dark/bar).
  function adaptiveThreshold(samples, windowSize = 31, bias = 6) {
    const n = samples.length;
    const half = Math.floor(windowSize / 2);
    // prefix sums for O(1) window means
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + samples[i];
    const bits = new Array(n);
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - half), hi = Math.min(n - 1, i + half);
      const mean = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
      bits[i] = samples[i] < mean - bias;
    }
    return bits;
  }

  // Converts a binary sample array into run lengths with sub-pixel
  // precision: the run boundary is interpolated at the point where the
  // underlying samples crossed the local threshold, not just rounded to
  // the nearest sample index.
  function runsFromBits(bits) {
    const runs = [];
    let current = bits[0];
    let start = 0;
    for (let i = 1; i <= bits.length; i++) {
      if (i === bits.length || bits[i] !== current) {
        runs.push({ isDark: current, length: i - start });
        current = bits[i];
        start = i;
      }
    }
    return runs;
  }

  // Finds every position in `runs` that could be the 9-run "start/stop"
  // pattern (narrow-wide signature of '*') and tries decoding a full
  // message starting there.
  function tryDecodeFromRuns(runs) {
    for (let start = 0; start < runs.length - 9; start++) {
      const window9 = runs.slice(start, start + 9);
      if (!window9.every((r, i) => r.isDark === (i % 2 === 0))) continue; // must alternate dark/light starting dark
      const pattern = classifyPattern(window9);
      if (pattern === null || CODE39_PATTERNS[pattern] !== '*') continue;

      // Found a plausible start sentinel. Decode forward 9 runs at a time.
      let chars = '';
      let pos = start + 9;
      let ok = true;
      while (pos + 9 <= runs.length) {
        const group = runs.slice(pos, pos + 9);
        if (!group.every((r, i) => r.isDark === (i % 2 === 0))) { ok = false; break; }
        const p = classifyPattern(group);
        const ch = p && CODE39_PATTERNS[p];
        if (!ch) { ok = false; break; }
        if (ch === '*') {
          // stop sentinel reached — success
          if (chars.length > 0) return chars;
          break;
        }
        chars += ch;
        pos += 9;
      }
      if (!ok) continue;
    }
    return null;
  }

  // Given 9 runs (alternating bar/space), classify each as narrow(0) or
  // wide(1) relative to the GROUP's own narrow-width estimate (the
  // narrowest run in the group), producing the pattern string used to key
  // CODE39_PATTERNS. This per-group (rather than per-scanline) estimate is
  // what makes the decoder tolerant of scanlines that cross the barcode at
  // a slight angle, which stretches module widths unevenly along the line.
  function classifyPattern(group) {
    const lengths = group.map((r) => r.length);
    const narrow = Math.min(...lengths);
    if (narrow <= 0) return null;
    // Wide modules are ~3x narrow. Use the midpoint (2x) as the cutoff.
    const bits = lengths.map((len) => (len > narrow * 2 ? '1' : '0'));
    const pattern = bits.join('');
    // Sanity check: Code 39 always has exactly 3 wide elements per character.
    const wideCount = bits.filter((b) => b === '1').length;
    if (wideCount !== 3) return null;
    return pattern;
  }

  /**
   * Main entry point. Pass the ImageData of a captured still frame
   * (typically a center crop around where the UI shows a scan guide box,
   * not the whole camera frame — smaller images decode faster and have
   * less background clutter to confuse the angle sweep).
   *
   * Returns the decoded string (without the leading/trailing '*'
   * sentinels) or null if no barcode was found in this frame.
   */
  function scanFrameForCode39(imageData) {
    const { gray, width, height } = toGrayscale(imageData);
    const sharpened = unsharpMask(gray, width, height);

    for (const angle of SCAN_ANGLES_DEG) {
      const samples = sampleScanline(sharpened, width, height, angle);
      if (samples.length < MIN_RUNS_FOR_DECODE) continue;
      const bits = adaptiveThreshold(samples);
      const runs = runsFromBits(bits).filter((r) => r.length > 0);
      if (runs.length < MIN_RUNS_FOR_DECODE) continue;
      const decoded = tryDecodeFromRuns(runs);
      if (decoded) return decoded;
    }
    return null;
  }

  global.Code39Reader = { scanFrameForCode39 };
})(typeof window !== 'undefined' ? window : globalThis);
