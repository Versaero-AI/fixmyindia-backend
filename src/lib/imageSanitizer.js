// src/lib/imageSanitizer.js — EXIF / metadata removal for PUBLIC image uploads.
//
// Why this exists
// ---------------
// API-level coordinate masking (src/lib/locationPrivacy.js) only protects the
// `lat`/`lng` columns. A camera photograph carries its OWN coordinates in the
// file: EXIF `GPSLatitude`/`GPSLongitude`, plus device serial numbers, Make/
// Model, timestamps, software tags and the embedded EXIF thumbnail. That file
// is served world-readable at GET /files/<name>, so a single public evidence
// image re-identifies the exact incident location and defeats every API
// rounding rule.
//
// Design decisions
// ----------------
// 1. NO NEW DEPENDENCY. The repository has no image library (no sharp, jimp,
//    jpeg-js, pngjs or exifr in package.json / node_modules). Installing one
//    would add a native build (sharp) or a large pure-JS transitive tree for
//    a job that is fundamentally "drop a segment / drop a chunk". This module
//    walks the container structure and removes whole metadata regions.
// 2. LOSSLESS. Nothing is re-encoded: JPEG entropy-code scan data, PNG IDAT
//    and WebP image chunks are copied byte-for-byte, so visual content and
//    image quality are provably untouched (the only change is that metadata
//    regions are gone). A file with no removable metadata comes back
//    BYTE-IDENTICAL — `changed === false` — which keeps existing upload
//    behaviour exactly as it was.
// 3. FAIL CLOSED. If the container cannot be walked with confidence the
//    function returns { ok: false }. Callers must then refuse to publish the
//    file — never fall back to serving the original (see storage.routes.js).
//    Guessing here would risk publishing unverified bytes.
// 4. KEEP-LIST, not drop-list. Every format walks an explicit allow-list of
//    chunks/segments that may survive: anything NOT recognised is dropped
//    (ancillary/metadata) or REJECTED (structurally unknown = ambiguous).
//    A drop-list only removes the names we already know about — an attacker
//    invents a new one (GPS in APP3, a private `prVt` PNG chunk, a `GPSd`
//    WebP chunk...) and it sails through. The keep-list closes that door:
//    an unknown region never reaches the published bytes.
// 5. TWO-PASS OUTPUT VERIFICATION. After building the sanitised bytes, every
//    format re-walks its own OUTPUT: the output must parse strictly and be a
//    FIXED POINT (nothing left to drop). If the rebuilt file would still
//    change, the sanitizer returns { ok:false } and nothing is published.
//
// Formats
// -------
//   image/jpeg  KEEP: the exact JFIF APP0 (length must equal the header plus
//               3*x*y thumbnail bytes), APP2 segments whose payload starts
//               `ICC_PROFILE`, APP14 segments that are exactly the 12-byte
//               `Adobe` block, every coding segment (SOF/DQT/DHT/DRI/SOS/
//               DNL/DHP/EXP/DAC) and standalone TEM/RST markers.
//               DROP: APP1 (EXIF + XMP), APP13 (Photoshop IRB / IPTC), COM
//               comments, every other APPn (APP3/APP12/APP14-non-Adobe/
//               APP15/JFXX/MPF... — they are free-form payload carriers),
//               and everything after the EOI.
//               REJECT: reserved/unknown marker codes (fail closed — their
//               semantics are undefined, so their bytes are never guessed
//               at or republished).
//   image/png   KEEP: IHDR, PLTE, IDAT, IEND, tRNS, gAMA, cHRM, sRGB, iCCP,
//               sBIT, bKGD, hIST, pHYs, acTL, fcTL, fdAT, cICP (APNG +
//               colour-management + rendering chunks), byte-for-byte with
//               their original CRCs.
//               DROP: eXIf, tEXt, zTXt, iTXt, tIME (explicit metadata) and
//               every other ANCILLARY chunk (bit 5 of the first type byte
//               set) — unknown ancillary data is optional by definition.
//               REJECT: unknown CRITICAL chunks (a decoder cannot skip
//               those — the file is not a PNG we understand), IHDR/PLTE/
//               IEND length violations and a file that does not start with
//               IHDR.
//   image/webp  KEEP: VP8/VP8L/VP8X/ALPH/ANIM/ANMF/ICCP/CICP/CGAC.
//               DROP: EXIF, XMP and every other unknown RIFF chunk, plus
//               trailing bytes outside the declared RIFF size. The VP8X
//               flags byte is RECOMPUTED: reserved bits cleared, EXIF/XMP
//               bits cleared, and ICC/ANIM/ALPHA bits cleared when the chunk
//               they advertise is not present (an advertised-but-absent
//               metadata chunk is the only inconsistent option).
//               REJECT: VP8X/ANIM/ANMF with a wrong chunk size.
//   image/gif   NO EXIF, but NOT metadata-free: comment extensions (0xFE),
//               plain-text extensions (0x01), application extensions (0xFF
//               — Adobe XMP ships as one) and trailing bytes after the
//               trailer all carry free-form data. The container is walked
//               block by block: comment / plain-text / non-loop application
//               extensions and trailing bytes are dropped; the graphic-
//               control extension (frame delay + transparency) must be the
//               canonical 8 bytes or the file is REJECTED; the NETSCAPE/
//               ANIMEXTS loop block is kept only in its canonical 6-byte
//               form (extra sub-blocks are STRIPPED by rebuilding the
//               extension); colour tables, image descriptors and LZW data
//               are copied byte-for-byte, so animation frames, timing and
//               pixels are provably preserved. The OUTPUT is then re-walked
//               and every frame LZW-decoded (pixel count must equal
//               width*height) — if that verification fails the sanitizer
//               returns {ok:false} and nothing is published. A file that
//               does not parse strictly (missing trailer, truncated block,
//               bad graphic-control size, LZW data that does not decode) is
//               rejected outright; trailing bytes after the trailer are
//               DROPPED (they are never image content).
//   application/pdf
//               NOT sanitised here. PDFs carry XMP packets, a document info
//               dictionary, GPS/identity fields, embedded files and
//               incremental-update history, none of which can be removed
//               byte-safely without a maintained PDF library. Public PDF
//               uploads are therefore RESTRICTED (storage.routes.js returns
//               415 pdf_publication_restricted); PDFs remain available as
//               private evidence behind the existing authorisation path.

