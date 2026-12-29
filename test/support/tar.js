import zlib from 'node:zlib';

/**
 * Small tar reader for inspecting npm pack/publish tarballs in tests.
 * Supports ustar prefixes and PAX path records; enough for regular files.
 */
export function readTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer);
  const entries = new Map();
  let offset = 0;
  let pax = {};
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => {
      const raw = header.subarray(start, start + length);
      const end = raw.indexOf(0);
      return raw.subarray(0, end >= 0 ? end : raw.length).toString('utf8');
    };
    const name = field(0, 100);
    const sizeText = field(124, 12).trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const type = String.fromCharCode(header[156] || 0x30);
    const prefix = field(345, 155);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    if (type === 'x') {
      // PAX record lengths are BYTE counts, while a JS string index counts
      // UTF-16 code units. Parse on the raw buffer so non-ASCII paths work.
      let cursor = 0;
      while (cursor < data.length) {
        const space = data.indexOf(0x20, cursor);
        if (space < 0) break;
        const length = Number(data.subarray(cursor, space).toString('ascii'));
        if (!Number.isFinite(length) || length <= 0) break;
        const record = data.subarray(space + 1, cursor + length - 1);
        const eq = record.indexOf(0x3d);
        if (eq >= 0) pax[record.subarray(0, eq).toString('ascii')] = record.subarray(eq + 1).toString('utf8');
        cursor += length;
      }
    } else if (type === 'g') {
      // Global PAX header: not needed for the fixtures here.
    } else if (type === 'L') {
      pax.path = data.toString('utf8').replace(/\0+$/, '');
    } else {
      const fullName = pax.path || (prefix ? `${prefix}/${name}` : name);
      pax = {};
      if (type === '0' || type === '\0' || type === '7') {
        entries.set(fullName, Buffer.from(data));
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}
