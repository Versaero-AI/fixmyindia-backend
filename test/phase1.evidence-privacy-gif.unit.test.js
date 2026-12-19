// test/phase1.evidence-privacy-gif.unit.test.js
// §2 of the evidence-privacy remediation — the GIF sanitiser, tested
// STRUCTURALLY against the actual bytes. No server, no database, no image
// tooling: the suite contains its own independent GIF block walker and its
// own LZW DECODER, so a wrong claim inside src/lib/imageSanitizer.js cannot
// pass an assertion here.
//
//   GIF-1  a GIF carrying comments + Adobe XMP sanitises to byte-equality
//          with the independently-built clean fixture
//   GIF-2  output structure: no comments, no plain-text, no unknown
//          extensions, only the NETSCAPE loop control, 2 frames, ends
//          exactly at the trailer, zero trailing bytes
//   GIF-3  the raw bytes carry no comment / XMP / serial strings anymore
//   GIF-4  a metadata-free GIF passes through byte-identically
//   GIF-5  the OUTPUT decodes: every frame yields exactly width*height
//          pixels (the decoder here is independent of the sanitizer's)
//   GIF-6  animation is preserved: decoded pixel arrays are identical to
//          the input's, and the graphic-control extensions (frame timing)
//          are byte-identical
//   GIF-7  metadata detection is GIF-NATIVE, not EXIF-based: the dirty
//          fixture contains no EXIF at all and is still detected as dirty
//   GIF-8  malformed containers are rejected (truncated / no trailer /
//          not a GIF) and a rejection yields NO bytes to publish
//   GIF-9  a plain-text extension is ambiguous -> rejected
//   GIF-10 an unknown extension label is ambiguous -> rejected
//   GIF-11 corrupted LZW data and an out-of-range code size are rejected
//   GIF-12 bytes after the trailer are stripped, never published
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeImage } = require('../src/lib/imageSanitizer');
const {
  DIRTY_GIF,
  CLEAN_GIF,
  TRUNC_GIF
} = require('./fixtures/evidence-privacy-fixtures.js');

// ---------------------------------------------------------------------------
// Independent GIF block walker (test-side). Returns every extension class,
// every frame's LZW payload location, and where the trailer sits. Throws on
// anything that does not parse structurally — the sanitizer's opinion is
// never consulted here.
// ---------------------------------------------------------------------------
function subBlockEnd(buf, start) {
  let j = start;
  for (;;) {
    if (j >= buf.length) return -1;
    const len = buf[j];
    if (len === 0) return j + 1;
    j += 1 + len;
  }
}

function concatSubBlocks(buf, start, end) {
  const parts = [];
  let j = start;
  while (j < end - 1) {
    const len = buf[j];
    parts.push(buf.subarray(j + 1, j + 1 + len));
    j += 1 + len;
  }
  return Buffer.concat(parts);
}

function parseGif(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 14, 'GIF too small');
  const sig = buf.toString('latin1', 0, 6);
  assert.ok(sig === 'GIF87a' || sig === 'GIF89a', `bad signature ${sig}`);

  const packed = buf[10];
  let i = 13;
  if (packed & 0x80) i += 3 * (1 << ((packed & 7) + 1));

  const out = {
    width: buf.readUInt16LE(6),
    height: buf.readUInt16LE(8),
    frames: [],
    gces: [],
    comments: [],
    apps: [],
    plainText: 0,
    unknown: [],
    trailerAt: -1,
    trailingBytes: 0
  };

  while (i < buf.length) {
    const block = buf[i];
    if (block === 0x21) {
      const label = buf[i + 1];
      const end = subBlockEnd(buf, i + 2);
      assert.notEqual(end, -1, 'truncated extension');
      if (label === 0xf9) out.gces.push(buf.subarray(i, end));
      else if (label === 0xfe) out.comments.push(buf.subarray(i, end));
      else if (label === 0x01) out.plainText += 1;
      else if (label === 0xff) {
        const idLen = buf[i + 2];
        // The application id is the first 8 bytes ("NETSCAPE" + auth "2.0",
        // Adobe's "XMPData\0" + auth); trailing NULs are not part of it.
        const id = idLen >= 8
          ? buf.toString('latin1', i + 3, i + 11)
          : buf.toString('latin1', i + 3, i + 3 + idLen);
        out.apps.push(id.replace(/\0+$/, ''));
      } else out.unknown.push(label);
      i = end;
    } else if (block === 0x2c) {
      const ipacked = buf[i + 9];
      let j = i + 10;
      if (ipacked & 0x80) j += 3 * (1 << ((ipacked & 7) + 1));
      const minCodePos = j;
      j += 1;
      const end = subBlockEnd(buf, j);
      assert.notEqual(end, -1, 'truncated image data');
      out.frames.push({
        minCodePos,
        minCode: buf[minCodePos],
        payloadStart: j,
        payloadEnd: end - 1, // index of the 0x00 terminator
        width: buf.readUInt16LE(i + 5),
        height: buf.readUInt16LE(i + 7)
      });
      i = end;
    } else if (block === 0x3b) {
      out.trailerAt = i;
      i += 1;
      out.trailingBytes = buf.length - i;
      break;
    } else {
      assert.fail(`unexpected GIF block 0x${block.toString(16)} at ${i}`);
    }
  }
  assert.notEqual(out.trailerAt, -1, 'GIF has no trailer');
  return out;
}

