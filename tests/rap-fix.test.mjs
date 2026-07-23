// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const EXTENSION_SOURCE = readFileSync(
  new URL("../extension/rap-fix.js", import.meta.url),
  "utf8",
);
const MANIFEST = JSON.parse(readFileSync(
  new URL("../extension/manifest.json", import.meta.url),
  "utf8",
));
const AMO_METADATA = JSON.parse(readFileSync(
  new URL("../amo-metadata.json", import.meta.url),
  "utf8",
));
const EN_MESSAGES = JSON.parse(readFileSync(
  new URL("../extension/_locales/en/messages.json", import.meta.url),
  "utf8",
));
const JA_MESSAGES = JSON.parse(readFileSync(
  new URL("../extension/_locales/ja/messages.json", import.meta.url),
  "utf8",
));
const ICON_SOURCE = readFileSync(
  new URL("../extension/icons/accurate-seek.svg", import.meta.url),
  "utf8",
);
const ICON_PNG_SIZES = [16, 32, 48, 64, 96, 128];
const MIME = 'video/mp4; codecs="avc1.42c01e"';
const NON_SYNC_SAMPLE_FLAG = 0x00010000;
const STATUS_KEY = "__danimeFirefoxRapFixV1";

const concat = (...parts) => {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    const bytes = part instanceof Uint8Array
      ? part
      : new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return result;
};

const ascii = (value) => Uint8Array.from([...value].map((character) => character.charCodeAt(0)));

const u16 = (value) => Uint8Array.of((value >>> 8) & 0xff, value & 0xff);

const u24 = (value) => Uint8Array.of(
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
);

const u32 = (value) => Uint8Array.of(
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
);

const u64 = (value) => {
  const integer = BigInt(value);
  return concat(
    u32(Number((integer >> 32n) & 0xffffffffn)),
    u32(Number(integer & 0xffffffffn)),
  );
};

const box = (type, ...payloadParts) => {
  assert.equal(type.length, 4, `fourcc ${type} must be four characters`);
  const payload = concat(...payloadParts);
  return concat(u32(payload.byteLength + 8), ascii(type), payload);
};

const fullBox = (type, version, flags, ...bodyParts) => (
  box(type, Uint8Array.of(version), u24(flags), ...bodyParts)
);

const largeBox = (type, ...payloadParts) => {
  assert.equal(type.length, 4, `fourcc ${type} must be four characters`);
  const payload = concat(...payloadParts);
  return concat(u32(1), ascii(type), u64(payload.byteLength + 16), payload);
};

const largeFullBox = (type, version, flags, ...bodyParts) => (
  largeBox(type, Uint8Array.of(version), u24(flags), ...bodyParts)
);

const zeroSizedFullBox = (type, version, flags, ...bodyParts) => concat(
  u32(0),
  ascii(type),
  Uint8Array.of(version),
  u24(flags),
  ...bodyParts,
);

const readU32At = (bytes, offset) => (
  ((bytes[offset] * 0x1000000) + (bytes[offset + 1] * 0x10000)
    + (bytes[offset + 2] * 0x100) + bytes[offset + 3]) >>> 0
);

const readI32At = (bytes, offset) => readU32At(bytes, offset) | 0;

const writeU24At = (bytes, offset, value) => {
  bytes[offset] = (value >>> 16) & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = value & 0xff;
};

const writeU32At = (bytes, offset, value) => {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
};

const findFourcc = (bytes, type) => {
  const target = ascii(type);
  outer: for (let offset = 0; offset <= bytes.byteLength - target.byteLength; offset += 1) {
    for (let index = 0; index < target.byteLength; index += 1) {
      if (bytes[offset + index] !== target[index]) continue outer;
    }
    return offset;
  }
  return -1;
};

const makeTkhdBody = (trackId) => concat(
  u32(0), // creation_time
  u32(0), // modification_time
  u32(trackId),
  u32(0), // reserved
  u32(0), // duration
  new Uint8Array(8),
  u16(0), // layer
  u16(0), // alternate_group
  u16(0x0100), // volume
  u16(0),
  // Unity matrix.
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
  u32(1920 << 16),
  u32(1080 << 16),
);

const VISUAL_SAMPLE_ENTRY_FIELDS = concat(
  new Uint8Array(6),
  u16(1), // data_reference_index
  u16(0),
  u16(0),
  new Uint8Array(12),
  u16(1920),
  u16(1080),
  u32(0x00480000),
  u32(0x00480000),
  u32(0),
  u16(1),
  new Uint8Array(32),
  u16(0x0018),
  u16(0xffff),
);
assert.equal(VISUAL_SAMPLE_ENTRY_FIELDS.byteLength, 78);

const makeAvcC = ({
  configurationVersion = 1,
  profile = 0x42,
  compatibility = 0xc0,
  level = 0x1e,
  lengthSizeByte = 0xff,
  spsHeaderByte,
  sps = [Uint8Array.of(0x67, 0x42, 0xc0, 0x1e)],
  pps = [Uint8Array.of(0x68, 0xce, 0x06, 0xe2)],
  trailing = new Uint8Array(0),
  payload = null,
} = {}) => {
  if (payload) return box("avcC", payload);
  return box(
    "avcC",
    Uint8Array.of(
      configurationVersion,
      profile,
      compatibility,
      level,
      lengthSizeByte,
      spsHeaderByte ?? (0xe0 | sps.length),
    ),
    ...sps.flatMap((value) => [u16(value.byteLength), value]),
    Uint8Array.of(pps.length),
    ...pps.flatMap((value) => [u16(value.byteLength), value]),
    trailing,
  );
};

const makeSchm = ({
  version = 0,
  flags = 0,
  scheme = "cenc",
  schemeVersion = 0x00010000,
  uriBytes = flags === 1 ? Uint8Array.of(0) : new Uint8Array(0),
  extra = new Uint8Array(0),
} = {}) => fullBox(
  "schm",
  version,
  flags,
  ascii(scheme),
  u32(schemeVersion),
  uriBytes,
  extra,
);

const makeSinf = ({
  originalFormat = "avc1",
  frma = box("frma", ascii(originalFormat)),
  schm = makeSchm(),
  children = null,
} = {}) => box("sinf", ...(children ?? [frma, schm]));

const makeVideoSampleEntry = ({
  type = "encv",
  fields = VISUAL_SAMPLE_ENTRY_FIELDS,
  avcC = makeAvcC(),
  sinf = makeSinf(),
  children = null,
} = {}) => box(type, fields, ...(children ?? [avcC, sinf]));

const makeStsd = ({
  entries = [makeVideoSampleEntry()],
  declaredEntryCount = entries.length,
  version = 0,
  flags = 0,
  extra = new Uint8Array(0),
} = {}) => fullBox("stsd", version, flags, u32(declaredEntryCount), ...entries, extra);

const makeMdia = ({
  handler = "vide",
  hdlrCount = 1,
  minfCount = 1,
  stblCount = 1,
  stsdCount = 1,
  sampleEntries = [makeVideoSampleEntry()],
  stsdDeclaredEntryCount = sampleEntries.length,
  stsdVersion = 0,
  stsdFlags = 0,
  stsdExtra = new Uint8Array(0),
} = {}) => {
  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    u32(0),
    ascii(handler),
    new Uint8Array(12),
    Uint8Array.of(0),
  );
  const stsd = makeStsd({
    entries: sampleEntries,
    declaredEntryCount: stsdDeclaredEntryCount,
    version: stsdVersion,
    flags: stsdFlags,
    extra: stsdExtra,
  });
  const stbl = box("stbl", ...Array.from({ length: stsdCount }, () => stsd));
  const minf = box("minf", ...Array.from({ length: stblCount }, () => stbl));
  return box(
    "mdia",
    ...Array.from({ length: hdlrCount }, () => hdlr),
    ...Array.from({ length: minfCount }, () => minf),
  );
};

