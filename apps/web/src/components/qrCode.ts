// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-10).

interface VersionSpecL {
  version: number;
  size: number;
  ecPerBlock: number;
  group1Blocks: number;
  group1Data: number;
  group2Blocks: number;
  group2Data: number;
  align: number[];
}

const VERSIONS_L: VersionSpecL[] = [
  { version: 1, size: 21, ecPerBlock: 7, group1Blocks: 1, group1Data: 19, group2Blocks: 0, group2Data: 0, align: [] },
  { version: 2, size: 25, ecPerBlock: 10, group1Blocks: 1, group1Data: 34, group2Blocks: 0, group2Data: 0, align: [6, 18] },
  { version: 3, size: 29, ecPerBlock: 15, group1Blocks: 1, group1Data: 55, group2Blocks: 0, group2Data: 0, align: [6, 22] },
  { version: 4, size: 33, ecPerBlock: 20, group1Blocks: 1, group1Data: 80, group2Blocks: 0, group2Data: 0, align: [6, 26] },
  { version: 5, size: 37, ecPerBlock: 26, group1Blocks: 1, group1Data: 108, group2Blocks: 0, group2Data: 0, align: [6, 30] },
  { version: 6, size: 41, ecPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 0, group2Data: 0, align: [6, 34] },
  { version: 7, size: 45, ecPerBlock: 20, group1Blocks: 2, group1Data: 78, group2Blocks: 0, group2Data: 0, align: [6, 22, 38] },
  { version: 8, size: 49, ecPerBlock: 24, group1Blocks: 2, group1Data: 97, group2Blocks: 0, group2Data: 0, align: [6, 24, 42] },
  { version: 9, size: 53, ecPerBlock: 30, group1Blocks: 2, group1Data: 116, group2Blocks: 0, group2Data: 0, align: [6, 26, 46] },
  { version: 10, size: 57, ecPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 2, group2Data: 69, align: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: number[], ecLength: number): number[] {
  const gen = rsGeneratorPoly(ecLength);
  const res = new Array<number>(data.length + ecLength).fill(0);
  for (let i = 0; i < data.length; i += 1) res[i] = data[i]!;
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i]!;
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      res[i + j] = (res[i + j] ?? 0) ^ gfMul(gen[j]!, coef);
    }
  }
  return res.slice(data.length);
}

function pickVersion(byteLength: number): VersionSpecL {
  for (const spec of VERSIONS_L) {
    const countBits = spec.version >= 10 ? 16 : 8;
    const totalDataCodewords = spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= totalDataCodewords * 8) return spec;
  }
  throw new Error("二维码内容过长，请缩短地址后再生成。");
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpecL): number[] {
  const totalDataCodewords = spec.group1Blocks * spec.group1Data + spec.group2Blocks * spec.group2Data;
  const totalDataBits = totalDataCodewords * 8;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  const terminator = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] ?? 0);
    codewords.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < totalDataCodewords) {
    codewords.push(padBytes[padIdx % 2]!);
    padIdx += 1;
  }

  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (let b = 0; b < spec.group1Blocks; b += 1) {
    const block = codewords.slice(offset, offset + spec.group1Data);
    offset += spec.group1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock));
  }
  for (let b = 0; b < spec.group2Blocks; b += 1) {
    const block = codewords.slice(offset, offset + spec.group2Data);
    offset += spec.group2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) interleaved.push(block[i]!);
  }
  return interleaved;
}

function buildMatrixBase(spec: VersionSpecL): { modules: Array<Array<boolean | null>>; isFunction: boolean[][] } {
  const n = spec.size;
  const modules: Array<Array<boolean | null>> = Array.from({ length: n }, () => new Array<boolean | null>(n).fill(null));
  const isFunction: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  const setFn = (r: number, c: number, dark: boolean) => {
    modules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  const placeFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6 && (dy === 0 || dy === 6 || dx === 0 || dx === 6);
        const inInner = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
        setFn(r, c, inOuter || inInner);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  const alignCoords = spec.align;
  for (const r of alignCoords) {
    for (const c of alignCoords) {
      if (isFunction[r]![c]) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dark = Math.max(Math.abs(dy), Math.abs(dx)) !== 1;
          setFn(r + dy, c + dx, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      if (!isFunction[8]![i]) setFn(8, i, false);
      if (!isFunction[i]![8]) setFn(i, 8, false);
    }
  }
  for (let i = n - 8; i < n; i += 1) {
    if (!isFunction[8]![i]) setFn(8, i, false);
    if (!isFunction[i]![8]) setFn(i, 8, false);
  }
  setFn(n - 8, 8, true);

  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25);
    const verBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((verBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: boolean[][], mask: number): void {
  const n = modules.length;
  // EC Level L => format bits prefix 01
  const data = (0b01 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i <= 5; i += 1) modules[8]![i] = ((bits >>> i) & 1) === 1;
  modules[8]![7] = ((bits >>> 6) & 1) === 1;
  modules[8]![8] = ((bits >>> 7) & 1) === 1;
  modules[7]![8] = ((bits >>> 8) & 1) === 1;
  for (let i = 9; i < 15; i += 1) modules[14 - i]![8] = ((bits >>> i) & 1) === 1;

  for (let i = 0; i < 8; i += 1) modules[8]![n - 1 - i] = ((bits >>> i) & 1) === 1;
  for (let i = 8; i < 15; i += 1) modules[n - 15 + i]![8] = ((bits >>> i) & 1) === 1;
  modules[n - 8]![8] = true;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
    case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
    case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
    default: return false;
  }
}

function penaltyScore(grid: boolean[][]): number {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r += 1) {
    let runColor = grid[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      if (grid[r]![c] === runColor) runLen += 1;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c += 1) {
    let runColor = grid[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      if (grid[r]![c] === runColor) runLen += 1;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = grid[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const b = grid[r]![c]!;
      if (grid[r]![c + 1] === b && grid[r + 1]![c] === b && grid[r + 1]![c + 1] === b) score += 3;
    }
  }
  return score;
}

/**
 * Generates a deterministic QR matrix (`true` = dark module) for UTF-8 strings up to 271 bytes.
 */
export function encodeQrMatrix(text: string): boolean[][] {
  if (!text) throw new Error("二维码内容不能为空");
  const bytes = new TextEncoder().encode(text);
  const spec = pickVersion(bytes.length);
  const codewords = encodeCodewords(bytes, spec);
  const { modules, isFunction } = buildMatrixBase(spec);
  const n = spec.size;

  const dataBits: number[] = [];
  for (const cw of codewords) {
    for (let bit = 7; bit >= 0; bit -= 1) dataBits.push((cw >> bit) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step += 1) {
      const r = upward ? n - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const c = right - colOffset;
        if (isFunction[r]![c]) continue;
        const bit = bitIdx < dataBits.length ? dataBits[bitIdx]! === 1 : false;
        bitIdx += 1;
        modules[r]![c] = bit;
      }
    }
    upward = !upward;
  }

  let bestGrid: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? Boolean(val) : (Boolean(val) !== maskPredicate(mask, r, c)))),
    );
    drawFormatBits(candidate, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }
  return bestGrid!;
}