// ---------------------------------------------------------------------------
// Format tables
// ---------------------------------------------------------------------------

// PNG: chunks that may survive, and the ones we always drop by name
// (drop-list first so an accidental overlap can never keep metadata).
const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
const PNG_KEEP_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP',
  'sBIT', 'bKGD', 'hIST', 'pHYs', 'acTL', 'fcTL', 'fdAT', 'cICP'
]);
// Chunks whose payload length is fixed by the specs. A wrong-sized one is
// malformed — dropped rather than republished (none of them are required to
// decode the pixels).
const PNG_FIXED_SIZE = {
  gAMA: 4, cHRM: 32, sRGB: 1, pHYs: 9, acTL: 8, fcTL: 26, cICP: 4
};

// WebP: the only RIFF chunks that may survive.
const WEBP_KEEP_CHUNKS = new Set([
  'VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP', 'CICP', 'CGAC'
]);

// VP8X flag bits. EXIF/XMP always cleared (their chunks are dropped);
// ICC/ANIM/ALPHA cleared when the matching chunk is absent. 0xC1 is the
// reserved-bit mask (bits 7, 6 and 0 must be zero).
const VP8X_EXIF_BIT = 0x08;
const VP8X_XMP_BIT = 0x04;
const VP8X_ICC_BIT = 0x20;
const VP8X_ANIM_BIT = 0x02;
const VP8X_ALPHA_BIT = 0x10;
const VP8X_RESERVED_MASK = 0xc1;