const buildInit = (options = {}) => {
  const {
    trackId = 1,
    handler = "vide",
    trackCount = 1,
    mvexCount = 1,
    trexCount = 1,
    trexTrackId = trackId,
    trexDefaultSampleDescriptionIndex = 1,
    trexDefaultDuration = 0,
    trexDefaultSize = 0,
    trexDefaultFlags = NON_SYNC_SAMPLE_FLAG,
    trexVersion = 0,
    trexFlags = 0,
    trexExtra = new Uint8Array(0),
    tkhdVersion = 0,
    hdlrCount = 1,
    minfCount = 1,
    stblCount = 1,
    stsdCount = 1,
    sampleEntries = [makeVideoSampleEntry()],
    stsdDeclaredEntryCount = sampleEntries.length,
    stsdVersion = 0,
    stsdFlags = 0,
    stsdExtra = new Uint8Array(0),
    truncatedTkhd = false,
    includeFtyp = true,
  } = options;

  const mdia = makeMdia({
    handler,
    hdlrCount,
    minfCount,
    stblCount,
    stsdCount,
    sampleEntries,
    stsdDeclaredEntryCount,
    stsdVersion,
    stsdFlags,
    stsdExtra,
  });
  // With the deliberately truncated form, the buggy parser reads the next
  // sibling's box size as the track ID. Return that effective ID so a fragment
  // can demonstrate whether the malformed init was incorrectly trusted.
  const effectiveTrackId = truncatedTkhd ? mdia.byteLength : trackId;
  const tkhd = fullBox(
    "tkhd",
    tkhdVersion,
    0x000007,
    truncatedTkhd ? new Uint8Array(8) : makeTkhdBody(trackId),
  );
  const trak = box("trak", tkhd, mdia);
  const traks = Array.from({ length: trackCount }, () => trak);

  const effectiveTrexTrackId = truncatedTkhd && trexTrackId === trackId
    ? effectiveTrackId
    : trexTrackId;
  const trex = fullBox(
    "trex",
    trexVersion,
    trexFlags,
    u32(effectiveTrexTrackId),
    u32(trexDefaultSampleDescriptionIndex),
    u32(trexDefaultDuration),
    u32(trexDefaultSize),
    u32(trexDefaultFlags),
    trexExtra,
  );
  const mvex = box("mvex", ...Array.from({ length: trexCount }, () => trex));
  const moov = box(
    "moov",
    ...traks,
    ...Array.from({ length: mvexCount }, () => mvex),
  );
  const ftyp = box("ftyp", ascii("isom"), u32(0x200), ascii("isomiso6dash"));
  return {
    bytes: includeFtyp ? concat(ftyp, moov) : moov,
    effectiveTrackId,
    ftyp,
    moov,
  };
};

const makeSampleTable = (entryCount, trunFlags, bytesPerEntry = null) => {
  const entries = [];
  for (let index = 0; index < entryCount; index += 1) {
    const fields = [];
    if (trunFlags & 0x000100) fields.push(u32(1001));
    if (trunFlags & 0x000200) fields.push(u32(32 + index));
    if (trunFlags & 0x000400) fields.push(u32(index === 0 ? 0 : NON_SYNC_SAMPLE_FLAG));
    if (trunFlags & 0x000800) fields.push(u32(index === 0 ? 0 : 2002));
    const ordinary = concat(...fields);
    const requestedLength = bytesPerEntry ?? ordinary.byteLength;
    if (requestedLength === ordinary.byteLength) entries.push(ordinary);
    else if (requestedLength < ordinary.byteLength) entries.push(ordinary.subarray(0, requestedLength));
    else entries.push(concat(ordinary, new Uint8Array(requestedLength - ordinary.byteLength)));
  }
  return concat(...entries);
};

const makeStyledFullBox = (style, type, version, flags, ...bodyParts) => {
  if (style === "large") return largeFullBox(type, version, flags, ...bodyParts);
  if (style === "zero") return zeroSizedFullBox(type, version, flags, ...bodyParts);
  return fullBox(type, version, flags, ...bodyParts);
};

