// SPDX-License-Identifier: MPL-2.0
(() => {
  "use strict";

  const API_VERSION = 1;
  const GLOBAL_KEY = "__danimeFirefoxRapFixV1";
  const PLAYER_PATH = /^\/animestore\/sc(?:_d)?_pc(?:_l)?(?:\/|$)/i;
  const NON_SYNC_SAMPLE_FLAG = 0x00010000;
  const TFHD_DEFAULT_SAMPLE_FLAGS_PRESENT = 0x000020;
  const TRUN_FIRST_SAMPLE_FLAGS_PRESENT = 0x000004;
  const TRUN_WITHOUT_FIRST_SAMPLE_FLAGS = 0x000b01;
  const TRUN_WITH_FIRST_SAMPLE_FLAGS = 0x000b05;
  const VISUAL_SAMPLE_ENTRY_FIELDS_SIZE = 78;
  const CENC_SCHEMES = new Set(["cenc", "cens", "cbc1", "cbcs"]);
  const MAX_BOXES = 10000;
  const MAX_ERRORS = 32;

  if (location.hostname !== "animestore.docomo.ne.jp" || !PLAYER_PATH.test(location.pathname)) return;
  if (Object.prototype.hasOwnProperty.call(globalThis, GLOBAL_KEY)) return;

  const status = {
    apiVersion: API_VERSION,
    active: true,
    installedAt: new Date().toISOString(),
    scope: location.origin + location.pathname,
    policy: {
      sourceBuffers: "video/mp4 candidates; codec identity comes from the init segment, not the MIME codec suffix",
      initialization: "one CENC-signaled avc1 video sample entry selected by trex, whose default flags are non-sync",
      fragments: "one moof, traf, tfhd, tfdt, trun, and mdat with either validated d Anime flag layout",
      mutation: "restore the trex non-sync default while preserving an explicit sync first sample",
      payload: "media, codec-configuration payloads, and encryption payloads are not copied into telemetry or changed",
      mismatch: "pass the original append through unchanged",
    },
    counters: {
      sourceBuffersSeen: 0,
      eligibleVideoSourceBuffers: 0,
      appendCallsSeen: 0,
      initializationAppendsSeen: 0,
      validatedInitializations: 0,
      rejectedInitializations: 0,
      fragmentAppendsSeen: 0,
      patchedFragmentAppends: 0,
      inheritedDefaultRepairs: 0,
      explicitFirstSampleRepairs: 0,
      passedThroughFragmentAppends: 0,
      bytesCopied: 0,
    },
    skipReasons: Object.create(null),
    errors: [],
    lastDecision: null,
  };
  Object.defineProperty(globalThis, GLOBAL_KEY, {
    value: status,
    configurable: false,
    enumerable: false,
    writable: false,
  });

  const sourceStates = new WeakMap();

  const addError = (scope, error) => {
    if (status.errors.length >= MAX_ERRORS) return;
    status.errors.push({
      scope: String(scope).slice(0, 80),
      message: String(error?.message || error).slice(0, 300),
    });
  };

  const noteSkip = (reason) => {
    const key = String(reason || "unspecified").slice(0, 100);
    status.skipReasons[key] = (status.skipReasons[key] || 0) + 1;
    status.lastDecision = { outcome: "passed-through", reason: key };
  };

  const isEligibleMime = (mime) => {
    if (typeof mime !== "string") return false;
    return /^\s*video\/mp4\s*(?:;|$)/i.test(mime);
  };

  const resetInitialization = (state) => {
    state.initializationValidated = false;
    state.trackId = null;
    state.defaultSampleFlags = null;
    state.sampleDescriptionIndex = null;
    state.protectionScheme = null;
    state.avcConfiguration = null;
  };

  const initializationSnapshot = (state) => ({
    initializationValidated: state.initializationValidated,
    trackId: state.trackId,
    defaultSampleFlags: state.defaultSampleFlags,
    sampleDescriptionIndex: state.sampleDescriptionIndex,
    protectionScheme: state.protectionScheme,
    avcConfiguration: state.avcConfiguration,
  });

  const restoreInitialization = (state, snapshot) => {
    state.initializationValidated = snapshot.initializationValidated;
    state.trackId = snapshot.trackId;
    state.defaultSampleFlags = snapshot.defaultSampleFlags;
    state.sampleDescriptionIndex = snapshot.sampleDescriptionIndex;
    state.protectionScheme = snapshot.protectionScheme;
    state.avcConfiguration = snapshot.avcConfiguration;
  };

  const commitAcceptedAppend = (state, decision) => {
    restoreInitialization(state, decision.nextInitialization);

    if (decision.initialization) {
      status.counters.initializationAppendsSeen += 1;
      if (decision.initialization.ok) {
        status.counters.validatedInitializations += 1;
        status.lastDecision = {
          outcome: "validated-init",
          trackId: decision.initialization.trackId,
          defaultSampleFlags:
            "0x" + decision.initialization.defaultSampleFlags.toString(16).padStart(8, "0"),
          sampleDescriptionIndex: decision.initialization.sampleDescriptionIndex,
          codec: "avc1." + decision.initialization.avcConfiguration,
          protectionScheme: decision.initialization.protectionScheme,
        };
      } else {
        status.counters.rejectedInitializations += 1;
        noteSkip("init-" + decision.initialization.reason);
      }
    }

    if (decision.fragmentSeen) status.counters.fragmentAppendsSeen += 1;
    if (decision.patched) {
      status.counters.patchedFragmentAppends += 1;
      if (decision.strategy === "inherit-trex-default") {
        status.counters.inheritedDefaultRepairs += 1;
      } else {
        status.counters.explicitFirstSampleRepairs += 1;
      }
      status.counters.bytesCopied += decision.byteLength;
      status.lastDecision = {
        outcome: "patched-fragment",
        byteLength: decision.byteLength,
        sampleCount: decision.sampleCount,
        strategy: decision.strategy,
        replacementFlags: "0x" + decision.replacementFlags.toString(16).padStart(8, "0"),
      };
    } else if (!decision.quiet) {
      status.counters.passedThroughFragmentAppends += 1;
      noteSkip(decision.reason);
    }
  };

  const settlePendingAppend = (state, accepted) => {
    const decision = state.pendingAppend;
    if (!decision) return;
    state.pendingAppend = null;
    if (accepted) commitAcceptedAppend(state, decision);
  };

  const installAppendCompletionTracking = (sourceBuffer, state) => {
    try {
      sourceBuffer.addEventListener("update", () => settlePendingAppend(state, true), true);
      sourceBuffer.addEventListener("error", () => settlePendingAppend(state, false), true);
      sourceBuffer.addEventListener("abort", () => settlePendingAppend(state, false), true);
    } catch (error) {
      status.active = false;
      addError("install-source-buffer-events", error);
    }
  };

  const registerSourceBuffer = (sourceBuffer, mime) => {
    let state = sourceStates.get(sourceBuffer);
    if (!state) {
      state = {
        mime: null,
        eligible: false,
        countedEligible: false,
        initializationValidated: false,
        trackId: null,
        defaultSampleFlags: null,
        sampleDescriptionIndex: null,
        protectionScheme: null,
        avcConfiguration: null,
        pendingAppend: null,
      };
      sourceStates.set(sourceBuffer, state);
      installAppendCompletionTracking(sourceBuffer, state);
      status.counters.sourceBuffersSeen += 1;
    }
    if (typeof mime === "string") {
      state.mime = mime.slice(0, 200);
      state.eligible = isEligibleMime(state.mime);
      resetInitialization(state);
      if (state.eligible && !state.countedEligible) {
        state.countedEligible = true;
        status.counters.eligibleVideoSourceBuffers += 1;
      }
    }
    return state;
  };

  const readU8 = (bytes, offset) => (
    offset >= 0 && offset < bytes.length ? bytes[offset] : null
  );

  const readU24 = (bytes, offset) => (
    offset >= 0 && offset + 3 <= bytes.length
      ? (bytes[offset] * 0x10000) + (bytes[offset + 1] * 0x100) + bytes[offset + 2]
      : null
  );

  const readU16 = (bytes, offset) => (
    offset >= 0 && offset + 2 <= bytes.length
      ? (bytes[offset] * 0x100) + bytes[offset + 1]
      : null
  );

  const readU32 = (bytes, offset) => (
    offset >= 0 && offset + 4 <= bytes.length
      ? ((bytes[offset] * 0x1000000) + (bytes[offset + 1] * 0x10000)
        + (bytes[offset + 2] * 0x100) + bytes[offset + 3]) >>> 0
      : null
  );

  const readSafeU64 = (bytes, offset) => {
    const high = readU32(bytes, offset);
    const low = readU32(bytes, offset + 4);
    if (high === null || low === null || high > 0x1fffff) return null;
    return (high * 0x100000000) + low;
  };

  const writeU32 = (bytes, offset, value) => {
    bytes[offset] = (value >>> 24) & 0xff;
    bytes[offset + 1] = (value >>> 16) & 0xff;
    bytes[offset + 2] = (value >>> 8) & 0xff;
    bytes[offset + 3] = value & 0xff;
  };

  const writeU24 = (bytes, offset, value) => {
    bytes[offset] = (value >>> 16) & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = value & 0xff;
  };

  const fourcc = (bytes, offset) => {
    if (offset < 0 || offset + 4 > bytes.length) return null;
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  };

  const boxAt = (bytes, offset, limit) => {
    if (offset < 0 || offset + 8 > limit || limit > bytes.length) return null;
    const size32 = readU32(bytes, offset);
    const type = fourcc(bytes, offset + 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (offset + 16 > limit) return null;
      size = readSafeU64(bytes, offset + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = limit - offset;
    }
    if (!type || !Number.isSafeInteger(size) || size < headerSize || offset + size > limit) return null;
    return {
      type,
      start: offset,
      payloadStart: offset + headerSize,
      end: offset + size,
      size,
      size32,
      headerSize,
    };
  };

  const parseBoxes = (bytes, start, end) => {
    const boxes = [];
    let offset = start;
    while (offset < end && boxes.length < MAX_BOXES) {
      const box = boxAt(bytes, offset, end);
      if (!box) return { ok: false, reason: "malformed-box-layout", boxes };
      boxes.push(box);
      offset = box.end;
    }
    if (offset !== end) {
      return {
        ok: false,
        reason: boxes.length >= MAX_BOXES ? "box-count-limit" : "trailing-container-bytes",
        boxes,
      };
    }
    return { ok: true, boxes };
  };

  const fullBox = (bytes, box) => {
    if (box.payloadStart < 0 || box.payloadStart + 4 > box.end || box.end > bytes.length) return null;
    const version = readU8(bytes, box.payloadStart);
    const flags = readU24(bytes, box.payloadStart + 1);
    if (version === null || flags === null) return null;
    return { version, flags, body: box.payloadStart + 4 };
  };

  const asBytes = (input) => {
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input) && input.buffer instanceof ArrayBuffer) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return null;
  };

  const validateAvcConfiguration = (bytes, box) => {
    if (box.payloadStart + 7 > box.end) {
      return { ok: false, reason: "truncated-avcc" };
    }
    const configurationVersion = readU8(bytes, box.payloadStart);
    const profile = readU8(bytes, box.payloadStart + 1);
    const compatibility = readU8(bytes, box.payloadStart + 2);
    const level = readU8(bytes, box.payloadStart + 3);
    const lengthSize = readU8(bytes, box.payloadStart + 4);
    const spsHeader = readU8(bytes, box.payloadStart + 5);
    if (configurationVersion !== 1 || profile === null || compatibility === null || level === null) {
      return { ok: false, reason: "unsupported-avcc-header" };
    }
    if ((lengthSize & 0xfc) !== 0xfc || (lengthSize & 0x03) === 2 || (spsHeader & 0xe0) !== 0xe0) {
      return { ok: false, reason: "invalid-avcc-reserved-bits" };
    }

    let cursor = box.payloadStart + 6;
    const spsCount = spsHeader & 0x1f;
    if (spsCount < 1) return { ok: false, reason: "avcc-has-no-sps" };
    for (let index = 0; index < spsCount; index += 1) {
      const length = readU16(bytes, cursor);
      if (!Number.isInteger(length) || length < 1 || cursor + 2 + length > box.end) {
        return { ok: false, reason: "malformed-avcc-sps" };
      }
      cursor += 2 + length;
    }

    const ppsCount = readU8(bytes, cursor);
    if (!Number.isInteger(ppsCount) || ppsCount < 1) {
      return { ok: false, reason: "avcc-has-no-pps" };
    }
    cursor += 1;
    for (let index = 0; index < ppsCount; index += 1) {
      const length = readU16(bytes, cursor);
      if (!Number.isInteger(length) || length < 1 || cursor + 2 + length > box.end) {
        return { ok: false, reason: "malformed-avcc-pps" };
      }
      cursor += 2 + length;
    }

    return {
      ok: true,
      configuration: [profile, compatibility, level]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join(""),
    };
  };

  const validateProtectionInformation = (bytes, box) => {
    const children = parseBoxes(bytes, box.payloadStart, box.end);
    if (!children.ok) return { ok: false, reason: "sinf-" + children.reason };
    const frmas = children.boxes.filter((child) => child.type === "frma");
    const schms = children.boxes.filter((child) => child.type === "schm");
    if (frmas.length !== 1 || schms.length !== 1) {
      return { ok: false, reason: "sinf-required-box-count" };
    }
    if (frmas[0].payloadStart + 4 !== frmas[0].end || fourcc(bytes, frmas[0].payloadStart) !== "avc1") {
      return { ok: false, reason: "protected-format-is-not-avc1" };
    }
    const schm = fullBox(bytes, schms[0]);
    if (!schm || schm.version !== 0 || (schm.flags & ~0x000001) !== 0 || schm.body + 8 > schms[0].end) {
      return { ok: false, reason: "unsupported-schm-layout" };
    }
    if ((schm.flags === 0 && schm.body + 8 !== schms[0].end) ||
        (schm.flags === 1 && (schm.body + 9 > schms[0].end || readU8(bytes, schms[0].end - 1) !== 0))) {
      return { ok: false, reason: "malformed-schm-uri" };
    }
    const scheme = fourcc(bytes, schm.body);
    if (!CENC_SCHEMES.has(scheme)) return { ok: false, reason: "unsupported-protection-scheme" };
    return { ok: true, scheme };
  };

  const validateEncryptedAvcSampleEntry = (bytes, entry) => {
    if (entry.type !== "encv") {
      return { ok: false, reason: "selected-description-is-not-encv" };
    }
    // VisualSampleEntry has 78 fixed bytes before codec/protection child boxes.
    const childStart = entry.payloadStart + VISUAL_SAMPLE_ENTRY_FIELDS_SIZE;
    if (childStart > entry.end) return { ok: false, reason: "truncated-visual-sample-entry" };
    const children = parseBoxes(bytes, childStart, entry.end);
    if (!children.ok) return { ok: false, reason: "sample-entry-" + children.reason };
    const avcCs = children.boxes.filter((box) => box.type === "avcC");
    const sinfs = children.boxes.filter((box) => box.type === "sinf");
    if (avcCs.length !== 1 || sinfs.length !== 1) {
      return { ok: false, reason: "encv-required-box-count" };
    }
    const avc = validateAvcConfiguration(bytes, avcCs[0]);
    if (!avc.ok) return avc;
    const protection = validateProtectionInformation(bytes, sinfs[0]);
    if (!protection.ok) return protection;
    return {
      ok: true,
      configuration: avc.configuration,
      scheme: protection.scheme,
    };
  };

  const parseVideoSampleDescriptions = (bytes, mdia) => {
    const mdiaChildren = parseBoxes(bytes, mdia.payloadStart, mdia.end);
    if (!mdiaChildren.ok) return { ok: false, reason: "mdia-" + mdiaChildren.reason };
    const minfs = mdiaChildren.boxes.filter((box) => box.type === "minf");
    if (minfs.length !== 1) return { ok: false, reason: "minf-count-not-one" };
    const minfChildren = parseBoxes(bytes, minfs[0].payloadStart, minfs[0].end);
    if (!minfChildren.ok) return { ok: false, reason: "minf-" + minfChildren.reason };
    const stbls = minfChildren.boxes.filter((box) => box.type === "stbl");
    if (stbls.length !== 1) return { ok: false, reason: "stbl-count-not-one" };
    const stblChildren = parseBoxes(bytes, stbls[0].payloadStart, stbls[0].end);
    if (!stblChildren.ok) return { ok: false, reason: "stbl-" + stblChildren.reason };
    const stsds = stblChildren.boxes.filter((box) => box.type === "stsd");
    if (stsds.length !== 1) return { ok: false, reason: "stsd-count-not-one" };
    const stsd = fullBox(bytes, stsds[0]);
    if (!stsd || stsd.version !== 0 || stsd.flags !== 0 || stsd.body + 4 > stsds[0].end) {
      return { ok: false, reason: "unsupported-stsd-layout" };
    }
    const entryCount = readU32(bytes, stsd.body);
    const parsed = parseBoxes(bytes, stsd.body + 4, stsds[0].end);
    if (!parsed.ok) return { ok: false, reason: "stsd-" + parsed.reason };
    if (!Number.isInteger(entryCount) || entryCount < 1 || parsed.boxes.length !== entryCount) {
      return { ok: false, reason: "stsd-entry-count-mismatch" };
    }

    const descriptions = parsed.boxes.map((entry) => ({ type: entry.type, box: entry }));
    return { ok: true, descriptions };
  };

  const parseTrack = (bytes, trak) => {
    const children = parseBoxes(bytes, trak.payloadStart, trak.end);
    if (!children.ok) return { ok: false, reason: "trak-" + children.reason };
    const tkhds = children.boxes.filter((box) => box.type === "tkhd");
    const mdias = children.boxes.filter((box) => box.type === "mdia");
    if (tkhds.length !== 1 || mdias.length !== 1) {
      return { ok: false, reason: "trak-required-box-count" };
    }
    const tkhd = fullBox(bytes, tkhds[0]);
    if (!tkhd || (tkhd.version !== 0 && tkhd.version !== 1)) {
      return { ok: false, reason: "unsupported-tkhd" };
    }
    const trackIdOffset = tkhd.body + (tkhd.version === 1 ? 16 : 8);
    if (trackIdOffset + 4 > tkhds[0].end) {
      return { ok: false, reason: "truncated-tkhd" };
    }
    const trackId = readU32(bytes, trackIdOffset);
    if (!Number.isInteger(trackId) || trackId === 0) {
      return { ok: false, reason: "invalid-track-id" };
    }
    const mdiaChildren = parseBoxes(bytes, mdias[0].payloadStart, mdias[0].end);
    if (!mdiaChildren.ok) return { ok: false, reason: "mdia-" + mdiaChildren.reason };
    const hdlrs = mdiaChildren.boxes.filter((box) => box.type === "hdlr");
    if (hdlrs.length !== 1) return { ok: false, reason: "hdlr-count-not-one" };
    const hdlr = fullBox(bytes, hdlrs[0]);
    if (!hdlr || hdlr.body + 8 > hdlrs[0].end || fourcc(bytes, hdlr.body + 4) !== "vide") {
      return { ok: false, reason: "track-is-not-video" };
    }
    const sampleDescriptions = parseVideoSampleDescriptions(bytes, mdias[0]);
    if (!sampleDescriptions.ok) return sampleDescriptions;
    return { ok: true, trackId, sampleDescriptions: sampleDescriptions.descriptions };
  };

  const validateInitialization = (bytes, moov, state) => {
    resetInitialization(state);
    const children = parseBoxes(bytes, moov.payloadStart, moov.end);
    if (!children.ok) return { ok: false, reason: "moov-" + children.reason };
    const traks = children.boxes.filter((box) => box.type === "trak");
    const mvexs = children.boxes.filter((box) => box.type === "mvex");
    if (traks.length !== 1 || mvexs.length !== 1) {
      return { ok: false, reason: "init-track-or-mvex-count-not-one" };
    }
    const track = parseTrack(bytes, traks[0]);
    if (!track.ok) return track;
    const mvexChildren = parseBoxes(bytes, mvexs[0].payloadStart, mvexs[0].end);
    if (!mvexChildren.ok) return { ok: false, reason: "mvex-" + mvexChildren.reason };
    const trexs = mvexChildren.boxes.filter((box) => box.type === "trex");
    if (trexs.length !== 1) return { ok: false, reason: "trex-count-not-one" };
    const trex = fullBox(bytes, trexs[0]);
    if (!trex || trex.version !== 0 || trex.flags !== 0 || trex.body + 20 !== trexs[0].end) {
      return { ok: false, reason: "unsupported-trex-layout" };
    }
    const trexTrackId = readU32(bytes, trex.body);
    const sampleDescriptionIndex = readU32(bytes, trex.body + 4);
    const defaultSampleDuration = readU32(bytes, trex.body + 8);
    const defaultSampleSize = readU32(bytes, trex.body + 12);
    const defaultSampleFlags = readU32(bytes, trex.body + 16);
    if (trexTrackId !== track.trackId) return { ok: false, reason: "trex-track-mismatch" };
    if (!Number.isInteger(sampleDescriptionIndex) || sampleDescriptionIndex < 1 ||
        sampleDescriptionIndex > track.sampleDescriptions.length) {
      return { ok: false, reason: "trex-sample-description-out-of-range" };
    }
    const selectedEntry = track.sampleDescriptions[sampleDescriptionIndex - 1].box;
    const description = validateEncryptedAvcSampleEntry(bytes, selectedEntry);
    if (!description.ok) return description;
    if (defaultSampleDuration !== 0 || defaultSampleSize !== 0) {
      return { ok: false, reason: "trex-duration-or-size-default-is-not-zero" };
    }
    if (defaultSampleFlags !== NON_SYNC_SAMPLE_FLAG) {
      return { ok: false, reason: "trex-default-is-not-verified-non-sync" };
    }
    state.initializationValidated = true;
    state.trackId = track.trackId;
    state.defaultSampleFlags = defaultSampleFlags;
    state.sampleDescriptionIndex = sampleDescriptionIndex;
    state.protectionScheme = description.scheme;
    state.avcConfiguration = description.configuration;
    return {
      ok: true,
      trackId: track.trackId,
      defaultSampleFlags,
      sampleDescriptionIndex,
      protectionScheme: description.scheme,
      avcConfiguration: description.configuration,
    };
  };

  const validateMfhd = (bytes, box) => {
    const full = fullBox(bytes, box);
    return Boolean(full && full.version === 0 && full.flags === 0 && full.body + 4 === box.end);
  };

  const validateTfdt = (bytes, box) => {
    const full = fullBox(bytes, box);
    if (!full || full.flags !== 0 || (full.version !== 0 && full.version !== 1)) return false;
    return full.body + (full.version === 1 ? 8 : 4) === box.end;
  };

  const validateTfhd = (bytes, box, state) => {
    const full = fullBox(bytes, box);
    if (!full || full.version !== 0 || full.flags !== TFHD_DEFAULT_SAMPLE_FLAGS_PRESENT ||
        full.body + 8 !== box.end) {
      return { ok: false, reason: "tfhd-layout-mismatch" };
    }
    const trackId = readU32(bytes, full.body);
    const defaultSampleFlags = readU32(bytes, full.body + 4);
    if (trackId !== state.trackId) return { ok: false, reason: "tfhd-track-mismatch" };
    if (defaultSampleFlags !== 0) return { ok: false, reason: "tfhd-default-is-not-zero" };
    return { ok: true, box, full, defaultFlagsOffset: full.body + 4 };
  };

  const validateTrun = (bytes, box) => {
    const full = fullBox(bytes, box);
    if (!full || (full.version !== 0 && full.version !== 1) ||
        (full.flags !== TRUN_WITHOUT_FIRST_SAMPLE_FLAGS &&
         full.flags !== TRUN_WITH_FIRST_SAMPLE_FLAGS)) {
      return { ok: false, reason: "trun-layout-mismatch" };
    }
    const sampleCount = readU32(bytes, full.body);
    if (!Number.isInteger(sampleCount) || sampleCount < 2) {
      return { ok: false, reason: "trun-sample-count-too-small" };
    }
    const hasFirstSampleFlags = (full.flags & TRUN_FIRST_SAMPLE_FLAGS_PRESENT) !== 0;
    const firstSampleFlags = hasFirstSampleFlags ? readU32(bytes, full.body + 8) : null;
    if (hasFirstSampleFlags && firstSampleFlags !== 0) {
      return { ok: false, reason: "trun-first-sample-is-not-sync" };
    }
    const sampleTableOffset = full.body + (hasFirstSampleFlags ? 12 : 8);
    const expectedEnd = sampleTableOffset + (sampleCount * 12);
    if (!Number.isSafeInteger(expectedEnd) || expectedEnd !== box.end) {
      return { ok: false, reason: "trun-sample-table-mismatch" };
    }
    let sampleBytes = 0;
    for (let index = 0; index < sampleCount; index += 1) {
      const sampleSize = readU32(bytes, sampleTableOffset + (index * 12) + 4);
      sampleBytes += sampleSize;
      if (!Number.isSafeInteger(sampleBytes)) {
        return { ok: false, reason: "trun-sample-size-overflow" };
      }
    }
    return {
      ok: true,
      box,
      full,
      sampleCount,
      sampleTableOffset,
      dataOffset: readU32(bytes, full.body + 4),
      sampleBytes,
      strategy: hasFirstSampleFlags ? "explicit-first-sample" : "inherit-trex-default",
    };
  };

  const validateSaioTargetsStayFixed = (bytes, boxes, moof, movedStart, movedEnd) => {
    for (const box of boxes.filter((candidate) => candidate.type === "saio")) {
      const full = fullBox(bytes, box);
      if (!full || (full.version !== 0 && full.version !== 1) ||
          (full.flags & ~0x000001) !== 0) {
        return { ok: false, reason: "unsupported-saio-layout" };
      }
      let cursor = full.body;
      if (full.flags & 0x000001) cursor += 8;
      const entryCount = readU32(bytes, cursor);
      const fieldSize = full.version === 0 ? 4 : 8;
      if (!Number.isInteger(entryCount) || entryCount > 64 ||
          cursor + 4 + (entryCount * fieldSize) !== box.end) {
        return { ok: false, reason: "malformed-saio-entries" };
      }
      cursor += 4;
      for (let index = 0; index < entryCount; index += 1) {
        const relativeOffset = fieldSize === 4
          ? readU32(bytes, cursor)
          : readSafeU64(bytes, cursor);
        if (!Number.isSafeInteger(relativeOffset)) {
          return { ok: false, reason: "unsupported-saio-offset" };
        }
        const target = moof.start + relativeOffset;
        if (!Number.isSafeInteger(target) || (target >= movedStart && target < movedEnd)) {
          return { ok: false, reason: "saio-target-would-move" };
        }
        cursor += fieldSize;
      }
    }
    return { ok: true };
  };

  const validateFragment = (bytes, topBoxes, state) => {
    if (!state.initializationValidated) return { ok: false, reason: "no-validated-init" };
    const moofs = topBoxes.filter((box) => box.type === "moof");
    const mdats = topBoxes.filter((box) => box.type === "mdat");
    if (moofs.length !== 1 || mdats.length !== 1) {
      return { ok: false, reason: "moof-or-mdat-count-not-one" };
    }
    const moofChildren = parseBoxes(bytes, moofs[0].payloadStart, moofs[0].end);
    if (!moofChildren.ok) return { ok: false, reason: "moof-" + moofChildren.reason };
    const mfhds = moofChildren.boxes.filter((box) => box.type === "mfhd");
    const trafs = moofChildren.boxes.filter((box) => box.type === "traf");
    if (mfhds.length !== 1 || trafs.length !== 1 || !validateMfhd(bytes, mfhds[0])) {
      return { ok: false, reason: "mfhd-or-traf-layout-mismatch" };
    }
    const trafChildren = parseBoxes(bytes, trafs[0].payloadStart, trafs[0].end);
    if (!trafChildren.ok) return { ok: false, reason: "traf-" + trafChildren.reason };
    const tfhds = trafChildren.boxes.filter((box) => box.type === "tfhd");
    const tfdts = trafChildren.boxes.filter((box) => box.type === "tfdt");
    const truns = trafChildren.boxes.filter((box) => box.type === "trun");
    if (tfhds.length !== 1 || tfdts.length !== 1 || truns.length !== 1) {
      return { ok: false, reason: "traf-required-box-count-mismatch" };
    }
    if (!validateTfdt(bytes, tfdts[0])) return { ok: false, reason: "tfdt-layout-mismatch" };
    const tfhd = validateTfhd(bytes, tfhds[0], state);
    if (!tfhd.ok) return tfhd;
    const trun = validateTrun(bytes, truns[0]);
    if (!trun.ok) return trun;
    if (trun.dataOffset > 0x7fffffff) {
      return { ok: false, reason: "trun-data-offset-is-negative" };
    }
    const expectedDataOffset = mdats[0].payloadStart - moofs[0].start;
    if (!Number.isSafeInteger(expectedDataOffset) || trun.dataOffset !== expectedDataOffset) {
      return { ok: false, reason: "trun-data-offset-does-not-target-mdat" };
    }
    if (trun.sampleBytes > mdats[0].end - mdats[0].payloadStart) {
      return { ok: false, reason: "trun-sample-ranges-exceed-mdat" };
    }
    if (trun.strategy === "inherit-trex-default") {
      if (tfhd.box.headerSize !== 8 || tfhd.box.size32 !== tfhd.box.size ||
          trun.box.headerSize !== 8 || trun.box.size32 !== trun.box.size) {
        return { ok: false, reason: "relocation-requires-32-bit-box-sizes" };
      }
      if (trafChildren.boxes[0] !== tfhd.box || trafChildren.boxes[1] !== tfdts[0] ||
          trafChildren.boxes[2] !== trun.box || tfhd.box.end !== tfdts[0].start ||
          tfdts[0].end !== trun.box.start) {
        return { ok: false, reason: "relocation-requires-tfhd-tfdt-trun-prefix" };
      }
      if (tfhd.defaultFlagsOffset + 4 !== tfhd.box.end ||
          trun.sampleTableOffset <= tfhd.defaultFlagsOffset + 4) {
        return { ok: false, reason: "relocation-boundary-mismatch" };
      }
      const saio = validateSaioTargetsStayFixed(
        bytes,
        trafChildren.boxes,
        moofs[0],
        tfhd.defaultFlagsOffset,
        trun.sampleTableOffset,
      );
      if (!saio.ok) return saio;
    }
    return {
      ok: true,
      moof: moofs[0],
      mdat: mdats[0],
      traf: trafs[0],
      tfhd,
      tfdt: tfdts[0],
      trun,
      defaultFlagsOffset: tfhd.defaultFlagsOffset,
      sampleCount: trun.sampleCount,
      strategy: trun.strategy,
    };
  };

  const validateRelocatedRepair = (bytes, original, state) => {
    const top = parseBoxes(bytes, 0, bytes.length);
    if (!top.ok) return false;
    const moofs = top.boxes.filter((box) => box.type === "moof");
    const mdats = top.boxes.filter((box) => box.type === "mdat");
    if (moofs.length !== 1 || mdats.length !== 1 ||
        moofs[0].start !== original.moof.start || moofs[0].end !== original.moof.end ||
        mdats[0].start !== original.mdat.start || mdats[0].end !== original.mdat.end) {
      return false;
    }
    const moofChildren = parseBoxes(bytes, moofs[0].payloadStart, moofs[0].end);
    if (!moofChildren.ok) return false;
    const trafs = moofChildren.boxes.filter((box) => box.type === "traf");
    if (trafs.length !== 1 || trafs[0].start !== original.traf.start || trafs[0].end !== original.traf.end) {
      return false;
    }
    const children = parseBoxes(bytes, trafs[0].payloadStart, trafs[0].end);
    if (!children.ok || children.boxes.length < 3) return false;
    const tfhdBox = children.boxes[0];
    const tfdtBox = children.boxes[1];
    const trunBox = children.boxes[2];
    if (tfhdBox.type !== "tfhd" || tfdtBox.type !== "tfdt" || trunBox.type !== "trun" ||
        tfhdBox.start !== original.tfhd.box.start || tfhdBox.size !== original.tfhd.box.size - 4 ||
        tfdtBox.start !== original.tfdt.start - 4 ||
        trunBox.start !== original.trun.box.start - 4 || trunBox.end !== original.trun.box.end ||
        trunBox.size !== original.trun.box.size + 4 || !validateTfdt(bytes, tfdtBox)) {
      return false;
    }
    const tfhd = fullBox(bytes, tfhdBox);
    if (!tfhd || tfhd.version !== 0 || tfhd.flags !== 0 || tfhd.body + 4 !== tfhdBox.end ||
        readU32(bytes, tfhd.body) !== state.trackId) {
      return false;
    }
    const trun = fullBox(bytes, trunBox);
    if (!trun || trun.version !== original.trun.full.version ||
        trun.flags !== TRUN_WITH_FIRST_SAMPLE_FLAGS ||
        readU32(bytes, trun.body) !== original.trun.sampleCount ||
        readU32(bytes, trun.body + 4) !== original.trun.dataOffset ||
        readU32(bytes, trun.body + 8) !== 0 ||
        trun.body + 12 !== original.trun.sampleTableOffset ||
        trun.body + 12 + (original.trun.sampleCount * 12) !== trunBox.end) {
      return false;
    }
    return true;
  };

  const relocateDefaultIntoFirstSample = (bytes, fragment, state) => {
    // The source layout spends four bytes overriding trex's correct non-sync
    // default with zero. Move those same bytes into trun.first_sample_flags.
    // The sample table and everything after it therefore keep their original
    // absolute positions; only tfhd/tfdt/the start of trun move within traf.
    const removeStart = fragment.tfhd.defaultFlagsOffset;
    const removeEnd = removeStart + 4;
    const insertEnd = fragment.trun.sampleTableOffset;
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes.subarray(0, removeStart), 0);
    copy.set(bytes.subarray(removeEnd, insertEnd), removeStart);
    writeU32(copy, insertEnd - 4, 0);
    copy.set(bytes.subarray(insertEnd), insertEnd);

    writeU32(copy, fragment.tfhd.box.start, fragment.tfhd.box.size - 4);
    writeU24(copy, fragment.tfhd.box.payloadStart + 1, 0);
    const trunStart = fragment.trun.box.start - 4;
    writeU32(copy, trunStart, fragment.trun.box.size + 4);
    writeU24(copy, trunStart + 9, TRUN_WITH_FIRST_SAMPLE_FLAGS);

    return validateRelocatedRepair(copy, fragment, state) ? copy : null;
  };

  const inspectAndMaybePatch = (input, currentState) => {
    const state = initializationSnapshot(currentState);
    let initialization = null;
    let fragmentSeen = false;
    let bytes;
    try {
      bytes = asBytes(input);
    } catch (error) {
      addError("read-buffer-source", error);
      resetInitialization(state);
      return {
        patched: false,
        reason: "unreadable-buffer-source",
        nextInitialization: state,
        initialization,
        fragmentSeen,
      };
    }
    if (!bytes) {
      resetInitialization(state);
      return {
        patched: false,
        reason: "unsupported-or-shared-buffer-source",
        nextInitialization: state,
        initialization,
        fragmentSeen,
      };
    }
    const top = parseBoxes(bytes, 0, bytes.length);
    if (!top.ok) {
      resetInitialization(state);
      return {
        patched: false,
        reason: "top-level-" + top.reason,
        nextInitialization: state,
        initialization,
        fragmentSeen,
      };
    }

    const moovs = top.boxes.filter((box) => box.type === "moov");
    if (moovs.length > 0) {
      const init = moovs.length === 1
        ? validateInitialization(bytes, moovs[0], state)
        : { ok: false, reason: "moov-count-not-one" };
      if (!init.ok) resetInitialization(state);
      initialization = init;
    }

    if (!top.boxes.some((box) => box.type === "moof")) {
      return {
        patched: false,
        reason: moovs.length > 0 ? "initialization-only" : "no-moof",
        quiet: true,
        nextInitialization: state,
        initialization,
        fragmentSeen,
      };
    }
    fragmentSeen = true;
    const fragment = validateFragment(bytes, top.boxes, state);
    if (!fragment.ok) {
      return {
        patched: false,
        reason: fragment.reason,
        nextInitialization: state,
        initialization,
        fragmentSeen,
      };
    }

    let copy;
    if (fragment.strategy === "explicit-first-sample") {
      copy = new Uint8Array(bytes.length);
      copy.set(bytes);
      writeU32(copy, fragment.defaultFlagsOffset, state.defaultSampleFlags);
    } else {
      copy = relocateDefaultIntoFirstSample(bytes, fragment, state);
      if (!copy) {
        return {
          patched: false,
          reason: "relocated-repair-postcondition-failed",
          nextInitialization: state,
          initialization,
          fragmentSeen,
        };
      }
    }
    return {
      patched: true,
      input: copy,
      byteLength: copy.byteLength,
      sampleCount: fragment.sampleCount,
      replacementFlags: state.defaultSampleFlags,
      strategy: fragment.strategy,
      nextInitialization: state,
      initialization,
      fragmentSeen,
    };
  };

  const patchMethod = (prototype, name, wrapperFactory) => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      if (!descriptor || typeof descriptor.value !== "function" || descriptor.configurable === false) {
        throw new Error(name + " is unavailable or non-configurable");
      }
      Object.defineProperty(prototype, name, {
        ...descriptor,
        value: wrapperFactory(descriptor.value),
      });
    } catch (error) {
      status.active = false;
      addError("install-" + name, error);
    }
  };

  if (typeof MediaSource === "function") {
    patchMethod(MediaSource.prototype, "addSourceBuffer", (original) => function (...args) {
      const sourceBuffer = Reflect.apply(original, this, args);
      registerSourceBuffer(sourceBuffer, args[0]);
      return sourceBuffer;
    });
  } else {
    status.active = false;
    addError("install", "MediaSource is unavailable");
  }

  if (typeof SourceBuffer === "function") {
    if (typeof SourceBuffer.prototype.changeType === "function") {
      patchMethod(SourceBuffer.prototype, "changeType", (original) => function (...args) {
        const result = Reflect.apply(original, this, args);
        const state = registerSourceBuffer(this, null);
        state.pendingAppend = null;
        state.mime = null;
        state.eligible = false;
        resetInitialization(state);
        if (typeof args[0] === "string") registerSourceBuffer(this, args[0]);
        return result;
      });
    }
    patchMethod(SourceBuffer.prototype, "appendBuffer", (original) => function (...args) {
      status.counters.appendCallsSeen += 1;
      const state = sourceStates.get(this) || registerSourceBuffer(this, null);
      if (!status.active || !state.eligible) return Reflect.apply(original, this, args);
      if (state.pendingAppend) return Reflect.apply(original, this, args);

      let decision;
      try {
        decision = inspectAndMaybePatch(args[0], state);
      } catch (error) {
        addError("inspect-append", error);
        const nextInitialization = initializationSnapshot(state);
        resetInitialization(nextInitialization);
        decision = {
          patched: false,
          reason: "unexpected-inspection-error",
          nextInitialization,
          initialization: null,
          fragmentSeen: false,
        };
      }
      if (decision.patched) args[0] = decision.input;
      state.pendingAppend = decision;
      try {
        return Reflect.apply(original, this, args);
      } catch (error) {
        if (state.pendingAppend === decision) state.pendingAppend = null;
        throw error;
      }
    });
  } else {
    status.active = false;
    addError("install", "SourceBuffer is unavailable");
  }
})();