const SANITIZABLE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** MIME types whose public copies must be sanitised. */
function isSanitizableImage(mime) {
  return SANITIZABLE.has(String(mime || '').toLowerCase());
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

// Decide whether an APPn/COM segment survives. Anything not matched here is
// dropped — never kept on a "probably harmless" guess.
function jpegSegmentKept(marker, payload) {
  if (marker === 0xfe) return false; // COM — free text
  if (marker === 0xe0) {
    // APP0: keep ONLY an exact JFIF header. "JFIF\0" + version(2) +
    // units(1) + Xdensity(2) + Ydensity(2) + Xthumb(1) + Ythumb(1) = 14
    // bytes, plus 3*x*y thumbnail bytes. JFXX (extended thumbnail carrier)
    // and foreign APP0 payloads are dropped.
    if (payload.length < 14 || payload.toString('latin1', 0, 5) !== 'JFIF\u0000') return false;
    return payload.length === 14 + 3 * payload[12] * payload[13];
  }
  if (marker === 0xe2) {
    // APP2: keep only the ICC colour profile ("ICC_PROFILE" identifier).
    // MPF (embedded thumbnail) and every foreign id are dropped.
    return payload.length >= 11 && payload.toString('latin1', 0, 11) === 'ICC_PROFILE';
  }
  if (marker === 0xee) {
    // APP14: keep only the exact 12-byte Adobe colour-transform block.
    return payload.length === 12 && payload.toString('latin1', 0, 5) === 'Adobe';
  }
  return false; // APP1 (EXIF/XMP), APP13 (IPTC), APP3..APP15, ...
}

// One strict walk of a JPEG. With `build` it collects the output parts with
// every non-kept segment and post-EOI byte removed; `changed` reports whether
// anything would be dropped.
function walkJpeg(buf, build) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return { ok: false, reason: 'too_small' };
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return { ok: false, reason: 'not_jpeg' };

  const parts = build ? [buf.subarray(0, 2)] : null;
  let i = 2; // past SOI
  let changed = false;
  let sawEoi = false;

  while (i < buf.length) {
    if (buf[i] !== 0xff) return { ok: false, reason: 'not_at_marker' };

    // Skip 0xFF fill bytes, then read the marker code.
    let j = i;
    while (j < buf.length && buf[j] === 0xff) j += 1;
    if (j >= buf.length) return { ok: false, reason: 'truncated' };
    const marker = buf[j];

    if (marker === 0x00) return { ok: false, reason: 'stray_stuff_byte' };
    if (marker === 0xd8) return { ok: false, reason: 'nested_soi' };

    // EOI ends the image. Everything the file carries after it is dropped —
    // trailing bytes are a classic place to park data a naive reader skips.
    if (marker === 0xd9) {
      if (build) parts.push(buf.subarray(i, j + 1));
      sawEoi = true;
      i = j + 1;
      break;
    }

    // Standalone markers (TEM, restart markers) carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (build) parts.push(buf.subarray(i, j + 1));
      i = j + 1;
      continue;
    }

    const isAppn = marker >= 0xe0 && marker <= 0xef;
    const isCom = marker === 0xfe;
    const isStructural =
      (marker >= 0xc0 && marker <= 0xcf) || marker === 0xda || (marker >= 0xdb && marker <= 0xdf);

    // Reserved / unknown marker codes (0x02-0xBF outside the structural
    // range, 0xF0-0xFD JPG-extension codes): semantics are undefined, so
    // their bytes are never guessed at — REJECT and publish nothing.
    if (!isAppn && !isCom && !isStructural) {
      return { ok: false, reason: `unknown_marker_0x${marker.toString(16)}` };
    }

    if (j + 3 > buf.length) return { ok: false, reason: 'truncated' };
    const len = buf.readUInt16BE(j + 1);
    if (len < 2) return { ok: false, reason: 'bad_segment_length' };
    const segEnd = j + 1 + len;
    if (segEnd > buf.length) return { ok: false, reason: 'truncated' };

    if ((isAppn || isCom) && !jpegSegmentKept(marker, buf.subarray(j + 3, segEnd))) {
      changed = true; // metadata region dropped
      i = segEnd;
      continue;
    }

    // Structural segments (and the kept APP0/APP2/APP14) are copied
    // byte-for-byte.
    if (build) parts.push(buf.subarray(i, segEnd));

    if (marker === 0xda) {
      // Start Of Scan: the header segment is copied above, then the entropy-
      // coded data runs to the next marker. Inside the scan, 0xFF 0x00 is a
      // stuffed byte and 0xFF 0xD0-0xD7 are restart markers — neither ends
      // the scan, so both are skipped as pairs.
      let k = segEnd;
      while (k < buf.length) {
        if (buf[k] === 0xff) {
          const nx = k + 1;
          if (nx >= buf.length) return { ok: false, reason: 'truncated' };
          const b = buf[nx];
          if (b === 0x00 || (b >= 0xd0 && b <= 0xd7)) {
            k += 2;
            continue;
          }
          if (b === 0xff) {
            k += 1; // fill byte — keep scanning
            continue;
          }
          break; // a real marker ends the scan
        }
        k += 1;
      }
      if (k >= buf.length) return { ok: false, reason: 'missing_eoi' };
      if (build) parts.push(buf.subarray(segEnd, k));
      i = k; // the outer loop resumes on that marker
      continue;
    }

    i = segEnd;
  }

  if (!sawEoi) return { ok: false, reason: 'missing_eoi' };
  if (i < buf.length) changed = true; // bytes after EOI are discarded
  return { ok: true, parts, changed };
}