const buildFragment = (options = {}) => {
  const {
    layout = "legacy",
    trackId = 1,
    tfhdVersion = 0,
    tfhdFlags = 0x000020,
    tfhdBaseDataOffset = 0,
    tfhdSampleDescriptionIndex = 1,
    tfhdDefaultDuration = 1001,
    tfhdDefaultSize = 32,
    tfhdDefaultFlags = 0,
    tfhdHeaderStyle = "normal",
    tfhdCount = 1,
    tfdtVersion = 1,
    tfdtFlags = 0,
    tfdtHeaderStyle = "normal",
    tfdtCount = 1,
    trunVersion = layout === "no-first" ? 0 : 1,
    trunFlags = layout === "no-first" ? 0x000b01 : 0x000b05,
    trunHeaderStyle = "normal",
    trunCount = 1,
    sampleCount = 2,
    dataOffset = null,
    firstSampleFlags = 0,
    tableEntryCount = sampleCount,
    tableBytesPerEntry = null,
    trunExtra = new Uint8Array(0),
    mfhdVersion = 0,
    mfhdFlags = 0,
    mfhdCount = 1,
    trafCount = 1,
    moofCount = 1,
    mdatCount = 1,
    trafOrder = null,
    trafExtraBoxes = [],
    realisticCencTail = false,
    topPrefixBoxes = [],
    mdatPayload = Uint8Array.from({ length: 96 }, (_, index) => (index * 37 + 11) & 0xff),
  } = options;

  const assemble = (resolvedDataOffset, resolvedSaioOffset = 0) => {
    const tfhdBody = [u32(trackId)];
    if (tfhdFlags & 0x000001) tfhdBody.push(u64(tfhdBaseDataOffset));
    if (tfhdFlags & 0x000002) tfhdBody.push(u32(tfhdSampleDescriptionIndex));
    if (tfhdFlags & 0x000008) tfhdBody.push(u32(tfhdDefaultDuration));
    if (tfhdFlags & 0x000010) tfhdBody.push(u32(tfhdDefaultSize));
    if (tfhdFlags & 0x000020) tfhdBody.push(u32(tfhdDefaultFlags));
    const tfhd = makeStyledFullBox(tfhdHeaderStyle, "tfhd", tfhdVersion, tfhdFlags, ...tfhdBody);
    const tfdt = makeStyledFullBox(
      tfdtHeaderStyle,
      "tfdt",
      tfdtVersion,
      tfdtFlags,
      tfdtVersion === 1 ? u64(15_015_000) : u32(15_015_000),
    );
    const trunBody = [u32(sampleCount)];
    if (trunFlags & 0x000001) trunBody.push(u32(resolvedDataOffset));
    if (trunFlags & 0x000004) trunBody.push(u32(firstSampleFlags));
    trunBody.push(
      makeSampleTable(tableEntryCount, trunFlags, tableBytesPerEntry),
      trunExtra,
    );
    const trun = makeStyledFullBox(
      trunHeaderStyle,
      "trun",
      trunVersion,
      trunFlags,
      ...trunBody,
    );
    const cencTail = realisticCencTail ? [
      fullBox(
        "sdtp",
        0,
        0,
        Uint8Array.from({ length: sampleCount }, (_, index) => index === 0 ? 0x20 : 0x10),
      ),
      fullBox("saiz", 0, 0, Uint8Array.of(8), u32(sampleCount)),
      fullBox("saio", 1, 0, u32(1), u64(resolvedSaioOffset)),
      fullBox(
        "senc",
        0,
        0,
        u32(sampleCount),
        Uint8Array.from({ length: sampleCount * 8 }, (_, index) => (index * 29 + 7) & 0xff),
      ),
    ] : [];
    const named = {
      tfhd,
      tfdt,
      trun,
      free: box("free", Uint8Array.of(0xfa, 0xce)),
    };
    const trafChildren = trafOrder
      ? trafOrder.map((name) => named[name] ?? name)
      : [
          ...Array.from({ length: tfhdCount }, () => tfhd),
          ...Array.from({ length: tfdtCount }, () => tfdt),
          ...Array.from({ length: trunCount }, () => trun),
          ...cencTail,
          ...trafExtraBoxes,
        ];
    const traf = box("traf", ...trafChildren);
    const mfhd = fullBox("mfhd", mfhdVersion, mfhdFlags, u32(7));
    const moof = box(
      "moof",
      ...Array.from({ length: mfhdCount }, () => mfhd),
      ...Array.from({ length: trafCount }, () => traf),
    );
    const mdat = box("mdat", mdatPayload);
    const bytes = concat(
      ...topPrefixBoxes,
      ...Array.from({ length: moofCount }, () => moof),
      ...Array.from({ length: mdatCount }, () => mdat),
    );
    return { bytes, tfhd, tfdt, trun, traf, moof, mdat };
  };

  let built = assemble(dataOffset ?? 0, 0);
  let resolvedSaioOffset = 0;
  if (realisticCencTail) {
    const sencTypeOffset = findFourcc(built.moof, "senc");
    assert.notEqual(sencTypeOffset, -1);
    resolvedSaioOffset = (sencTypeOffset - 4) + 16;
  }
  if (dataOffset === null && (trunFlags & 0x000001)) {
    built = assemble(built.moof.byteLength + 8, resolvedSaioOffset);
  } else if (realisticCencTail) {
    built = assemble(dataOffset ?? 0, resolvedSaioOffset);
  }
  const { bytes, tfhd, tfdt, trun, traf, moof, mdat } = built;
  const tfhdTypeOffset = findFourcc(bytes, "tfhd");
  const tfdtTypeOffset = findFourcc(bytes, "tfdt");
  const trunTypeOffset = findFourcc(bytes, "trun");
  const moofTypeOffset = findFourcc(bytes, "moof");
  const trafTypeOffset = findFourcc(bytes, "traf");
  const mdatTypeOffset = findFourcc(bytes, "mdat");
  const sdtpTypeOffset = findFourcc(bytes, "sdtp");
  const saizTypeOffset = findFourcc(bytes, "saiz");
  const saioTypeOffset = findFourcc(bytes, "saio");
  const sencTypeOffset = findFourcc(bytes, "senc");
  const trunStart = trunTypeOffset < 0 ? -1 : trunTypeOffset - 4;
  const trunHeaderSize = trunHeaderStyle === "large" ? 16 : 8;
  let trunCursor = trunStart < 0 ? -1 : trunStart + trunHeaderSize + 4;
  if (trunCursor >= 0) trunCursor += 4; // sample_count
  const dataOffsetOffset = trunCursor >= 0 && (trunFlags & 0x000001) ? trunCursor : -1;
  if (trunCursor >= 0 && (trunFlags & 0x000001)) trunCursor += 4;
  const firstSampleFlagsOffset = trunCursor >= 0 && (trunFlags & 0x000004) ? trunCursor : -1;
  if (trunCursor >= 0 && (trunFlags & 0x000004)) trunCursor += 4;
  return {
    bytes,
    moof,
    mdat,
    tfhd,
    tfdt,
    trun,
    traf,
    moofStart: moofTypeOffset < 0 ? -1 : moofTypeOffset - 4,
    trafStart: trafTypeOffset < 0 ? -1 : trafTypeOffset - 4,
    tfhdStart: tfhdTypeOffset < 0 ? -1 : tfhdTypeOffset - 4,
    tfdtStart: tfdtTypeOffset < 0 ? -1 : tfdtTypeOffset - 4,
    trunStart,
    mdatStart: mdatTypeOffset < 0 ? -1 : mdatTypeOffset - 4,
    sdtpStart: sdtpTypeOffset < 0 ? -1 : sdtpTypeOffset - 4,
    saizStart: saizTypeOffset < 0 ? -1 : saizTypeOffset - 4,
    saioStart: saioTypeOffset < 0 ? -1 : saioTypeOffset - 4,
    sencStart: sencTypeOffset < 0 ? -1 : sencTypeOffset - 4,
    sencAuxStart: sencTypeOffset < 0 ? -1 : sencTypeOffset + 12,
    trunTableStart: trunCursor,
    dataOffsetOffset,
    firstSampleFlagsOffset,
    defaultFlagsOffset: tfhdTypeOffset < 0 ? -1 : tfhdTypeOffset + 12,
  };
};

const createHarness = ({
  hostname = "animestore.docomo.ne.jp",
  pathname = "/animestore/sc_pc",
} = {}) => {
  class MockSourceBuffer extends EventTarget {
    constructor(mime) {
      super();
      this.mime = String(mime);
      this.appendAttempts = [];
      this.received = [];
      this.changedTypes = [];
      this.throwNextAppend = null;
      this.throwNextChangeType = null;
      this.deferNextAppendCompletion = false;
      this.updating = false;
    }

    appendBuffer(input) {
      this.appendAttempts.push(input);
      if (this.updating) throw new Error("SourceBuffer is still updating");
      if (this.throwNextAppend) {
        const error = this.throwNextAppend;
        this.throwNextAppend = null;
        throw error;
      }
      this.received.push(input);
      this.updating = true;
      if (this.deferNextAppendCompletion) {
        this.deferNextAppendCompletion = false;
        return;
      }
      this.completeAppend("update");
    }

    completeAppend(outcome) {
      if (!this.updating) throw new Error("No append completion is pending");
      if (!new Set(["update", "error", "abort"]).has(outcome)) {
        throw new Error(`Unsupported append outcome: ${outcome}`);
      }
      this.updating = false;
      this.dispatchEvent(new Event(outcome));
      this.dispatchEvent(new Event("updateend"));
    }

    changeType(mime) {
      if (this.throwNextChangeType) {
        const error = this.throwNextChangeType;
        this.throwNextChangeType = null;
        throw error;
      }
      this.mime = String(mime);
      this.changedTypes.push(this.mime);
    }
  }

  class MockMediaSource {
    constructor() {
      this.sourceBuffers = [];
    }

    addSourceBuffer(mime) {
      const sourceBuffer = new MockSourceBuffer(mime);
      this.sourceBuffers.push(sourceBuffer);
      return sourceBuffer;
    }
  }

  const context = vm.createContext({
    location: {
      hostname,
      pathname,
      origin: `https://${hostname}`,
    },
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    ArrayBuffer,
    SharedArrayBuffer,
    Uint8Array,
    DataView,
    Date,
  });
  const originalMethods = {
    addSourceBuffer: MockMediaSource.prototype.addSourceBuffer,
    appendBuffer: MockSourceBuffer.prototype.appendBuffer,
    changeType: MockSourceBuffer.prototype.changeType,
  };
  const install = () => vm.runInContext(EXTENSION_SOURCE, context, {
    filename: "extension/rap-fix.js",
  });
  install();
  return {
    context,
    MediaSource: MockMediaSource,
    SourceBuffer: MockSourceBuffer,
    originalMethods,
    install,
    get status() {
      return context[STATUS_KEY];
    },
  };
};

const addVideoBuffer = (harness, mime = MIME) => {
  const mediaSource = new harness.MediaSource();
  return mediaSource.addSourceBuffer(mime);
};

const bytesOf = (input) => {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
};