// ---------------------------------------------------------------------------
// Independent GIF LZW decoder (test-side): returns the pixel index array of
// one frame. Strict: underruns and undefined codes throw.
// ---------------------------------------------------------------------------
function lzwDecode(minCodeSize, data) {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let dict = [];
  const reset = () => {
    dict = [];
    for (let k = 0; k < clear; k += 1) dict[k] = [k];
    dict[clear] = [];
    dict[eoi] = [];
    codeSize = minCodeSize + 1;
  };
  reset();

  const out = [];
  let bitBuf = 0;
  let bitLen = 0;
  let p = 0;
  let prev = null;
  const readCode = () => {
    while (bitLen < codeSize) {
      if (p >= data.length) return null;
      bitBuf |= data[p] << bitLen;
      p += 1;
      bitLen += 8;
    }
    const code = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>>= codeSize;
    bitLen -= codeSize;
    return code;
  };

  for (;;) {
    const code = readCode();
    if (code === null) throw new Error('lzw underrun');
    if (code === clear) {
      reset();
      prev = null;
      continue;
    }
    if (code === eoi) break;
    let entry;
    if (code < dict.length && dict[code] && dict[code].length) {
      entry = dict[code];
    } else if (prev) {
      entry = prev.concat([prev[0]]); // KwKwK
    } else {
      throw new Error(`lzw bad code ${code}`);
    }
    for (let k = 0; k < entry.length; k += 1) out.push(entry[k]);
    if (prev) {
      dict.push(prev.concat([entry[0]]));
      if (dict.length === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    prev = entry;
  }
  return out;
}

function decodeFrames(buf) {
  const g = parseGif(buf);
  return g.frames.map((f) =>
    lzwDecode(f.minCode, concatSubBlocks(buf, f.payloadStart, f.payloadEnd))
  );
}

// Fixture proofs — the suite's claims about its own bytes.
const dirtyIn = parseGif(DIRTY_GIF);
assert.equal(dirtyIn.comments.length >= 1, true, 'DIRTY_GIF carries comment extensions');
assert.equal(dirtyIn.apps.some((a) => a.startsWith('XMPData')), true, 'DIRTY_GIF carries Adobe XMP');
assert.equal(dirtyIn.frames.length, 2, 'DIRTY_GIF is a 2-frame animation');

// ===========================================================================
// GIF-1 / GIF-2 / GIF-3 — sanitised output
// ===========================================================================
test('GIF-1: a GIF with comments + Adobe XMP sanitises to byte-equality with the clean fixture', () => {
  const r = sanitizeImage(DIRTY_GIF, 'image/gif');
  assert.equal(r.ok, true, 'a dirty-but-well-formed GIF must be sanitised, not rejected');
  assert.equal(r.changed, true, 'metadata was removed, so the file changed');
  assert.equal(r.buffer.equals(CLEAN_GIF), true, 'output equals the independently-built clean fixture');
  assert.equal(r.buffer.length, CLEAN_GIF.length);
});

test('GIF-2: the output structure carries no metadata blocks — only loop control and 2 frames', () => {
  const out = sanitizeImage(DIRTY_GIF, 'image/gif').buffer;
  const g = parseGif(out);
  assert.equal(g.comments.length, 0, 'every comment extension removed');
  assert.equal(g.plainText, 0, 'no plain-text extension');
  assert.deepEqual(g.unknown, [], 'no unknown extensions');
  assert.deepEqual(g.apps, ['NETSCAPE'], 'only the animation loop-control application extension remains');
  assert.equal(g.frames.length, 2, 'both frames survive');
  assert.equal(g.trailingBytes, 0, 'no trailing bytes after the trailer');
  assert.equal(g.trailerAt, out.length - 1, 'the file ends exactly at the trailer');
});

test('GIF-3: no comment / XMP / serial string survives in the raw output bytes', () => {
  const out = sanitizeImage(DIRTY_GIF, 'image/gif').buffer;
  assert.equal(out.includes(Buffer.from('GPS 20.2961')), false, 'comment GPS text unrecoverable');
  assert.equal(out.includes(Buffer.from('SERIAL12345')), false, 'device serial unrecoverable');
  assert.equal(out.includes(Buffer.from('XMPData')), false, 'Adobe XMP unrecoverable');
  assert.equal(out.includes(Buffer.from('Exif')), false, 'no EXIF anywhere (GIFs carry none anyway)');
  assert.equal(out.includes(Buffer.from('NETSCAPE')), true, 'animation loop control preserved');
  // The input really did carry those strings (proof the test is meaningful).
  assert.equal(DIRTY_GIF.includes(Buffer.from('GPS 20.2961')), true);
  assert.equal(DIRTY_GIF.includes(Buffer.from('XMPData')), true);
});

// ===========================================================================
// GIF-4 — clean passthrough
// ===========================================================================
test('GIF-4: a metadata-free GIF passes through byte-identically (changed=false)', () => {
  const r = sanitizeImage(CLEAN_GIF, 'image/gif');
  assert.equal(r.ok, true);
  assert.equal(r.changed, false, 'nothing to remove — the bytes are not rewritten');
  assert.equal(r.buffer.equals(CLEAN_GIF), true);
});

// ===========================================================================
// GIF-5 / GIF-6 — decode the OUTPUT independently
// ===========================================================================
test('GIF-5: the sanitised output DECODES — every frame yields exactly width*height pixels', () => {
  const out = sanitizeImage(DIRTY_GIF, 'image/gif').buffer;
  const g = parseGif(out);
  assert.equal(g.width, 32);
  assert.equal(g.height, 32);
  const frames = decodeFrames(out); // throws on any LZW problem
  assert.equal(frames.length, 2, 'both frames decode');
  for (let k = 0; k < frames.length; k += 1) {
    assert.equal(
      frames[k].length,
      g.width * g.height,
      `frame ${k} must decode to exactly width*height pixels`
    );
  }
  // The input decodes too — otherwise "visuals preserved" would be vacuous.
  const inFrames = decodeFrames(DIRTY_GIF);
  assert.equal(inFrames.length, 2);
  assert.equal(inFrames[0].length, g.width * g.height);
});

test('GIF-6: animation is preserved — identical decoded pixels and byte-identical frame timing', () => {
  const out = sanitizeImage(DIRTY_GIF, 'image/gif').buffer;
  const pxIn = decodeFrames(DIRTY_GIF);
  const pxOut = decodeFrames(out);
  assert.equal(pxOut.length, pxIn.length, 'same frame count');
  for (let k = 0; k < pxIn.length; k += 1) {
    assert.equal(
      Buffer.from(pxOut[k]).equals(Buffer.from(pxIn[k])),
      true,
      `frame ${k} pixels must be byte-identical — sanitisation is lossless`
    );
  }
  // Graphic-control extensions carry the frame delay + transparency: the
  // timing metadata must be byte-identical, not "re-created".
  const gceIn = parseGif(DIRTY_GIF).gces;
  const gceOut = parseGif(out).gces;
  assert.equal(gceOut.length, gceIn.length, 'same number of frame-timing blocks');
  for (let k = 0; k < gceIn.length; k += 1) {
    assert.equal(gceOut[k].equals(gceIn[k]), true, `graphic-control block ${k} byte-identical`);
  }
});

// ===========================================================================
// GIF-7 — detection is GIF-native, not EXIF-based
// ===========================================================================
test('GIF-7: metadata detection does not rely on EXIF — the dirty fixture contains none and is still detected', () => {
  // No JPEG/EXIF structure exists in a GIF at all...
  assert.equal(DIRTY_GIF.includes(Buffer.from('Exif')), false, 'the fixture has no EXIF');
  assert.equal(DIRTY_GIF.includes(Buffer.from('GPS IFD')), false);
  // ...yet the sanitizer must flag it as carrying removable metadata.
  const r = sanitizeImage(DIRTY_GIF, 'image/gif');
  assert.equal(r.changed, true, 'comment/XMP metadata is detected by walking the GIF itself');
  // And a clean GIF — also EXIF-free — is NOT flagged: detection is precise.
  assert.equal(sanitizeImage(CLEAN_GIF, 'image/gif').changed, false);
});

// ===========================================================================
// GIF-8 — malformed containers rejected, no bytes produced
// ===========================================================================
test('GIF-8: malformed containers are rejected and a rejection yields NO bytes to publish', () => {
  for (const [label, buf, reason] of [
    ['truncated', TRUNC_GIF, 'truncated'],
    ['no-trailer', CLEAN_GIF.subarray(0, CLEAN_GIF.length - 1), 'missing_trailer'],
    ['not-a-gif', Buffer.from('hello world this is not a gif at all'), 'not_gif'],
    ['too-small', Buffer.from('GIF89a'), 'too_small']
  ]) {
    const r = sanitizeImage(buf, 'image/gif');
    assert.equal(r.ok, false, `${label} must be rejected`);
    assert.equal(r.reason, reason, `${label} rejection reason`);
    assert.equal(r.buffer, undefined, `${label}: a rejection carries NO bytes — the original is never published`);
  }
});

// ===========================================================================
// GIF-9 — plain-text extension ambiguous
// ===========================================================================
test('GIF-9: a plain-text extension is ambiguous and the whole file is rejected', () => {
  const t = parseGif(CLEAN_GIF).trailerAt;
  const plainText = Buffer.from([0x21, 0x01, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x00]);
  const spliced = Buffer.concat([CLEAN_GIF.subarray(0, t), plainText, CLEAN_GIF.subarray(t)]);
  const r = sanitizeImage(spliced, 'image/gif');
  assert.equal(r.ok, false, 'rejected, not silently stripped (stripping could change rendered text)');
  assert.equal(r.reason, 'plain_text_extension');
  assert.equal(r.buffer, undefined, 'no bytes to publish');
});

// ===========================================================================
// GIF-10 — unknown extension label ambiguous
// ===========================================================================
test('GIF-10: an unknown extension label is ambiguous and the whole file is rejected', () => {
  const t = parseGif(CLEAN_GIF).trailerAt;
  const unknown = Buffer.from([0x21, 0x2a, 0x03, 1, 2, 3, 0x00]);
  const spliced = Buffer.concat([CLEAN_GIF.subarray(0, t), unknown, CLEAN_GIF.subarray(t)]);
  const r = sanitizeImage(spliced, 'image/gif');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown_extension_0x2a');
  assert.equal(r.buffer, undefined, 'no bytes to publish');
});

// ===========================================================================
// GIF-11 — LZW corruption / bad code size
// ===========================================================================
test('GIF-11: corrupted LZW data and an out-of-range code size are rejected', () => {
  const g = parseGif(CLEAN_GIF);

  // Out-of-range minimum code size (must be 2..8).
  const badMin = Buffer.from(CLEAN_GIF);
  badMin[g.frames[0].minCodePos] = 9;
  const rMin = sanitizeImage(badMin, 'image/gif');
  assert.equal(rMin.ok, false);
  assert.equal(rMin.reason, 'bad_lzw_min_code_size');
  assert.equal(rMin.buffer, undefined);

  // Corrupt the compressed pixel payload itself.
  const badLzw = Buffer.from(CLEAN_GIF);
  for (let k = 1; k <= 4; k += 1) badLzw[g.frames[0].payloadStart + k] ^= 0xff;
  const rLzw = sanitizeImage(badLzw, 'image/gif');
  assert.equal(rLzw.ok, false, 'corrupted pixel data must never be published');
  assert.match(rLzw.reason, /^bad_lzw_code$|^lzw_pixel_count_mismatch/, `got ${rLzw.reason}`);
  assert.equal(rLzw.buffer, undefined, 'no bytes to publish');
});

// ===========================================================================
// GIF-12 — trailing bytes after the trailer are stripped
// ===========================================================================
test('GIF-12: bytes after the trailer are stripped — never published alongside the file', () => {
  const withTail = Buffer.concat([CLEAN_GIF, Buffer.from('EXTRA-JUNK-GPS')]);
  assert.equal(withTail.includes(Buffer.from('EXTRA-JUNK-GPS')), true, 'fixture sanity');
  const r = sanitizeImage(withTail, 'image/gif');
  assert.equal(r.ok, true, 'trailing bytes are removable, so this is sanitised (not rejected)');
  assert.equal(r.changed, true);
  assert.equal(r.buffer.equals(CLEAN_GIF), true, 'output is exactly the clean file, tail gone');
  const g = parseGif(r.buffer);
  assert.equal(g.trailingBytes, 0);
  assert.equal(r.buffer.includes(Buffer.from('EXTRA-JUNK-GPS')), false);
});