function sanitizeJpeg(buf) {
  const first = walkJpeg(buf, true);
  if (!first.ok) return { ok: false, reason: first.reason };
  const out = Buffer.concat(first.parts);
  const changed = first.changed || out.length !== buf.length;

  // Verify the OUTPUT: it must walk strictly and be a fixed point (no
  // segment left that a second pass would drop).
  const second = walkJpeg(out, true);
  if (!second.ok) return { ok: false, reason: `output_verification:${second.reason}` };
  if (second.changed) return { ok: false, reason: 'output_verification:still_carries_metadata' };
  if (Buffer.concat(second.parts).length !== out.length) {
    return { ok: false, reason: 'output_verification:rebuild_mismatch' };
  }

  return { ok: true, buffer: out, changed };
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------
function walkPng(buf, build) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!Buffer.isBuffer(buf) || buf.length < 8) return { ok: false, reason: 'too_small' };
  if (!sig.every((b, idx) => buf[idx] === b)) return { ok: false, reason: 'not_png' };

  const parts = build ? [buf.subarray(0, 8)] : null;
  let i = 8;
  let changed = false;
  let sawIhdr = false;
  let sawIend = false;
  let firstChunk = true;

  while (i < buf.length) {
    if (i + 12 > buf.length) return { ok: false, reason: 'truncated' };
    const len = buf.readUInt32BE(i);
    if (len > 0x7fffffff) return { ok: false, reason: 'bad_chunk_length' };
    if (i + 12 + len > buf.length) return { ok: false, reason: 'truncated' };

    const type = buf.toString('latin1', i + 4, i + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return { ok: false, reason: 'bad_chunk_type' };

    const end = i + 12 + len;

    // Structural validation — a malformed container is rejected, never
    // repaired by guesswork.
    if (firstChunk && type !== 'IHDR') return { ok: false, reason: 'first_chunk_not_ihdr' };
    firstChunk = false;
    if (type === 'IHDR') {
      if (sawIhdr) return { ok: false, reason: 'duplicate_ihdr' };
      if (len !== 13) return { ok: false, reason: 'bad_ihdr_length' };
    }
    if (type === 'IEND' && len !== 0) return { ok: false, reason: 'bad_iend_length' };
    if (type === 'PLTE' && (len === 0 || len > 768 || len % 3 !== 0)) {
      return { ok: false, reason: 'bad_plte_length' };
    }

    if (type === 'IHDR') sawIhdr = true;
    if (type === 'IEND') sawIend = true;

    let keep;
    if (PNG_DROP_CHUNKS.has(type)) {
      keep = false; // explicit metadata: eXIf / tEXt / zTXt / iTXt / tIME
    } else if (PNG_KEEP_CHUNKS.has(type)) {
      keep = true;
      const fixed = PNG_FIXED_SIZE[type];
      if (fixed !== undefined && len !== fixed) keep = false; // malformed — drop
    } else {
      // Unknown chunk. Ancillary (bit 5 of the first type letter set) is
      // optional by definition — drop it. Critical means a decoder cannot
      // skip it: the file is not a PNG we understand — REJECT.
      const ancillary = (type.charCodeAt(0) & 0x20) !== 0;
      if (!ancillary) return { ok: false, reason: `unknown_critical_chunk_${type}` };
      keep = false;
    }

    if (!keep) {
      changed = true;
      i = end;
      continue;
    }

    // Kept chunks are copied byte-for-byte, so their CRCs stay valid without
    // recomputation and the compressed IDAT stream is untouched.
    if (build) parts.push(buf.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }

  if (!sawIhdr || !sawIend) return { ok: false, reason: 'missing_ihdr_or_iend' };
  if (i < buf.length) changed = true; // trailing junk after IEND
  return { ok: true, parts, changed };
}

function sanitizePng(buf) {
  const first = walkPng(buf, true);
  if (!first.ok) return { ok: false, reason: first.reason };
  const out = Buffer.concat(first.parts);
  const changed = first.changed || out.length !== buf.length;

  const second = walkPng(out, true);
  if (!second.ok) return { ok: false, reason: `output_verification:${second.reason}` };
  if (second.changed) return { ok: false, reason: 'output_verification:still_carries_metadata' };
  if (Buffer.concat(second.parts).length !== out.length) {
    return { ok: false, reason: 'output_verification:rebuild_mismatch' };
  }

  return { ok: true, buffer: out, changed };
}

// ---------------------------------------------------------------------------
// WebP (RIFF container)
// ---------------------------------------------------------------------------
function walkWebp(buf, build) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { ok: false, reason: 'too_small' };
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') {
    return { ok: false, reason: 'not_webp' };
  }

  const riffSize = buf.readUInt32LE(4);
  const total = 8 + riffSize;
  if (total > buf.length) return { ok: false, reason: 'truncated' };

  // Pass A — collect and validate every chunk before building anything, so
  // the VP8X flags can be recomputed from the chunk set that SURVIVES.
  const chunks = [];
  let i = 12;
  while (i + 8 <= total) {
    const type = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    const dataStart = i + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > total) return { ok: false, reason: 'truncated' };
    const next = dataEnd + (size & 1); // chunks are padded to even length
    if (next > total && size % 2 === 1 && dataEnd === total) {
      return { ok: false, reason: 'truncated' }; // missing pad byte
    }

    // Wrong-sized structurally-defined chunks are malformed → REJECT.
    if (type === 'VP8X' && size !== 10) return { ok: false, reason: 'bad_vp8x_size' };
    if (type === 'ANIM' && size !== 6) return { ok: false, reason: 'bad_anim_size' };
    if (type === 'ANMF' && size < 16) return { ok: false, reason: 'bad_anmf_size' };

    chunks.push({ type, start: i, next, dataStart, keep: WEBP_KEEP_CHUNKS.has(type) });
    i = next;
  }

  const typesPresent = new Set(chunks.map((c) => c.type));
  // An animated WebP has no top-level VP8/VP8L — its frames live in ANMF.
  const sawImage =
    typesPresent.has('VP8 ') || typesPresent.has('VP8L') || typesPresent.has('ANMF');

  let changed = chunks.some((c) => !c.keep); // unknown/metadata chunks dropped
  if (i < total) changed = true; // unreadable tail inside RIFF
  if (buf.length > total) changed = true; // bytes past the RIFF declaration

  if (!sawImage) return { ok: false, reason: 'no_image_chunk' };

  if (!build) return { ok: true, chunks, changed };

  // Pass B — copy the kept chunks; recompute the VP8X flags so they
  // advertise exactly what the output contains.
  const parts = [buf.subarray(0, 12)];
  for (const c of chunks) {
    if (!c.keep) continue;
    if (c.type === 'VP8X') {
      const flags = buf[c.dataStart];
      let cleared = flags & ~(VP8X_RESERVED_MASK | VP8X_EXIF_BIT | VP8X_XMP_BIT);
      if (!typesPresent.has('ICCP')) cleared &= ~VP8X_ICC_BIT;
      if (!typesPresent.has('ANIM')) cleared &= ~VP8X_ANIM_BIT;
      if (!typesPresent.has('ALPH')) cleared &= ~VP8X_ALPHA_BIT;
      if (cleared !== flags) changed = true;
      const copy = Buffer.from(buf.subarray(c.start, c.next));
      copy[8] = cleared; // flags is the first byte of the chunk payload
      parts.push(copy);
    } else {
      parts.push(buf.subarray(c.start, c.next));
    }
  }

  return { ok: true, parts, changed };
}