const assertOnlyDefaultFieldChanged = (before, after, offset) => {
  assert.notEqual(offset, -1);
  assert.equal(after.byteLength, before.byteLength);
  assert.deepEqual([...after.subarray(offset, offset + 4)], [0, 1, 0, 0]);
  for (let index = 0; index < before.byteLength; index += 1) {
    if (index >= offset && index < offset + 4) continue;
    assert.equal(after[index], before[index], `unexpected mutation at byte ${index}`);
  }
};

const assertExactRelocatedRepair = (fragment, before, after) => {
  const removeStart = fragment.defaultFlagsOffset;
  const oldTrunStart = fragment.trunStart;
  const tableStart = fragment.trunTableStart;
  const oldTrunEnd = oldTrunStart + readU32At(before, oldTrunStart);
  const expected = before.slice();

  expected.copyWithin(removeStart, removeStart + 4, tableStart);
  expected.fill(0, tableStart - 4, tableStart);
  writeU32At(expected, fragment.tfhdStart, readU32At(before, fragment.tfhdStart) - 4);
  writeU24At(expected, fragment.tfhdStart + 9, 0);
  writeU32At(expected, oldTrunStart - 4, readU32At(before, oldTrunStart) + 4);
  writeU24At(expected, oldTrunStart + 5, 0x000b05);

  assert.equal(after.byteLength, before.byteLength, "the relocation must not change append length");
  assert.deepEqual(after, expected, "output must equal the independently reconstructed relocation");

  const newTfdtTypeOffset = findFourcc(after, "tfdt");
  const newTrunTypeOffset = findFourcc(after, "trun");
  assert.equal(newTfdtTypeOffset - 4, fragment.tfdtStart - 4);
  assert.equal(newTrunTypeOffset - 4, oldTrunStart - 4);
  assert.equal(readU32At(after, fragment.tfhdStart), fragment.tfhd.byteLength - 4);
  assert.equal(readU32At(after, oldTrunStart - 4), fragment.trun.byteLength + 4);
  assert.deepEqual([...after.subarray(fragment.tfhdStart + 9, fragment.tfhdStart + 12)], [0, 0, 0]);
  assert.deepEqual([...after.subarray(oldTrunStart + 5, oldTrunStart + 8)], [0, 0x0b, 0x05]);
  assert.equal(readU32At(after, tableStart - 4), 0, "sample zero remains explicitly sync");
  assert.equal(
    readI32At(after, fragment.dataOffsetOffset - 4),
    readI32At(before, fragment.dataOffsetOffset),
    "trun.data_offset value must not move its target",
  );
  assert.equal(
    fragment.moofStart + readI32At(after, fragment.dataOffsetOffset - 4),
    fragment.mdatStart + 8,
  );
  assert.equal((oldTrunStart - 4) + readU32At(after, oldTrunStart - 4), oldTrunEnd);
  assert.deepEqual(
    after.subarray(tableStart),
    before.subarray(tableStart),
    "sample table, CENC metadata, mdat, and all following bytes keep absolute offsets",
  );
  assert.equal(readU32At(after, fragment.moofStart), readU32At(before, fragment.moofStart));
  assert.equal(readU32At(after, fragment.trafStart), readU32At(before, fragment.trafStart));
  assert.equal(findFourcc(after, "mdat") - 4, fragment.mdatStart);
};

const assertPassesByIdentity = (sourceBuffer, input) => {
  sourceBuffer.appendBuffer(input);
  assert.strictEqual(sourceBuffer.received.at(-1), input);
};

test("manifest declares no data collection for current Firefox signing", () => {
  assert.equal(
    MANIFEST.browser_specific_settings?.gecko?.id,
    "{f84354d0-0970-4bfa-aa0a-f28787971a4c}",
  );
  assert.equal(MANIFEST.browser_specific_settings?.gecko?.strict_min_version, "140.0");
  assert.equal(MANIFEST.browser_specific_settings?.gecko_android, undefined);
  assert.deepEqual(
    MANIFEST.browser_specific_settings?.gecko?.data_collection_permissions,
    { required: ["none"] },
  );
});

test("manifest uses Japanese-primary localization with a complete English translation", () => {
  assert.equal(MANIFEST.name, "__MSG_extensionName__");
  assert.equal(MANIFEST.description, "__MSG_extensionDescription__");
  assert.equal(MANIFEST.default_locale, "ja");
  assert.deepEqual(Object.keys(EN_MESSAGES), ["extensionName", "extensionDescription"]);
  assert.deepEqual(Object.keys(JA_MESSAGES), Object.keys(EN_MESSAGES));
  assert.equal(EN_MESSAGES.extensionName.message, "Seek Freeze Fix for d Anime Store");
  assert.equal(
    EN_MESSAGES.extensionDescription.message,
    "Fixes a Firefox issue on d Anime Store where seeking shows a later frame and temporarily freezes the video.",
  );
  assert.equal(JA_MESSAGES.extensionName.message, "dアニメストア シーク後フリーズ修正");
  assert.equal(
    JA_MESSAGES.extensionDescription.message,
    "Firefoxでdアニメストアの動画をシークすると、数秒先の映像が表示されたまま一時的に止まる問題を修正します。",
  );
  for (const catalog of [EN_MESSAGES, JA_MESSAGES]) {
    for (const entry of Object.values(catalog)) {
      assert.equal(typeof entry.message, "string");
      assert.ok(entry.message.length > 0);
      assert.equal(typeof entry.description, "string");
      assert.ok(entry.description.length > 0);
    }
  }
});

test("Firefox details metadata includes the developer, homepage, and AMO descriptions", () => {
  const homepage = "https://github.com/maristie/d-anime-store-seek-freeze-fix";
  assert.equal(AMO_METADATA.default_locale, "ja");
  assert.deepEqual(MANIFEST.developer, {
    name: "maristie",
    url: homepage,
  });
  assert.deepEqual(AMO_METADATA.homepage, {
    ja: homepage,
    "en-US": homepage,
  });
  for (const locale of ["ja", "en-US"]) {
    assert.equal(typeof AMO_METADATA.description[locale], "string");
    assert.ok(AMO_METADATA.description[locale].length > AMO_METADATA.summary[locale].length);
  }
});

test("manifest declares exact-size PNG artwork for AMO and Firefox", () => {
  assert.deepEqual(MANIFEST.icons, {
    16: "icons/accurate-seek-16.png",
    32: "icons/accurate-seek-32.png",
    48: "icons/accurate-seek-48.png",
    64: "icons/accurate-seek-64.png",
    96: "icons/accurate-seek-96.png",
    128: "icons/accurate-seek-128.png",
  });
  for (const size of ICON_PNG_SIZES) {
    const icon = readFileSync(
      new URL(`../extension/icons/accurate-seek-${size}.png`, import.meta.url),
    );
    assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(icon.readUInt32BE(16), size);
    assert.equal(icon.readUInt32BE(20), size);
  }
  assert.match(ICON_SOURCE, /<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(ICON_SOURCE, /viewBox="0 0 96 96"/);
  assert.doesNotMatch(
    ICON_SOURCE,
    /(?:docomo|d[ -]?anime|アニメストア|<image|<text|font|href=|url\(|data:)/i,
  );
});

test("MV2 host permission is origin-wide while content-script scope stays on player routes", () => {
  const expectedPlayerRoutes = [
    "https://animestore.docomo.ne.jp/animestore/sc_pc*",
    "https://animestore.docomo.ne.jp/animestore/sc_d_pc*",
    "https://animestore.docomo.ne.jp/animestore/sc_pc_l*",
    "https://animestore.docomo.ne.jp/animestore/sc_d_pc_l*",
  ];
  assert.equal(MANIFEST.manifest_version, 2);
  assert.deepEqual(MANIFEST.permissions, ["https://animestore.docomo.ne.jp/*"]);
  assert.equal(MANIFEST.host_permissions, undefined);
  assert.equal(MANIFEST.optional_permissions, undefined);
  assert.equal(MANIFEST.optional_host_permissions, undefined);
  assert.deepEqual(MANIFEST.content_scripts?.[0]?.matches, expectedPlayerRoutes);
});

test("runtime status exposes a release-independent API version", () => {
  const harness = createHarness();
  assert.equal(harness.status.apiVersion, 1);
  assert.equal(harness.status.version, undefined);
});

test("positive fragment repair changes only the tfhd default field", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const init = buildInit();
  const fragment = buildFragment();
  const original = fragment.bytes.slice();

  sourceBuffer.appendBuffer(init.bytes);
  sourceBuffer.appendBuffer(fragment.bytes);

  const received = bytesOf(sourceBuffer.received.at(-1));
  assert.notStrictEqual(sourceBuffer.received.at(-1), fragment.bytes);
  assert.deepEqual(fragment.bytes, original, "the caller's input must remain immutable");
  assertOnlyDefaultFieldChanged(original, received, fragment.defaultFlagsOffset);
  assert.equal(harness.status.counters.validatedInitializations, 1);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
  assert.equal(harness.status.counters.explicitFirstSampleRepairs, 1);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 0);
  assert.equal(harness.status.lastDecision.strategy, "explicit-first-sample");
  assert.deepEqual([...harness.status.errors], []);
});

