// test/helpers/containers.js — independent container parsers for the
// evidence-privacy suites. The tests read the bytes THEMSELVES, so a wrong
// claim inside a sanitizer can never pass an assertion here.

// Walk JPEG segments from SOI up to (not including) the entropy-coded scan
// and count APP1 (EXIF) markers.
function jpegApp1Count(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('not a JPEG (missing SOI)');
  }
  let i = 2;
  let app1 = 0;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) break;
    let j = i;
    while (j < buf.length && buf[j] === 0xff) j += 1;
    const marker = buf[j];
    if (marker === 0xda || marker === 0xd9) break; // scan / EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i = j + 1;
      continue;
    }
    const len = buf.readUInt16BE(j + 1);
    if (marker === 0xe1) app1 += 1;
    i = j + 1 + len;
  }
  return app1;
}

// Minimal structural walk of a GIF: counts frames and every extension class
// (comment / plain-text / application, with the application extension ids),
// and reports where the trailer sits and how many trailing bytes follow it.
// Throws on anything that does not parse structurally.
function gifStructure(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 14) throw new Error('GIF too small');
  const sig = buf.toString('latin1', 0, 4);
  if (sig !== 'GIF8') throw new Error('not a GIF');
  const packed = buf[10];
  let i = 13;
  if (packed & 0x80) i += 3 * (1 << ((packed & 7) + 1));

  const ext = { comment: 0, plainText: 0, application: [], other: [] };
  let frames = 0;

  const skipSubBlocks = (start) => {
    let j = start;
    for (;;) {
      if (j >= buf.length) throw new Error('truncated sub-blocks');
      const len = buf[j];
      if (len === 0) return j + 1;
      j += 1 + len;
    }
  };

  while (i < buf.length) {
    const block = buf[i];
    if (block === 0x21) {
      if (i + 2 > buf.length) throw new Error('truncated extension');
      const label = buf[i + 1];
      const end = skipSubBlocks(i + 2);
      if (label === 0xfe) ext.comment += 1;
      else if (label === 0xf9) {
        /* graphic control: frame timing — counted nowhere, always kept */
      } else if (label === 0x01) ext.plainText += 1;
      else if (label === 0xff) {
        const idLen = buf[i + 2];
        // The application id is the first 8 bytes ("NETSCAPE" + auth "2.0",
        // Adobe's "XMPData\0" + auth); trailing NULs are not part of it.
        const id = idLen >= 8 ? buf.toString('latin1', i + 3, i + 11) : buf.toString('latin1', i + 3, i + 3 + idLen);
        ext.application.push(id.replace(/\0+$/, ''));
      } else ext.other.push(label);
      i = end;
    } else if (block === 0x2c) {
      if (i + 10 > buf.length) throw new Error('truncated image descriptor');
      const ipacked = buf[i + 9];
      let j = i + 10;
      if (ipacked & 0x80) j += 3 * (1 << ((ipacked & 7) + 1));
      if (j >= buf.length) throw new Error('truncated image data');
      j += 1; // LZW minimum code size
      j = skipSubBlocks(j);
      frames += 1;
      i = j;
    } else if (block === 0x3b) {
      return {
        frames,
        ext,
        trailerAt: i,
        trailingBytes: buf.length - i - 1,
        endsAtTrailer: i === buf.length - 1
      };
    } else {
      throw new Error(`unexpected GIF block 0x${block.toString(16)} at ${i}`);
    }
  }
  throw new Error('GIF has no trailer');
}

module.exports = { jpegApp1Count, gifStructure };