function sanitizeWebp(buf) {
  const first = walkWebp(buf, true);
  if (!first.ok) return { ok: false, reason: first.reason };
  const out = Buffer.concat(first.parts);
  // RIFF declares the size of everything after its own size field.
  out.writeUInt32LE(out.length - 8, 4);
  const changed = first.changed || out.length !== buf.length;

  // Verify the OUTPUT: strict walk, nothing left to drop, and rebuilding it
  // again must be byte-stable (the VP8X recomputation is idempotent).
  const second = walkWebp(out, true);
  if (!second.ok) return { ok: false, reason: `output_verification:${second.reason}` };
  if (second.changed) return { ok: false, reason: 'output_verification:still_carries_metadata' };
  const secondOut = Buffer.concat(second.parts);
  secondOut.writeUInt32LE(secondOut.length - 8, 4);
  if (!secondOut.equals(out)) {
    return { ok: false, reason: 'output_verification:rebuild_mismatch' };
  }

  return { ok: true, buffer: out, changed };
}

// ---------------------------------------------------------------------------
// GIF
// ---------------------------------------------------------------------------

// Walk a data-sub-block stream ([len][bytes]...0x00) starting at `start`.
// Returns the offset just past the 0x00 terminator, or -1 if truncated.
function gifSubBlockEnd(buf, start) {
  let j = start;
  for (;;) {
    if (j >= buf.length) return -1;
    const len = buf[j];
    if (len === 0) return j + 1;
    j += 1 + len;
    if (j > buf.length) return -1;
  }
}