test("an explicit sync first sample is repaired in place for trun version zero too", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const fragment = buildFragment({ trunVersion: 0 });
  const original = fragment.bytes.slice();
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.appendBuffer(fragment.bytes);
  assertOnlyDefaultFieldChanged(
    original,
    bytesOf(sourceBuffer.received.at(-1)),
    fragment.defaultFlagsOffset,
  );
  assert.equal(harness.status.counters.explicitFirstSampleRepairs, 1);
});

test("v0 trun without first-sample flags is repaired by an exact zero-growth relocation", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
  const init = buildInit({
    sampleEntries: [makeVideoSampleEntry({
      // The init says Main profile 3.1 even though its MIME suffix says
      // Baseline profile 3.0. Init metadata is authoritative.
      avcC: makeAvcC({ profile: 0x4d, compatibility: 0x00, level: 0x1f }),
    })],
  });
  const fragment = buildFragment({ layout: "no-first", realisticCencTail: true });
  const original = fragment.bytes.slice();

  sourceBuffer.appendBuffer(init.bytes);
  sourceBuffer.appendBuffer(fragment.bytes);

  const received = bytesOf(sourceBuffer.received.at(-1));
  assert.notStrictEqual(sourceBuffer.received.at(-1), fragment.bytes);
  assert.deepEqual(fragment.bytes, original, "the caller's input must remain immutable");
  assertExactRelocatedRepair(fragment, original, received);

  for (const type of ["sdtp", "saiz", "saio", "senc", "mdat"]) {
    assert.equal(findFourcc(received, type), findFourcc(original, type), `${type} must not move`);
  }
  const saioLowWordOffset = fragment.saioStart + 20;
  assert.equal(readU32At(received, saioLowWordOffset), readU32At(original, saioLowWordOffset));
  assert.equal(
    fragment.moofStart + readU32At(received, saioLowWordOffset),
    fragment.sencAuxStart,
    "the unchanged saio entry must still address the first senc auxiliary byte",
  );
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 1);
  assert.equal(harness.status.counters.explicitFirstSampleRepairs, 0);
  assert.equal(harness.status.lastDecision.strategy, "inherit-trex-default");
  assert.deepEqual([...harness.status.errors], []);
});

test("ArrayBuffer input is copied and repaired without mutating its input", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const init = buildInit();
  const fragment = buildFragment();
  const input = fragment.bytes.buffer;
  const original = new Uint8Array(input).slice();

  sourceBuffer.appendBuffer(init.bytes.buffer);
  sourceBuffer.appendBuffer(input);

  assert.notStrictEqual(sourceBuffer.received.at(-1), input);
  assert.deepEqual(new Uint8Array(input), original);
  assertOnlyDefaultFieldChanged(
    original,
    bytesOf(sourceBuffer.received.at(-1)),
    fragment.defaultFlagsOffset,
  );
});

test("a nonzero-offset view is repaired as exactly that view", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const init = buildInit();
  const fragment = buildFragment();
  const paddingBefore = 17;
  const paddingAfter = 23;
  const backing = new Uint8Array(paddingBefore + fragment.bytes.byteLength + paddingAfter);
  backing.fill(0xa5);
  backing.set(fragment.bytes, paddingBefore);
  const input = new DataView(backing.buffer, paddingBefore, fragment.bytes.byteLength);
  const originalBacking = backing.slice();

  sourceBuffer.appendBuffer(init.bytes);
  sourceBuffer.appendBuffer(input);

  const received = bytesOf(sourceBuffer.received.at(-1));
  assert.equal(received.byteLength, fragment.bytes.byteLength);
  assert.deepEqual(backing, originalBacking);
  assertOnlyDefaultFieldChanged(fragment.bytes, received, fragment.defaultFlagsOffset);
});

test("zero-growth relocation respects a nonzero-offset BufferSource view", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
  const fragment = buildFragment({ layout: "no-first", realisticCencTail: true });
  const paddingBefore = 19;
  const paddingAfter = 29;
  const backing = new Uint8Array(paddingBefore + fragment.bytes.byteLength + paddingAfter);
  backing.fill(0xa5);
  backing.set(fragment.bytes, paddingBefore);
  const input = new DataView(backing.buffer, paddingBefore, fragment.bytes.byteLength);
  const originalBacking = backing.slice();

  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.appendBuffer(input);

  const received = bytesOf(sourceBuffer.received.at(-1));
  assert.equal(received.byteLength, fragment.bytes.byteLength);
  assert.deepEqual(backing, originalBacking);
  assertExactRelocatedRepair(fragment, fragment.bytes, received);
});

test("nonfragment, malformed, shared, and foreign-realm inputs pass by identity", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);

  const nonfragment = box("free", Uint8Array.of(1, 2, 3, 4));
  const malformed = Uint8Array.of(0, 0, 0, 32, 0x6d, 0x6f, 0x6f, 0x66);
  const shared = new Uint8Array(new SharedArrayBuffer(16));
  const foreign = vm.runInNewContext("new Uint8Array([1, 2, 3, 4])");

  for (const input of [nonfragment, malformed, shared, foreign]) {
    assertPassesByIdentity(sourceBuffer, input);
  }
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("ineligible MIME types never inspect or replace appends", async (t) => {
  const cases = [
    "audio/mp4; codecs=mp4a.40.2",
    "video/webm; codecs=vp9",
    "application/mp4",
    "video/mp4x; codecs=avc1.42c01e",
  ];
  for (const mime of cases) {
    await t.test(mime, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness, mime);
      const init = buildInit().bytes;
      const fragment = buildFragment().bytes;
      assertPassesByIdentity(sourceBuffer, init);
      assertPassesByIdentity(sourceBuffer, fragment);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
    });
  }
});

test("every video/mp4 MIME is only a candidate and the init segment decides codec eligibility", async (t) => {
  for (const mime of [
    "video/mp4",
    'video/mp4; codecs="avc1.42c01e"',
    'video/mp4; codecs="avc1.42801e"',
    'VIDEO/MP4; codecs="avc1.640033"',
  ]) {
    await t.test(mime, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness, mime);
      sourceBuffer.appendBuffer(buildInit({
        sampleEntries: [makeVideoSampleEntry({
          avcC: makeAvcC({ profile: 0x64, compatibility: 0x12, level: 0x33 }),
        })],
      }).bytes);
      sourceBuffer.appendBuffer(buildFragment().bytes);
      assert.equal(harness.status.counters.eligibleVideoSourceBuffers, 1);
      assert.equal(harness.status.counters.validatedInitializations, 1);
      assert.equal(harness.status.counters.patchedFragmentAppends, 1);
    });
  }
});

