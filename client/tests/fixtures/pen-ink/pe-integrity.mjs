export function checkedPe(bytes) {
  const size = bytes.length;
  if (size < 64 || bytes.readUInt16LE(0) !== 0x5a4d) {
    throw new Error("Invalid executable size or DOS header");
  }
  const pe = bytes.readUInt32LE(60);
  if (pe < 64 || pe > size - 26 || bytes.readUInt32LE(pe) !== 0x4550 ||
      bytes.readUInt16LE(pe + 4) !== 0x8664 || bytes.readUInt16LE(pe + 20) < 112 ||
      bytes.readUInt16LE(pe + 20) > size - pe - 24 || bytes.readUInt16LE(pe + 24) !== 0x20b) {
    throw new Error("Expected AMD64 PE32+ executable");
  }
  const count = bytes.readUInt16LE(pe + 6);
  const table = pe + 24 + bytes.readUInt16LE(pe + 20);
  const end = table + count * 40;
  if (!count || count > 96 || end > size) throw new Error("Invalid PE section table");
  for (let entry = table; entry < end; entry += 40) {
    const length = bytes.readUInt32LE(entry + 16);
    const start = bytes.readUInt32LE(entry + 20);
    if (start > size || (length && (start < end || length > size - start))) {
      throw new Error("Invalid PE section data");
    }
  }
  return bytes;
}