// Concatenate the payloads of a data-sub-block stream [start, end).
function gifConcatSubBlocks(buf, start, end) {
  const out = [];
  let j = start;
  while (j < end - 1) {
    const len = buf[j];
    out.push(buf.subarray(j + 1, j + 1 + len));
    j += 1 + len;
  }
  return Buffer.concat(out);
}

// Strict GIF LZW verification: decode the stream and require that it yields
// EXACTLY expectedPixels pixels and terminates with EOI. Only each entry's
// length and first pixel are tracked — enough to count output pixels without
// materialising the raster. A stream that underflows, overruns, references a
// not-yet-defined code or never sends EOI is malformed and is rejected.
function gifLzwPixelCount(minCodeSize, bytes, expectedPixels) {
  if (!Number.isInteger(minCodeSize) || minCodeSize < 2 || minCodeSize > 8) {
    return { ok: false, reason: 'bad_lzw_min_code_size' };
  }
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  let codeSize;
  let table; // code -> { len, first }
  let nextCode;
  let prev;

  const reset = () => {
    codeSize = minCodeSize + 1;
    table = new Array(clearCode);
    for (let k = 0; k < clearCode; k += 1) table[k] = { len: 1, first: k };
    nextCode = eoiCode + 1;
    prev = null;
  };
  reset();

  let bitPos = 0;
  const totalBits = bytes.length * 8;
  let count = 0;
  let sawEoi = false;

  while (bitPos + codeSize <= totalBits) {
    let code = 0;
    for (let k = 0; k < codeSize; k += 1) {
      const p = bitPos + k;
      code |= ((bytes[p >> 3] >> (p & 7)) & 1) << k;
    }
    bitPos += codeSize;

    if (code === clearCode) {
      reset();
      continue;
    }
    if (code === eoiCode) {
      sawEoi = true;
      break;
    }

    let entry;
    if (code < nextCode && table[code]) {
      entry = table[code];
    } else if (code === nextCode && prev) {
      // KwKwK: the code being defined right now.
      entry = { len: prev.len + 1, first: prev.first };
    } else {
      return { ok: false, reason: 'bad_lzw_code' };
    }

    count += entry.len;
    if (count > expectedPixels) return { ok: false, reason: 'lzw_pixel_overrun' };

    if (prev) {
      table[nextCode] = { len: prev.len + 1, first: entry.first };
      nextCode += 1;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    prev = entry;
  }

  if (!sawEoi) return { ok: false, reason: 'missing_lzw_eoi' };
  if (count !== expectedPixels) {
    return { ok: false, reason: `lzw_pixel_count_mismatch:${count}!=${expectedPixels}` };
  }
  return { ok: true, pixels: count };
}

// One strict structural walk of a GIF. With `build` it also collects the
// output parts with comment / plain-text / non-loop application extensions
// and post-trailer bytes removed; `changed` reports whether anything was
// dropped or rebuilt. Every image frame's LZW stream is decoded and must
// produce exactly width*height pixels — in BOTH the input and (via the
// second walk in sanitizeGif) the output.
function walkGif(buf, build) {
  if (!Buffer.isBuffer(buf) || buf.length < 14) return { ok: false, reason: 'too_small' };
  const sig = buf.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return { ok: false, reason: 'not_gif' };

  const packed = buf[10];
  let i = 13;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 7) + 1));
    if (i + gctSize > buf.length) return { ok: false, reason: 'truncated' };
    i += gctSize;
  }

  const parts = build ? [buf.subarray(0, i)] : null;
  let changed = false;
  let frames = 0;

  while (i < buf.length) {
    const block = buf[i];

    if (block === 0x21) {
      // Extension: 0x21, label, then a data-sub-block stream.
      if (i + 2 > buf.length) return { ok: false, reason: 'truncated' };
      const label = buf[i + 1];
      const end = gifSubBlockEnd(buf, i + 2);
      if (end < 0) return { ok: false, reason: 'truncated' };

      if (label === 0xf9) {
        // Graphic Control Extension — frame delay + transparency: KEEP, but
        // ONLY the canonical form: block size 0x04, exactly four payload
        // bytes and the terminator — total 8 bytes (end === i + 8). An
        // extended GCE is a smuggling channel (arbitrary sub-blocks after
        // the fixed fields), so a non-canonical one is REJECTED.
        if (end !== i + 8 || buf[i + 2] !== 0x04) {
          return { ok: false, reason: 'bad_graphic_control_extension' };
        }
        if (build) parts.push(buf.subarray(i, end));
      } else if (label === 0xfe) {
        // Comment extension — free-form metadata: DROP.
        changed = true;
      } else if (label === 0xff) {
        // Application extension. KEEP only the animation loop-control
        // blocks (NETSCAPE2.0 / ANIMEXTS1.0) in canonical form; everything
        // else — Adobe XMP ships here as "XMPData" — is metadata and is
        // DROPPED. The id is the FULL 11 bytes after the 0x0B length: an
        // 8-byte prefix check would accept "NETSCAPEXYZ...".
        const idLen = buf[i + 2];
        let loopId = false;
        if (idLen === 11) {
          const appId = buf.toString('latin1', i + 3, i + 14);
          loopId = appId === 'NETSCAPE2.0' || appId === 'ANIMEXTS1.0';
        }
        if (!loopId) {
          changed = true; // dropped (XMP / foreign / truncated id)
        } else {
          const p = i + 14; // first payload sub-block (the loop count block)
          const loopFirst = p < end - 1 && buf[p] === 0x03 && buf[p + 1] === 0x01;
          const canonical = loopFirst && end === p + 5; // [03][01 lo hi][00]
          if (canonical) {
            if (build) parts.push(buf.subarray(i, end));
          } else if (loopFirst) {
            // The loop block is first but extra sub-blocks follow — those
            // bytes are unbounded attacker-controlled data. REBUILD the
            // canonical extension and strip the junk.
            changed = true;
            if (build) {
              parts.push(Buffer.concat([
                buf.subarray(i, p + 4), // 0x21 0xFF 0x0B + 11-byte id + [03][01 lo hi]
                Buffer.from([0x00])
              ]));
            }
          } else {
            // Not the loop payload we trust (or empty): DROP rather than
            // republish unknown data under a trusted id.
            changed = true;
          }
        }
      } else if (label === 0x01) {
        // Plain-Text Extension — renders literal text into the image.
        // Stripping it would CHANGE the visual content, keeping it may
        // carry identity data: ambiguous → REJECT the file.
        return { ok: false, reason: 'plain_text_extension' };
      } else {
        // Unknown extension label — semantics unknown → ambiguous → REJECT.
        return { ok: false, reason: `unknown_extension_0x${label.toString(16)}` };
      }
      i = end;
      continue;
    }

    if (block === 0x2c) {
      // Image descriptor + optional local colour table + LZW data.
      if (i + 10 > buf.length) return { ok: false, reason: 'truncated' };
      const ipacked = buf[i + 9];
      let j = i + 10;
      if (ipacked & 0x80) {
        const lctSize = 3 * (1 << ((ipacked & 7) + 1));
        j += lctSize;
      }
      if (j >= buf.length) return { ok: false, reason: 'truncated' };
      const minCodeSize = buf[j];
      j += 1;
      const end = gifSubBlockEnd(buf, j);
      if (end < 0) return { ok: false, reason: 'truncated' };

      const width = buf.readUInt16LE(i + 5);
      const height = buf.readUInt16LE(i + 7);
      const lzw = gifConcatSubBlocks(buf, j, end);
      const decoded = gifLzwPixelCount(minCodeSize, lzw, width * height);
      if (!decoded.ok) return { ok: false, reason: decoded.reason };

      if (build) parts.push(buf.subarray(i, end));
      frames += 1;
      i = end;
      continue;
    }

    if (block === 0x3b) {
      // Trailer — the GIF ends here. Anything after it is dropped (never
      // image content, and a classic place to park data).
      if (build) parts.push(buf.subarray(i, i + 1));
      i += 1;
      if (i < buf.length) changed = true; // trailing bytes after the trailer
      return { ok: true, changed, frames, parts, end: i };
    }

    return { ok: false, reason: `unexpected_block_0x${block.toString(16)}` };
  }

  return { ok: false, reason: 'missing_trailer' };
}