test("an init rejected by any major guard cannot authorize a fragment", async (t) => {
  const cases = [
    ["audio handler", buildInit({ handler: "soun" })],
    ["zero track id", buildInit({ trackId: 0 })],
    ["unsupported tkhd version", buildInit({ tkhdVersion: 2 })],
    ["missing hdlr", buildInit({ hdlrCount: 0 })],
    ["duplicate hdlr", buildInit({ hdlrCount: 2 })],
    ["missing minf", buildInit({ minfCount: 0 })],
    ["duplicate minf", buildInit({ minfCount: 2 })],
    ["missing stbl", buildInit({ stblCount: 0 })],
    ["duplicate stbl", buildInit({ stblCount: 2 })],
    ["missing stsd", buildInit({ stsdCount: 0 })],
    ["duplicate stsd", buildInit({ stsdCount: 2 })],
    ["wrong stsd version", buildInit({ stsdVersion: 1 })],
    ["wrong stsd flags", buildInit({ stsdFlags: 1 })],
    ["stsd entry count too small", buildInit({ stsdDeclaredEntryCount: 0 })],
    ["stsd entry count too large", buildInit({ stsdDeclaredEntryCount: 2 })],
    ["stsd trailing bytes", buildInit({ stsdExtra: Uint8Array.of(0) })],
    ["duplicate track", buildInit({ trackCount: 2 })],
    ["missing mvex", buildInit({ mvexCount: 0 })],
    ["duplicate mvex", buildInit({ mvexCount: 2 })],
    ["missing trex", buildInit({ trexCount: 0 })],
    ["duplicate trex", buildInit({ trexCount: 2 })],
    ["trex track mismatch", buildInit({ trexTrackId: 9 })],
    ["zero trex sample-description index", buildInit({ trexDefaultSampleDescriptionIndex: 0 })],
    ["out-of-range trex sample-description index", buildInit({ trexDefaultSampleDescriptionIndex: 2 })],
    ["nonzero trex duration default", buildInit({ trexDefaultDuration: 1001 })],
    ["nonzero trex size default", buildInit({ trexDefaultSize: 32 })],
    ["wrong trex default", buildInit({ trexDefaultFlags: 0 })],
    ["wrong trex version", buildInit({ trexVersion: 1 })],
    ["wrong trex flags", buildInit({ trexFlags: 1 })],
    ["trex trailing bytes", buildInit({ trexExtra: Uint8Array.of(0) })],
    ["selected clear avc1 entry", buildInit({
      sampleEntries: [makeVideoSampleEntry({ type: "avc1", children: [makeAvcC()] })],
    })],
    ["truncated encv visual fields", buildInit({
      sampleEntries: [makeVideoSampleEntry({ fields: new Uint8Array(77) })],
    })],
    ["missing avcC", buildInit({
      sampleEntries: [makeVideoSampleEntry({ children: [makeSinf()] })],
    })],
    ["duplicate avcC", buildInit({
      sampleEntries: [makeVideoSampleEntry({ children: [makeAvcC(), makeAvcC(), makeSinf()] })],
    })],
    ["missing sinf", buildInit({
      sampleEntries: [makeVideoSampleEntry({ children: [makeAvcC()] })],
    })],
    ["duplicate sinf", buildInit({
      sampleEntries: [makeVideoSampleEntry({ children: [makeAvcC(), makeSinf(), makeSinf()] })],
    })],
    ["wrong protected format", buildInit({
      sampleEntries: [makeVideoSampleEntry({ sinf: makeSinf({ originalFormat: "avc3" }) })],
    })],
    ["frma trailing bytes", buildInit({
      sampleEntries: [makeVideoSampleEntry({
        sinf: makeSinf({ frma: box("frma", ascii("avc1"), Uint8Array.of(0)) }),
      })],
    })],
    ["missing schm", buildInit({
      sampleEntries: [makeVideoSampleEntry({
        sinf: makeSinf({ children: [box("frma", ascii("avc1"))] }),
      })],
    })],
    ["duplicate schm", buildInit({
      sampleEntries: [makeVideoSampleEntry({
        sinf: makeSinf({
          children: [box("frma", ascii("avc1")), makeSchm(), makeSchm()],
        }),
      })],
    })],
    ["non-CENC protection scheme", buildInit({
      sampleEntries: [makeVideoSampleEntry({ sinf: makeSinf({ schm: makeSchm({ scheme: "piff" }) }) })],
    })],
    ["wrong schm version", buildInit({
      sampleEntries: [makeVideoSampleEntry({ sinf: makeSinf({ schm: makeSchm({ version: 1 }) }) })],
    })],
    ["unsupported schm flags", buildInit({
      sampleEntries: [makeVideoSampleEntry({ sinf: makeSinf({ schm: makeSchm({ flags: 2 }) }) })],
    })],
    ["schm trailing bytes without URI flag", buildInit({
      sampleEntries: [makeVideoSampleEntry({
        sinf: makeSinf({ schm: makeSchm({ extra: Uint8Array.of(0) }) }),
      })],
    })],
    ["schm URI without terminating NUL", buildInit({
      sampleEntries: [makeVideoSampleEntry({
        sinf: makeSinf({ schm: makeSchm({ flags: 1, uriBytes: ascii("urn:test") }) }),
      })],
    })],
  ];

  for (const [name, init] of cases) {
    await t.test(name, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness);
      assertPassesByIdentity(sourceBuffer, init.bytes);
      const fragment = buildFragment({ trackId: init.effectiveTrackId }).bytes;
      assertPassesByIdentity(sourceBuffer, fragment);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
      assert.equal(harness.status.counters.rejectedInitializations, 1);
    });
  }
});

test("trex authorizes only its selected one-based sample description", () => {
  const clearAvc = makeVideoSampleEntry({ type: "avc1", children: [makeAvcC()] });
  const selectedEncryptedAvc = makeVideoSampleEntry({
    avcC: makeAvcC({ profile: 0x4d, compatibility: 0x00, level: 0x1f }),
  });
  const malformedButUnselectedEncv = makeVideoSampleEntry({
    avcC: makeAvcC({ payload: Uint8Array.of(1, 2, 3) }),
  });
  const harness = createHarness();
  const selectedSecond = addVideoBuffer(harness);
  selectedSecond.appendBuffer(buildInit({
    sampleEntries: [clearAvc, selectedEncryptedAvc],
    trexDefaultSampleDescriptionIndex: 2,
  }).bytes);
  selectedSecond.appendBuffer(buildFragment().bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);

  const secondHarness = createHarness();
  const selectedFirst = addVideoBuffer(secondHarness);
  selectedFirst.appendBuffer(buildInit({
    sampleEntries: [selectedEncryptedAvc, malformedButUnselectedEncv],
    trexDefaultSampleDescriptionIndex: 1,
  }).bytes);
  selectedFirst.appendBuffer(buildFragment().bytes);
  assert.equal(
    secondHarness.status.counters.patchedFragmentAppends,
    1,
    "an unused description must be structurally bounded but cannot veto the selected valid entry",
  );
});

