// Pure local zero-dependency ISO/IEC 18004 QR Code (Level L, Byte mode, V1..V15) SVG generator.
// Security guarantee: encodes sensitive pairing tokens 100% locally in-memory without any external API call.

const EC_BLOCKS_L = [
  null,
  [7, 1], [10, 1], [15, 1], [20, 1], [26, 1],
  [18, 2], [20, 2], [24, 2], [30, 2], [18, 4],
  [20, 4], [24, 4], [26, 4], [30, 4], [22, 6],
];

const ALIGN_POS = [
  null,
  [], [6, 18], [6, 22], [6, 26], [6, 30],
  [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70],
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
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, degree) {
  const gen = rsGeneratorPoly(degree);
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < degree; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function buildFunctionTemplate(version) {
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(topR + dr, leftC + dc, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  const coords = ALIGN_POS[version];
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      if ((i === 0 && j === 0)
        || (i === 0 && j === coords.length - 1)
        || (i === coords.length - 1 && j === 0)) {
        continue;
      }
      const cr = coords[i];
      const cc = coords[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info slots & set dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    isFunc[8][size - 1 - i] = 1;
    if (i < 7) isFunc[size - 1 - i][8] = 1;
  }
  setFunc(4 * version + 9, 8, true);

  // Version info (V >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  let freeBits = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunc[r][c]) freeBits += 1;
    }
  }

  return { size, modules, isFunc, totalCodewords: Math.floor(freeBits / 8) };
}

function drawFormatBits(modules, size, mask) {
  // Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  // First copy around top-left finder
  for (let i = 0; i <= 5; i += 1) modules[i][8] = (bits >>> i) & 1;
  modules[7][8] = (bits >>> 6) & 1;
  modules[8][8] = (bits >>> 7) & 1;
  modules[8][7] = (bits >>> 8) & 1;
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = (bits >>> i) & 1;

  // Second copy split across top-right and bottom-left finders
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = (bits >>> i) & 1;
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = (bits >>> i) & 1;
  modules[size - 8][8] = 1;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function computePenalty(modules, size) {
  let penalty = 0;
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
      if (r < size - 1 && c < size - 1) {
        const sum = modules[r][c] + modules[r][c + 1] + modules[r + 1][c] + modules[r + 1][c + 1];
        if (sum === 0 || sum === 4) penalty += 3;
      }
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) penalty += k * 10;
  return penalty;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let chosenVersion = 0;
  let tpl = null;

  for (let v = 1; v <= 15; v += 1) {
    const candidate = buildFunctionTemplate(v);
    const [ecPerBlock, numBlocks] = EC_BLOCKS_L[v];
    const dataCapCw = candidate.totalCodewords - ecPerBlock * numBlocks;
    const lenBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + lenBits + bytes.length * 8;
    if (neededBits <= dataCapCw * 8) {
      chosenVersion = v;
      tpl = candidate;
      break;
    }
  }
  if (!chosenVersion || !tpl) {
    throw new Error('二维码载荷超出本地编码容量上限 (520 bytes)');
  }

  const [ecPerBlock, numBlocks] = EC_BLOCKS_L[chosenVersion];
  const totalDataCw = tpl.totalCodewords - ecPerBlock * numBlocks;
  const lenBits = chosenVersion <= 9 ? 8 : 16;

  const bitBuf = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i -= 1) {
      bitBuf.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, lenBits);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataCw * 8;
  pushBits(0, Math.min(4, maxBits - bitBuf.length));
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);

  const dataCw = new Uint8Array(totalDataCw);
  for (let i = 0; i < bitBuf.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bitBuf[i + b];
    dataCw[i >>> 3] = byte;
  }
  let padIdx = bitBuf.length >>> 3;
  let toggle = true;
  while (padIdx < totalDataCw) {
    dataCw[padIdx] = toggle ? 0xec : 0x11;
    toggle = !toggle;
    padIdx += 1;
  }

  // Split into RS blocks & interleave
  const shortLen = Math.floor(totalDataCw / numBlocks);
  const numLong = totalDataCw % numBlocks;
  const numShort = numBlocks - numLong;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i += 1) {
    const blkLen = shortLen + (i < numShort ? 0 : 1);
    const blk = dataCw.subarray(offset, offset + blkLen);
    offset += blkLen;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, ecPerBlock));
  }

  const finalCodewords = [];
  const maxDataLen = shortLen + (numLong > 0 ? 1 : 0);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      if (col < dataBlocks[b].length) finalCodewords.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      finalCodewords.push(ecBlocks[b][col]);
    }
  }

  // Zigzag module placement
  const { size, modules: baseModules, isFunc } = tpl;
  let bitIdx = 0;
  const totalStreamBits = finalCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const upward = ((size - 1 - right) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalStreamBits) {
          const cw = finalCodewords[bitIdx >>> 3];
          dark = (cw >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        baseModules[r][c] = dark;
      }
    }
  }

  // Choose optimal mask among 0..7
  let bestMatrix = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, size, mask);
    const score = computePenalty(candidate, size);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMatrix = candidate;
    }
  }

  return {
    version: chosenVersion,
    size,
    modules: bestMatrix,
  };
}

export function renderQrSvg(text, { margin = 3, pixelSize = 236 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const viewSize = size + margin * 2;
  const pathParts = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (modules[r][c]) {
        let run = 1;
        while (c + run < size && modules[r][c + run]) run += 1;
        pathParts.push(`M${c + margin} ${r + margin}h${run}v1h-${run}z`);
        c += run;
      } else {
        c += 1;
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img" aria-label="AWiOS Pairing QR Code">`,
    `<rect width="${viewSize}" height="${viewSize}" rx="2.5" fill="#ffffff"/>`,
    `<path d="${pathParts.join('')}" fill="#0b101a"/>`,
    '</svg>',
  ].join('');
}