function sanitizeGif(buf) {
  const first = walkGif(buf, true);
  if (!first.ok) return { ok: false, reason: first.reason };
  if (first.frames === 0) return { ok: false, reason: 'no_frames' };

  const out = Buffer.concat(first.parts);
  const changed = first.changed || out.length !== buf.length;

  // Verify the OUTPUT by walking + LZW-decoding it again: it must be structurally
  // clean (nothing left to drop), keep the same frame count, and every frame
  // must still decode to exactly width*height pixels. Never publish
  // unverified bytes.
  const second = walkGif(out, true);
  if (!second.ok) return { ok: false, reason: `output_verification:${second.reason}` };
  if (second.changed) return { ok: false, reason: 'output_verification:still_carries_metadata' };
  if (second.frames !== first.frames) {
    return { ok: false, reason: 'output_verification:frame_count_changed' };
  }

  return { ok: true, buffer: out, changed };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function dispatch(buf, mime) {
  switch (String(mime || '').toLowerCase()) {
    case 'image/jpeg':
      return sanitizeJpeg(buf);
    case 'image/png':
      return sanitizePng(buf);
    case 'image/webp':
      return sanitizeWebp(buf);
    case 'image/gif':
      return sanitizeGif(buf);
    default:
      return { ok: false, reason: 'unsupported_mime' };
  }
}

/**
 * Remove EXIF GPS and other sensitive metadata from an image.
 *
 * @param {Buffer} buf original file bytes (never mutated)
 * @param {string} mime verified content type
 * @returns {{ok:true, buffer:Buffer, changed:boolean} | {ok:false, reason:string}}
 *   ok:true  — `buffer` is safe to publish; `changed` is false when the input
 *              already carried no removable metadata (output is byte-identical).
 *   ok:false — the container could not be walked; the caller MUST NOT publish
 *              the original bytes.
 */
function sanitizeImage(buf, mime) {
  if (!Buffer.isBuffer(buf)) return { ok: false, reason: 'not_a_buffer' };
  return dispatch(buf, mime);
}

/**
 * True when the file carries at least one removable metadata region (or
 * trailing bytes after the image). Used by the existing-uploads backfill to
 * decide which public files still need remediation, and by tests to prove a
 * fixture really does contain GPS before it is sanitised.
 */
function needsSanitization(buf, mime) {
  const r = dispatch(buf, mime);
  if (!r.ok) return false;
  return r.changed;
}

module.exports = {
  isSanitizableImage,
  sanitizeImage,
  needsSanitization
};