test("all four ISO CENC protection schemes and profile-extension bytes remain profile agnostic", async (t) => {
  for (const scheme of ["cenc", "cens", "cbc1", "cbcs"]) {
    await t.test(scheme, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
      sourceBuffer.appendBuffer(buildInit({
        sampleEntries: [makeVideoSampleEntry({
          avcC: makeAvcC({
            profile: 0x64,
            compatibility: 0xab,
            level: 0x33,
            sps: [Uint8Array.of(0x67), Uint8Array.of(0x27, 0x64)],
            pps: [Uint8Array.of(0x68), Uint8Array.of(0x28, 0xee)],
            trailing: Uint8Array.of(0xfc, 0xf8, 0xf8, 0x00),
          }),
          sinf: makeSinf({ schm: makeSchm({ scheme }) }),
        })],
      }).bytes);
      sourceBuffer.appendBuffer(buildFragment().bytes);
      assert.equal(harness.status.counters.patchedFragmentAppends, 1);
    });
  }
});

test("malformed avcC declarations cannot authorize a fragment", async (t) => {
  const header = [1, 0x42, 0xc0, 0x1e, 0xff, 0xe1];
  const oneSps = [...header, 0, 1, 0x67];
  const cases = [
    ["truncated header", makeAvcC({ payload: Uint8Array.of(1, 0x42, 0xc0, 0x1e, 0xff, 0xe1) })],
    ["wrong configuration version", makeAvcC({ configurationVersion: 0 })],
    ["bad length-size reserved bits", makeAvcC({ lengthSizeByte: 0x03 })],
    ["reserved NAL length size", makeAvcC({ lengthSizeByte: 0xfe })],
    ["bad SPS-count reserved bits", makeAvcC({ spsHeaderByte: 0x01 })],
    ["no SPS", makeAvcC({ sps: [] })],
    ["truncated SPS length", makeAvcC({ payload: Uint8Array.from([...header, 0]) })],
    ["zero SPS length", makeAvcC({
      payload: Uint8Array.from([...header, 0, 0, 1, 0, 1, 0x68]),
    })],
    ["SPS overruns avcC", makeAvcC({ payload: Uint8Array.from([...header, 0, 4, 0x67]) })],
    ["missing PPS count", makeAvcC({ payload: Uint8Array.from(oneSps) })],
    ["no PPS", makeAvcC({ pps: [] })],
    ["truncated PPS length", makeAvcC({
      payload: Uint8Array.from([...oneSps, 1, 0]),
    })],
    ["zero PPS length", makeAvcC({
      payload: Uint8Array.from([...oneSps, 1, 0, 0]),
    })],
    ["PPS overruns avcC", makeAvcC({
      payload: Uint8Array.from([...oneSps, 1, 0, 4, 0x68]),
    })],
  ];

  for (const [name, avcC] of cases) {
    await t.test(name, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness);
      assertPassesByIdentity(sourceBuffer, buildInit({
        sampleEntries: [makeVideoSampleEntry({ avcC })],
      }).bytes);
      assertPassesByIdentity(sourceBuffer, buildFragment().bytes);
      assert.equal(harness.status.counters.validatedInitializations, 0);
      assert.equal(harness.status.counters.rejectedInitializations, 1);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
    });
  }
});

test("a truncated tkhd cannot borrow its track ID from the next sibling box", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const malformedInit = buildInit({ truncatedTkhd: true });
  const fragment = buildFragment({ trackId: malformedInit.effectiveTrackId });

  assertPassesByIdentity(sourceBuffer, malformedInit.bytes);
  assertPassesByIdentity(sourceBuffer, fragment.bytes);

  assert.equal(harness.status.counters.validatedInitializations, 0);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("a fragment rejected by any structural guard passes by identity", async (t) => {
  const cases = [
    ["missing mdat", { mdatCount: 0 }],
    ["duplicate mdat", { mdatCount: 2 }],
    ["duplicate moof", { moofCount: 2 }],
    ["missing mfhd", { mfhdCount: 0 }],
    ["duplicate mfhd", { mfhdCount: 2 }],
    ["wrong mfhd version", { mfhdVersion: 1 }],
    ["wrong mfhd flags", { mfhdFlags: 1 }],
    ["duplicate traf", { trafCount: 2 }],
    ["missing tfhd", { tfhdCount: 0 }],
    ["duplicate tfhd", { tfhdCount: 2 }],
    ["wrong tfhd version", { tfhdVersion: 1 }],
    ["wrong tfhd flags", { tfhdFlags: 0x000028 }],
    ["wrong tfhd track", { trackId: 9 }],
    ["nonzero tfhd default", { tfhdDefaultFlags: NON_SYNC_SAMPLE_FLAG }],
    ["missing tfdt", { tfdtCount: 0 }],
    ["duplicate tfdt", { tfdtCount: 2 }],
    ["wrong tfdt version", { tfdtVersion: 2 }],
    ["wrong tfdt flags", { tfdtFlags: 1 }],
    ["missing trun", { trunCount: 0 }],
    ["duplicate trun", { trunCount: 2 }],
    ["wrong trun version", { trunVersion: 2 }],
    ["per-sample flags layout", { trunFlags: 0x000f05, tableBytesPerEntry: 16 }],
    ["one sample", { sampleCount: 1 }],
    ["nonzero first-sample flags", { firstSampleFlags: 0x00010000 }],
    ["short sample table", { tableEntryCount: 1 }],
    ["trailing trun bytes", { trunExtra: Uint8Array.of(0) }],
  ];

  for (const [name, fragmentOptions] of cases) {
    await t.test(name, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness);
      sourceBuffer.appendBuffer(buildInit().bytes);
      const input = buildFragment(fragmentOptions).bytes;
      assertPassesByIdentity(sourceBuffer, input);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
    });
  }
});

test("the no-first-sample relocation fails closed on every byte-movement hazard", async (t) => {
  const cases = [
    ["wrong data offset", { dataOffset: 0 }],
    ["negative signed data offset", { dataOffset: 0x80000000 }],
    ["sample byte ranges exceed mdat", { mdatPayload: new Uint8Array(32) }],
    ["saio target inside moved prefix", {
      trafExtraBoxes: [fullBox("saio", 0, 0, u32(1), u32(52))],
    }],
    ["malformed saio entries", {
      trafExtraBoxes: [fullBox("saio", 0, 0, u32(2), u32(200))],
    }],
    ["tfhd is not the first traf child", { trafOrder: ["free", "tfhd", "tfdt", "trun"] }],
    ["tfdt is not second", { trafOrder: ["tfhd", "trun", "tfdt"] }],
    ["box between tfhd and tfdt", { trafOrder: ["tfhd", "free", "tfdt", "trun"] }],
    ["box between tfdt and trun", { trafOrder: ["tfhd", "tfdt", "free", "trun"] }],
    ["duplicate trun", { trunCount: 2 }],
    ["large-size tfhd", { tfhdHeaderStyle: "large" }],
    ["large-size trun", { trunHeaderStyle: "large" }],
    ["size-to-end tfhd", { tfhdHeaderStyle: "zero" }],
    ["size-to-end trun", { trunHeaderStyle: "zero" }],
    ["tfhd sample-description override", {
      tfhdFlags: 0x000022,
      tfhdSampleDescriptionIndex: 1,
    }],
    ["nonzero tfhd default", { tfhdDefaultFlags: NON_SYNC_SAMPLE_FLAG }],
    ["wrong trun version", { trunVersion: 2 }],
    ["unexpected trun flags", { trunFlags: 0x000b00 }],
    ["one sample", { sampleCount: 1 }],
    ["short table", { tableEntryCount: 1 }],
    ["trailing trun byte", { trunExtra: Uint8Array.of(0) }],
  ];

  for (const [name, fragmentOptions] of cases) {
    await t.test(name, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
      sourceBuffer.appendBuffer(buildInit().bytes);
      const input = buildFragment({ layout: "no-first", ...fragmentOptions }).bytes;
      assertPassesByIdentity(sourceBuffer, input);
      assert.equal(harness.status.counters.inheritedDefaultRepairs, 0);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
    });
  }
});

test("a rejected replacement init clears a previously validated init", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.appendBuffer(buildInit({ trexDefaultFlags: 0 }).bytes);
  const fragment = buildFragment().bytes;

  assertPassesByIdentity(sourceBuffer, fragment);
  assert.equal(harness.status.counters.validatedInitializations, 1);
  assert.equal(harness.status.counters.rejectedInitializations, 1);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("a native exception rolls back init validation", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.throwNextAppend = new Error("native append failure");

  assert.throws(
    () => sourceBuffer.appendBuffer(buildInit().bytes),
    /native append failure/,
  );

  const fragment = buildFragment().bytes;
  assertPassesByIdentity(sourceBuffer, fragment);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("an initialization authorizes repairs only after its asynchronous update event", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.deferNextAppendCompletion = true;

  sourceBuffer.appendBuffer(buildInit().bytes);
  assert.equal(harness.status.counters.validatedInitializations, 0);
  assert.throws(
    () => sourceBuffer.appendBuffer(buildFragment().bytes),
    /still updating/,
  );

  sourceBuffer.completeAppend("update");
  assert.equal(harness.status.counters.validatedInitializations, 1);
  sourceBuffer.appendBuffer(buildFragment().bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
});

test("an asynchronous init error cannot authorize later fragment repairs", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.deferNextAppendCompletion = true;

  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.completeAppend("error");

  const fragment = buildFragment().bytes;
  assertPassesByIdentity(sourceBuffer, fragment);
  assert.equal(harness.status.counters.validatedInitializations, 0);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("an asynchronous fragment error does not commit repair telemetry", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  const fragment = buildFragment({ layout: "no-first", realisticCencTail: true });
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.deferNextAppendCompletion = true;

  sourceBuffer.appendBuffer(fragment.bytes);
  assert.notStrictEqual(sourceBuffer.received.at(-1), fragment.bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
  sourceBuffer.completeAppend("error");
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);

  sourceBuffer.appendBuffer(fragment.bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
});

test("a native fragment failure does not commit relocation telemetry or discard the accepted init", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
  const fragment = buildFragment({ layout: "no-first", realisticCencTail: true });
  const original = fragment.bytes.slice();
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.throwNextAppend = new Error("native fragment failure");

  assert.throws(() => sourceBuffer.appendBuffer(fragment.bytes), /native fragment failure/);
  const attemptedRepair = bytesOf(sourceBuffer.appendAttempts.at(-1));
  assertExactRelocatedRepair(fragment, original, attemptedRepair);
  assert.deepEqual(fragment.bytes, original);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 0);

  sourceBuffer.appendBuffer(fragment.bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 1);
});

test("a rejected native replacement init preserves every field of the accepted AVC state", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness, 'video/mp4; codecs="avc1.42801e"');
  sourceBuffer.appendBuffer(buildInit({
    trackId: 1,
    sampleEntries: [makeVideoSampleEntry({
      avcC: makeAvcC({ profile: 0x4d, compatibility: 0, level: 0x1f }),
      sinf: makeSinf({ schm: makeSchm({ scheme: "cenc" }) }),
    })],
  }).bytes);
  sourceBuffer.throwNextAppend = new Error("replacement rejected");

  assert.throws(() => sourceBuffer.appendBuffer(buildInit({
    trackId: 9,
    sampleEntries: [makeVideoSampleEntry({
      avcC: makeAvcC({ profile: 0x64, compatibility: 1, level: 0x33 }),
      sinf: makeSinf({ schm: makeSchm({ scheme: "cbcs" }) }),
    })],
  }).bytes), /replacement rejected/);

  sourceBuffer.appendBuffer(buildFragment({ layout: "no-first", trackId: 1 }).bytes);
  assert.equal(harness.status.counters.validatedInitializations, 1);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 1);
});

test("a partial replacement init invalidates old representation state", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);

  const replacement = buildInit();
  const partialMoov = replacement.moov.subarray(0, Math.floor(replacement.moov.byteLength / 2));
  const partialInitAppend = concat(replacement.ftyp, partialMoov);
  assertPassesByIdentity(sourceBuffer, partialInitAppend);

  const fragment = buildFragment().bytes;
  assertPassesByIdentity(sourceBuffer, fragment);
  assert.equal(harness.status.counters.patchedFragmentAppends, 0);
});

test("changeType resets validation for primitive and coercible DOMString values", async (t) => {
  for (const [name, value] of [
    ["primitive string", MIME],
    ["String object", new String(MIME)],
  ]) {
    await t.test(name, () => {
      const harness = createHarness();
      const sourceBuffer = addVideoBuffer(harness);
      sourceBuffer.appendBuffer(buildInit().bytes);
      sourceBuffer.changeType(value);

      const fragment = buildFragment().bytes;
      assertPassesByIdentity(sourceBuffer, fragment);
      assert.equal(harness.status.counters.patchedFragmentAppends, 0);
    });
  }
});

test("a failed changeType leaves the accepted representation state intact", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.throwNextChangeType = new Error("native changeType failure");

  assert.throws(() => sourceBuffer.changeType(MIME), /native changeType failure/);
  sourceBuffer.appendBuffer(buildFragment({ layout: "no-first" }).bytes);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 1);
});

test("successful changeType requires a fresh selected AVC init before relocating fragments", () => {
  const harness = createHarness();
  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.changeType('video/mp4; codecs="avc1.42801e"');

  const beforeInit = buildFragment({ layout: "no-first" }).bytes;
  assertPassesByIdentity(sourceBuffer, beforeInit);

  sourceBuffer.appendBuffer(buildInit({
    sampleEntries: [makeVideoSampleEntry({
      avcC: makeAvcC({ profile: 0x4d, compatibility: 0, level: 0x1f }),
    })],
  }).bytes);
  sourceBuffer.appendBuffer(buildFragment({ layout: "no-first" }).bytes);
  assert.equal(harness.status.counters.inheritedDefaultRepairs, 1);
});

test("installing the script twice neither nests wrappers nor double-counts", () => {
  const harness = createHarness();
  const firstAddWrapper = harness.MediaSource.prototype.addSourceBuffer;
  const firstAppendWrapper = harness.SourceBuffer.prototype.appendBuffer;
  const status = harness.status;

  harness.install();

  assert.strictEqual(harness.status, status);
  assert.strictEqual(harness.MediaSource.prototype.addSourceBuffer, firstAddWrapper);
  assert.strictEqual(harness.SourceBuffer.prototype.appendBuffer, firstAppendWrapper);

  const sourceBuffer = addVideoBuffer(harness);
  sourceBuffer.appendBuffer(buildInit().bytes);
  sourceBuffer.appendBuffer(buildFragment().bytes);
  assert.equal(harness.status.counters.sourceBuffersSeen, 1);
  assert.equal(harness.status.counters.appendCallsSeen, 2);
  assert.equal(harness.status.counters.patchedFragmentAppends, 1);
});

test("off-scope documents do not expose status or modify prototypes", async (t) => {
  for (const options of [
    { pathname: "/animestore/CF/overseas_warn" },
    { hostname: "example.invalid" },
  ]) {
    await t.test(JSON.stringify(options), () => {
      const harness = createHarness(options);
      assert.equal(harness.status, undefined);
      assert.strictEqual(
        harness.MediaSource.prototype.addSourceBuffer,
        harness.originalMethods.addSourceBuffer,
      );
      assert.strictEqual(
        harness.SourceBuffer.prototype.appendBuffer,
        harness.originalMethods.appendBuffer,
      );
    });
  }
});
