import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import {
  ImageInputError,
  SafeImageInputResolver,
  isPublicImageAddress,
  type ImageInputResolverDependencies,
  type ImageTransportRequest,
  type ImageTransportResponse,
  type ResolvedImageAddress,
} from '../src/image-input.js';

const execFileAsync = promisify(execFile);

const FIELD = 'messages[0].content[1].image_url.url';
const PUBLIC_ADDRESS: ResolvedImageAddress = {
  address: '93.184.216.34',
  family: 4,
};
const PUBLIC_IPV6_ADDRESS: ResolvedImageAddress = {
  address: '2606:4700:4700::1111',
  family: 6,
};

test('accepts supported static data URLs and canonicalizes MIME from magic bytes', async () => {
  const resolver = new SafeImageInputResolver();
  const fixtures = [
    { bytes: png(2, 3), declared: 'image/jpeg', actual: 'image/png' },
    { bytes: jpeg(3, 2), declared: 'image/jpeg', actual: 'image/jpeg' },
    { bytes: jpeg(3, 2), declared: 'image/jpg', actual: 'image/jpeg' },
    { bytes: webp(4, 3), declared: 'image/webp', actual: 'image/webp' },
    { bytes: gif(), declared: 'image/gif', actual: 'image/gif' },
  ];

  for (const fixture of fixtures) {
    const resolved = await resolver.resolve(dataUrl(fixture.declared, fixture.bytes), {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(resolved.byteLength, fixture.bytes.length);
    assert.equal(
      resolved.dataUrl,
      dataUrl(fixture.actual, fixture.bytes),
      fixture.declared + ' should canonicalize to ' + fixture.actual,
    );
  }

  const markerPayload = png(4, 1, Buffer.from('acTL ANIM ANMF', 'ascii'));
  const markerResult = await resolver.resolve(dataUrl('image/png', markerPayload), {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(markerResult.dataUrl, dataUrl('image/png', markerPayload));
});

test('accepts CRC-valid Adam7 PNG data split across consecutive IDAT chunks', async () => {
  const resolver = new SafeImageInputResolver();
  const raw = pngScanlines(9, 9, 32, 1);
  const compressed = deflateSync(raw);
  const split = Math.max(1, Math.floor(compressed.length / 2));
  const uncompressedInternationalText = Buffer.concat([
    Buffer.from('note\0', 'latin1'),
    Buffer.from([0, 0]),
    Buffer.from('\0\0safe text', 'utf8'),
  ]);
  const bytes = pngFile(pngHeader(9, 9, { interlace: 1 }), [
    ['iTXt', uncompressedInternationalText],
    ['IDAT', compressed.subarray(0, split)],
    ['IDAT', compressed.subarray(split)],
  ]);

  const resolved = await resolver.resolve(dataUrl('image/png', bytes), {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(resolved.dataUrl, dataUrl('image/png', bytes));
});

test('accepts PNG with valid iCCP, zTXt, and compressed iTXt chunks and rejects metadata bombs', async () => {
  const resolver = new SafeImageInputResolver();
  const compressed = deflateSync(pngScanlines(1, 1, 32, 0));

  const validIccp = Buffer.concat([
    Buffer.from('sRGB IEC61966-2.1\0\0', 'latin1'),
    deflateSync(Buffer.alloc(2_048, 0x42)),
  ]);
  const validZtxt = Buffer.concat([
    Buffer.from('Comment\0\0', 'latin1'),
    deflateSync(Buffer.from('LunaTranslator capture metadata', 'utf8')),
  ]);
  const validCompressedItxt = Buffer.concat([
    Buffer.from('Description\0', 'latin1'),
    Buffer.from([1, 0]),
    Buffer.from('en\0Description\0', 'utf8'),
    deflateSync(Buffer.from('compressed international text', 'utf8')),
  ]);

  const validWithMetadata = pngFile(pngHeader(1, 1), [
    ['iCCP', validIccp],
    ['zTXt', validZtxt],
    ['iTXt', validCompressedItxt],
    ['IDAT', compressed],
  ]);

  const resolved = await resolver.resolve(dataUrl('image/png', validWithMetadata), {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(resolved.dataUrl, dataUrl('image/png', validWithMetadata));

  const iccpBomb = pngFile(pngHeader(1, 1), [
    ['iCCP', Buffer.concat([
      Buffer.from('profile\0\0', 'latin1'),
      deflateSync(Buffer.alloc(1 * 1024 * 1024 + 64), { level: 9 }),
    ])],
    ['IDAT', compressed],
  ]);
  const ztxtTrailingJunk = pngFile(pngHeader(1, 1), [
    ['zTXt', Buffer.concat([
      Buffer.from('note\0\0', 'latin1'),
      deflateSync(Buffer.from('hello', 'utf8')),
      Buffer.from('junk', 'ascii'),
    ])],
    ['IDAT', compressed],
  ]);
  const itxtBadCompressionMethod = pngFile(pngHeader(1, 1), [
    ['iTXt', Buffer.concat([
      Buffer.from('note\0', 'latin1'),
      Buffer.from([1, 1]),
      Buffer.from('\0\0', 'utf8'),
      deflateSync(Buffer.from('hello', 'utf8')),
    ])],
    ['IDAT', compressed],
  ]);
  const cumulativeMetadataBomb = pngFile(pngHeader(1, 1), [
    ['iCCP', Buffer.concat([
      Buffer.from('p1\0\0', 'latin1'),
      deflateSync(Buffer.alloc(900 * 1024), { level: 9 }),
    ])],
    ['zTXt', Buffer.concat([
      Buffer.from('p2\0\0', 'latin1'),
      deflateSync(Buffer.alloc(900 * 1024), { level: 9 }),
    ])],
    ['iTXt', Buffer.concat([
      Buffer.from('p3\0', 'latin1'),
      Buffer.from([1, 0]),
      Buffer.from('\0\0', 'utf8'),
      deflateSync(Buffer.alloc(400 * 1024), { level: 9 }),
    ])],
    ['IDAT', compressed],
  ]);

  for (const bad of [iccpBomb, ztxtTrailingJunk, itxtBadCompressionMethod, cumulativeMetadataBomb]) {
    await assert.rejects(
      resolver.resolve(dataUrl('image/png', bad), { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
    );
  }
});

test('strictly validates data URL syntax, base64, padding bits, media type, magic, and byte limit', async () => {
  const resolver = new SafeImageInputResolver();
  const valid = dataUrl('image/png', png(1, 1));
  const cases: Array<{ reference: string; code: string; status: number }> = [
    { reference: 'data:image/png,AAAA', code: 'invalid_reference', status: 400 },
    { reference: 'data:image/png;base64,AAAAA', code: 'invalid_reference', status: 400 },
    { reference: 'data:image/png;base64,AA A=', code: 'invalid_reference', status: 400 },
    // Non-zero trailing padding bits:
    { reference: 'data:image/png;base64,AB==', code: 'invalid_reference', status: 400 },
    { reference: 'data:image/png;base64,AAB=', code: 'invalid_reference', status: 400 },
    { reference: 'data:image/png;base64,====', code: 'invalid_reference', status: 400 },
    { reference: 'data:' + 'a'.repeat(70) + ';base64,AAAA', code: 'invalid_reference', status: 400 },
    { reference: 'data:image/svg+xml;base64,PHN2Zz4=', code: 'unsupported_media_type', status: 400 },
    { reference: 'data:image/png;base64,AAAA', code: 'invalid_image', status: 400 },
  ];
  for (const fixture of cases) {
    await assert.rejects(
      resolver.resolve(fixture.reference, { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === fixture.code &&
        error.statusCode === fixture.status &&
        !error.message.includes(fixture.reference),
    );
  }
  const abortedDataUrlController = new AbortController();
  abortedDataUrlController.abort();
  await assert.rejects(
    resolver.resolve(valid, {
      field: FIELD,
      maxBytes: 100_000,
      signal: abortedDataUrlController.signal,
    }),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.name === 'AbortError' &&
      error.code === 'aborted' &&
      error.statusCode === 400,
  );
  await assert.rejects(
    resolver.resolve(valid, { field: FIELD, maxBytes: 4 }),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.code === 'image_too_large' &&
      error.statusCode === 413,
  );
});

test('rejects malformed PNG chunks, headers, scanlines, chunk-count floods, and raw-size bombs', async () => {
  const resolver = new SafeImageInputResolver();
  const valid = png(1, 1);
  const corruptCrc = Buffer.from(valid);
  corruptCrc[corruptCrc.length - 1] = (corruptCrc.at(-1) ?? 0) ^ 0x01;
  const expectedRaw = pngScanlines(1, 1, 32, 0);
  const compressed = deflateSync(expectedRaw);
  const split = Math.max(1, Math.floor(compressed.length / 2));
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const tooManyChunks: Array<readonly [string, Buffer]> = [];
  for (let index = 0; index < 4_096; index += 1) {
    tooManyChunks.push(['tEXt', Buffer.from('a\0b', 'latin1')]);
  }
  tooManyChunks.push(['IDAT', compressed]);

  // 4000x3000 = 12MP (within 20MP pixel limit), but 16-bit RGBA = 8 bytes/pixel -> ~96 MiB > 84 MiB raw cap.
  const sixteenBitRawBomb = pngFile(
    pngHeader(4_000, 3_000, { bitDepth: 16, colorType: 6 }),
    [['IDAT', compressed]],
  );

  const fixtures = [
    corruptCrc,
    pngFile(pngHeader(1, 1, { bitDepth: 4, colorType: 2 }), [
      ['IDAT', compressed],
    ]),
    pngFile(pngHeader(1, 1, { compression: 1 }), [['IDAT', compressed]]),
    pngFile(pngHeader(1, 1, { filter: 1 }), [['IDAT', compressed]]),
    pngFile(pngHeader(1, 1, { interlace: 2 }), [['IDAT', compressed]]),
    pngFile(pngHeader(1, 1, { bitDepth: 8, colorType: 3 }), [
      ['IDAT', deflateSync(Buffer.from([0, 0]))],
    ]),
    Buffer.concat([
      signature,
      pngChunk('IDAT', compressed),
      pngChunk('IHDR', pngHeader(1, 1)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
    pngFile(pngHeader(1, 1), [
      ['IDAT', compressed.subarray(0, split)],
      ['tEXt', Buffer.from('note\0value', 'latin1')],
      ['IDAT', compressed.subarray(split)],
    ]),
    pngFile(pngHeader(1, 1), [
      ['ABCD', Buffer.alloc(0)],
      ['IDAT', compressed],
    ]),
    pngFile(pngHeader(1, 1), [['IDAT', deflateSync(Buffer.from([0, 0, 0, 0]))]]),
    pngFile(pngHeader(1, 1), [['IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0, 0]))]]),
    pngFile(pngHeader(1, 1), [['IDAT', deflateSync(Buffer.from([5, 0, 0, 0, 0]))]]),
    pngFile(pngHeader(1, 1), [[
      'IDAT',
      Buffer.concat([compressed, Buffer.from('trailing bytes', 'ascii')]),
    ]]),
    pngFile(pngHeader(1, 1), tooManyChunks),
    sixteenBitRawBomb,
  ];

  for (const bytes of fixtures) {
    await assert.rejects(
      resolver.resolve(dataUrl('image/png', bytes), { field: FIELD, maxBytes: 500_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
    );
  }
});

test('rejects a small PNG whose IDAT expands far beyond its declared scanline size', async () => {
  const resolver = new SafeImageInputResolver();
  const expandedBytes = 8 * 1024 * 1024;
  const compressedBomb = deflateSync(Buffer.alloc(expandedBytes), { level: 9 });
  const bytes = pngFile(pngHeader(1, 1), [['IDAT', compressedBomb]]);
  assert.ok(bytes.length < 100_000);

  await assert.rejects(
    resolver.resolve(dataUrl('image/png', bytes), { field: FIELD, maxBytes: 100_000 }),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.code === 'invalid_image' &&
      error.statusCode === 400,
  );
});

test('hardens JPEG parsing against SOS-before-SOF, excessive scans, invalid components, and unsupported SOF', async () => {
  const resolver = new SafeImageInputResolver();
  const validScan = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]);
  const validFrame = jpegFrameSegment(0xc0, 3, 2, 1);

  // Baseline, extended (0xC1), and progressive (0xC2) with valid components should pass.
  for (const marker of [0xc0, 0xc1, 0xc2]) {
    const valid = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      jpegFrameSegment(marker, 3, 2, 3),
      validScan,
      Buffer.from([0xff, 0xd9]),
    ]);
    const resolved = await resolver.resolve(dataUrl('image/jpeg', valid), {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(resolved.dataUrl, dataUrl('image/jpeg', valid));
  }

  const sosBeforeSof = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    validScan,
    validFrame,
    Buffer.from([0xff, 0xd9]),
  ]);
  const tooManyScans = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc2, 3, 2, 1),
    ...Array.from({ length: 65 }, () => validScan),
    Buffer.from([0xff, 0xd9]),
  ]);
  const invalidComponentCount = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc0, 3, 2, 2),
    validScan,
    Buffer.from([0xff, 0xd9]),
  ]);
  const badFrameLength = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc0, 3, 2, 1, 14),
    validScan,
    Buffer.from([0xff, 0xd9]),
  ]);
  const losslessSof = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc3, 3, 2, 1),
    validScan,
    Buffer.from([0xff, 0xd9]),
  ]);
  const arithmeticSof = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc9, 3, 2, 1),
    validScan,
    Buffer.from([0xff, 0xd9]),
  ]);

  for (const bad of [
    sosBeforeSof,
    tooManyScans,
    invalidComponentCount,
    badFrameLength,
    losslessSof,
    arithmeticSof,
  ]) {
    await assert.rejects(
      resolver.resolve(dataUrl('image/jpeg', bad), { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
    );
  }
});

test('hardens GIF parsing against bad LZW code size, empty image data, and invalid application extension length', async () => {
  const resolver = new SafeImageInputResolver();
  const base = gif();
  const imageStart = base.indexOf(0x2c);
  assert.ok(imageStart > 0);
  // In gif(), local color table is absent, so lzwMinCodeSize is at imageStart + 10.
  const lzwOffset = imageStart + 10;

  const lzwTooSmall = Buffer.from(base);
  lzwTooSmall[lzwOffset] = 1;
  const lzwTooLarge = Buffer.from(base);
  lzwTooLarge[lzwOffset] = 9;

  // Replace image data sub-blocks with immediate 0x00 block terminator before 0x3b trailer.
  const emptyImageSubBlocks = Buffer.concat([
    base.subarray(0, lzwOffset + 1),
    Buffer.from([0x00, 0x3b]),
  ]);

  // Application Extension with block length 10 instead of 11.
  const badAppExtension = Buffer.concat([
    base.subarray(0, imageStart),
    Buffer.from([0x21, 0xff, 10, ...Buffer.from('0123456789', 'ascii'), 0x00]),
    base.subarray(imageStart),
  ]);

  for (const bad of [lzwTooSmall, lzwTooLarge, emptyImageSubBlocks, badAppExtension]) {
    await assert.rejects(
      resolver.resolve(dataUrl('image/gif', bad), { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
    );
  }
});

test('hardens WebP parsing against unexpected simple chunks, VP8X dimension mismatch, and non-zero pad bytes', async () => {
  const resolver = new SafeImageInputResolver();
  const vp8lPayload = (width: number, height: number): Buffer => {
    const bits = (width - 1) | ((height - 1) << 14);
    const payload = Buffer.alloc(5);
    payload[0] = 0x2f;
    payload.writeUInt32LE(bits >>> 0, 1);
    return payload;
  };
  const vp8xPayload = (width: number, height: number): Buffer => {
    const payload = Buffer.alloc(10);
    const w = width - 1;
    const h = height - 1;
    payload[4] = w & 0xff;
    payload[5] = (w >> 8) & 0xff;
    payload[6] = (w >> 16) & 0xff;
    payload[7] = h & 0xff;
    payload[8] = (h >> 8) & 0xff;
    payload[9] = (h >> 16) & 0xff;
    return payload;
  };

  // Valid extended WebP with exact matching VP8X canvas and frame dimensions.
  const validExtended = riff([
    webpChunk('VP8X', vp8xPayload(4, 3)),
    webpChunk('VP8L', vp8lPayload(4, 3)),
  ]);
  const resolved = await resolver.resolve(dataUrl('image/webp', validExtended), {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(resolved.dataUrl, dataUrl('image/webp', validExtended));

  // Unexpected chunk before VP8  (lossy) and VP8L (lossless) when VP8X is absent.
  const vp8LossyPayload = Buffer.from([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x04, 0x00, 0x03, 0x00]);
  const unexpectedBeforeVp8 = riff([
    webpChunk('EXIF', Buffer.from('abcd', 'ascii')),
    webpChunk('VP8 ', vp8LossyPayload),
  ]);
  const unexpectedBeforeVp8l = riff([
    webpChunk('EXIF', Buffer.from('abcd', 'ascii')),
    webpChunk('VP8L', vp8lPayload(4, 3)),
  ]);

  // VP8X canvas 8x6 does not match single-frame VP8L 4x3.
  const mismatchedVp8x = riff([
    webpChunk('VP8X', vp8xPayload(8, 6)),
    webpChunk('VP8L', vp8lPayload(4, 3)),
  ]);

  // Non-zero pad byte after odd-length chunk (VP8L payload length is 5 -> pad byte at end).
  const badPadChunk = webpChunk('VP8L', vp8lPayload(4, 3));
  badPadChunk[badPadChunk.length - 1] = 0x01;
  const nonZeroPad = riff([badPadChunk]);

  for (const bad of [unexpectedBeforeVp8, unexpectedBeforeVp8l, mismatchedVp8x, nonZeroPad]) {
    await assert.rejects(
      resolver.resolve(dataUrl('image/webp', bad), { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
    );
  }
});

test('rejects oversized dimensions and animated PNG, WebP, and GIF inputs', async () => {
  const resolver = new SafeImageInputResolver();
  const fixtures = [
    png(8_193, 1),
    png(5_000, 5_000),
    animatedPng(),
    animatedWebp(),
    animatedGif(),
  ];
  for (const bytes of fixtures) {
    await assert.rejects(
      resolver.resolve(dataUrl(detectFixtureMime(bytes), bytes), {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        ['animated_image', 'invalid_image'].includes(error.code) &&
        error.statusCode === 400,
    );
  }
});

test('rejects high-bit-set magic bytes and chunk types without ASCII bit-7 masking', async () => {
  const resolver = new SafeImageInputResolver();

  const spoofedGif = Buffer.from(gif());
  spoofedGif[0] = (spoofedGif[0] ?? 0) | 0x80; // 'G' (0x47) -> 0xC7

  const spoofedWebpMagic = Buffer.from(webp(2, 2));
  spoofedWebpMagic[0] = (spoofedWebpMagic[0] ?? 0) | 0x80; // 'R' (0x52) -> 0xD2

  const spoofedWebpSignature = Buffer.from(webp(2, 2));
  spoofedWebpSignature[8] = (spoofedWebpSignature[8] ?? 0) | 0x80; // 'W' (0x57) -> 0xD7

  const spoofedWebpChunk = Buffer.from(webp(2, 2));
  spoofedWebpChunk[12] = (spoofedWebpChunk[12] ?? 0) | 0x80; // 'V' (0x56) -> 0xD6

  const spoofedPngChunk = Buffer.from(png(1, 1));
  // Flip bit 7 on IHDR chunk type byte and recompute valid CRC over the modified chunk.
  spoofedPngChunk[12] = (spoofedPngChunk[12] ?? 0) | 0x80; // 'I' (0x49) -> 0xC9
  spoofedPngChunk.writeUInt32BE(testCrc32(spoofedPngChunk, 12, 29), 29);

  for (const [label, mime, bytes] of [
    ['spoofed GIF magic', 'image/gif', spoofedGif],
    ['spoofed WebP RIFF magic', 'image/webp', spoofedWebpMagic],
    ['spoofed WebP WEBP magic', 'image/webp', spoofedWebpSignature],
    ['spoofed WebP FourCC', 'image/webp', spoofedWebpChunk],
    ['spoofed PNG chunk type', 'image/png', spoofedPngChunk],
  ] as const) {
    await assert.rejects(
      resolver.resolve(dataUrl(mime, bytes), { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'invalid_image' &&
        error.statusCode === 400,
      label,
    );
  }

  // A custom GIF Application Extension whose 11-byte identifier has bit 7 set on byte 0
  // is not "NETSCAPE2.0" and must not be falsely rejected as animated.
  const stillGif = gif();
  const imageStart = stillGif.indexOf(0x2c);
  assert.ok(imageStart > 0);
  const nonAsciiAppId = Buffer.from('NETSCAPE2.0', 'latin1');
  nonAsciiAppId[0] = (nonAsciiAppId[0] ?? 0) | 0x80;
  const customAppExt = Buffer.concat([
    Buffer.from([0x21, 0xff, 11]),
    nonAsciiAppId,
    Buffer.from([0x01, 0x00, 0x00]),
  ]);
  const gifWithNonAsciiAppExt = Buffer.concat([
    stillGif.subarray(0, imageStart),
    customAppExt,
    stillGif.subarray(imageStart),
  ]);
  const resolved = await resolver.resolve(dataUrl('image/gif', gifWithNonAsciiAppExt), {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(resolved.dataUrl, dataUrl('image/gif', gifWithNonAsciiAppExt));
});

test('classifies public and blocked IPv4 and IPv6 address ranges', () => {
  for (const address of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '168.63.129.16',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '100::1',
    '2001:db8::1',
    '2002:0808:0808::1',
    '3f00::1',
    '3ffe::1',
    '3fff::1',
    'fc00::1',
    'fe80::1',
    'ff00::1',
  ]) {
    assert.equal(isPublicImageAddress(address), false, address);
  }
  assert.equal(isPublicImageAddress('8.8.8.8'), true);
  assert.equal(isPublicImageAddress('1.1.1.1'), true);
  assert.equal(isPublicImageAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicImageAddress('::ffff:8.8.8.8'), true);
});

test('rejects unsafe URL syntax, non-standard ports, local/internal hosts, trailing double-dots, private literals, and any private DNS result', async () => {
  let requests = 0;
  const resolver = injectedResolver({
    lookup: async () => [PUBLIC_ADDRESS, { address: '10.0.0.1', family: 4 }],
    request: async () => {
      requests += 1;
      return imageResponse(png(1, 1));
    },
  });
  const references = [
    'file:///tmp/image.png',
    'https://user:password@example.test/image.png',
    'https://example.test/image.png#secret',
    'https://example.test:8443/image.png',
    'http://example.test:8080/image.png',
    'https://example.test:80/image.png',
    'http://example.test:443/image.png',
    'http://localhost/image.png',
    'http://localhost../image.png',
    'https://example.test../image.png',
    'https://a..b.test/image.png',
    'http://service.local/image.png',
    'http://internal/image.png',
    'http://host.docker.internal/image.png',
    'http://metadata.google.internal/image.png',
    'http://home.arpa/image.png',
    'http://router.home.arpa/image.png',
    'http://127.0.0.1/image.png',
    'http://100.64.0.1/image.png',
    'http://[::1]/image.png',
    'http://[3ffe::1]/image.png',
  ];
  for (const reference of references) {
    await assert.rejects(
      resolver.resolve(reference, { field: FIELD, maxBytes: 100_000 }),
      (error: unknown) => error instanceof ImageInputError && error.statusCode === 400,
      reference,
    );
  }
  await assert.rejects(
    resolver.resolve('https://public-name.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'unsafe_address',
  );
  const reservedDns = injectedResolver({
    lookup: async () => [{ address: '3ffe::1', family: 6 }],
    request: async () => {
      requests += 1;
      return imageResponse(png(1, 1));
    },
  });
  await assert.rejects(
    reservedDns.resolve('https://reserved-v6.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'unsafe_address',
  );
  assert.equal(requests, 0);
});

test('downloads public URLs through a pinned address, accepts image/jpg, and revalidates redirects', async () => {
  const lookups: string[] = [];
  const requests: ImageTransportRequest[] = [];
  const body = png(2, 2);
  const resolver = injectedResolver({
    lookup: async (hostname) => {
      lookups.push(hostname);
      return [PUBLIC_ADDRESS];
    },
    request: async (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return { body: Buffer.alloc(0), headers: { location: '/final.png' }, statusCode: 302 };
      }
      return imageResponse(body, { 'content-type': 'image/jpeg' });
    },
  });

  const resolved = await resolver.resolve('https://images.example.test:443/start.png', {
    field: FIELD,
    maxBytes: 100_000,
  });

  assert.equal(resolved.dataUrl, dataUrl('image/png', body));
  assert.deepEqual(lookups, ['images.example.test', 'images.example.test']);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((request) => request.address), [PUBLIC_ADDRESS, PUBLIC_ADDRESS]);
  assert.equal(requests[1]?.url.pathname, '/final.png');
  assert.equal(requests[0]?.headers['Accept-Encoding'], 'identity');
  assert.equal(requests[0]?.headers.Authorization, undefined);
  assert.equal(requests[0]?.headers.Cookie, undefined);
  assert.equal(requests[0]?.headers.Referer, undefined);

  const publicHttp = injectedResolver({ request: async () => imageResponse(body) });
  const httpResult = await publicHttp.resolve('http://images.example.test:80/image.png', {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(httpResult.dataUrl, dataUrl('image/png', body));

  const jpgBody = jpeg(3, 2);
  const jpgAlias = injectedResolver({
    request: async () => imageResponse(jpgBody, { 'content-type': 'image/jpg; charset=binary' }),
  });
  const jpgResult = await jpgAlias.resolve('https://images.example.test/photo.jpg', {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(jpgResult.dataUrl, dataUrl('image/jpeg', jpgBody));

  for (const declaredMime of [undefined, 'application/octet-stream', 'binary/octet-stream']) {
    const genericMime = injectedResolver({
      request: async () => imageResponse(body, { 'content-type': declaredMime }),
    });
    const genericResult = await genericMime.resolve('https://images.example.test/image', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(genericResult.dataUrl, dataUrl('image/png', body));
  }
});

test('fails over from unreachable IPv6 to validated IPv4 while rejecting any private DNS record', async () => {
  const attempts: ResolvedImageAddress[] = [];
  const body = png(2, 2);
  const failoverResolver = injectedResolver({
    lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS],
    request: async (request) => {
      attempts.push(request.address);
      if (request.address.family === 6) {
        throw new Error('ENETUNREACH');
      }
      return imageResponse(body);
    },
  });

  const resolved = await failoverResolver.resolve('https://dualstack.example.test/image.png', {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(resolved.dataUrl, dataUrl('image/png', body));
  assert.deepEqual(attempts, [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS]);

  let mixedRequests = 0;
  const mixedPrivateResolver = injectedResolver({
    lookup: async () => [PUBLIC_IPV6_ADDRESS, { address: '192.168.1.5', family: 4 }],
    request: async () => {
      mixedRequests += 1;
      return imageResponse(body);
    },
  });
  await assert.rejects(
    mixedPrivateResolver.resolve('https://mixed.example.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.code === 'unsafe_address' &&
      error.statusCode === 400,
  );
  assert.equal(mixedRequests, 0);
});

test('fails over on pre-response dual-stack timeout while preserving 504 timeout for single-IP, post-response, and all-IP timeouts', async () => {
  const body = png(2, 2);
  const origHttpsRequest = https.request;

  // 1) Mock https.request (exercises defaultRequest + requestWithFailover timeout capping).
  let mode: 'v6-timeout-v4-ok' | 'single-timeout' | 'all-timeout' | 'v6-post-response-timeout' =
    'v6-timeout-v4-ok';
  const capturedTimeouts: number[] = [];
  const attemptedFamilies: number[] = [];

  (https as unknown as { request: typeof https.request }).request = ((
    _url: unknown,
    options: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    const fakeReq = new EventEmitter() as http.ClientRequest;
    let timeoutCallback: (() => void) | undefined;
    fakeReq.setTimeout = ((ms: number, cb?: () => void) => {
      capturedTimeouts.push(ms);
      timeoutCallback = cb;
      return fakeReq;
    }) as unknown as http.ClientRequest['setTimeout'];
    fakeReq.destroy = (() => fakeReq) as unknown as http.ClientRequest['destroy'];
    fakeReq.end = (() => {
      options.lookup?.('dualstack.example.test', { all: false }, (_err, _addr, family) => {
        const numericFamily = Number(family);
        attemptedFamilies.push(numericFamily);
        queueMicrotask(() => {
          if (
            mode === 'single-timeout' ||
            mode === 'all-timeout' ||
            (mode === 'v6-timeout-v4-ok' && numericFamily === 6)
          ) {
            timeoutCallback?.();
            return;
          }
          if (mode === 'v6-post-response-timeout' && numericFamily === 6) {
            const fakeRes = new EventEmitter() as http.IncomingMessage;
            fakeRes.statusCode = 200;
            fakeRes.complete = false;
            fakeRes.rawHeaders = [
              'Content-Type',
              'image/png',
              'Content-Length',
              String(body.length),
            ];
            fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
            callback(fakeRes);
            // Timeout after response headers arrived must NOT fail over.
            timeoutCallback?.();
            return;
          }
          const fakeRes = new EventEmitter() as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.complete = true;
          fakeRes.rawHeaders = [
            'Content-Type',
            'image/png',
            'Content-Length',
            String(body.length),
          ];
          fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
          callback(fakeRes);
          fakeRes.emit('data', body);
          fakeRes.emit('end');
        });
      });
      return fakeReq;
    }) as unknown as http.ClientRequest['end'];
    return fakeReq;
  }) as unknown as typeof https.request;

  try {
    const dualStack = new SafeImageInputResolver(
      { timeoutMs: 10_000 },
      { lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS] },
    );

    mode = 'v6-timeout-v4-ok';
    const resolved = await dualStack.resolve('https://dualstack.example.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(resolved.dataUrl, dataUrl('image/png', body));
    assert.deepEqual(attemptedFamilies, [6, 4]);
    assert.equal(capturedTimeouts.length, 2);
    assert.ok(
      (capturedTimeouts[0] ?? 0) >= 2_000 && (capturedTimeouts[0] ?? 0) <= 5_000,
      'expected capped first-attempt timeout, got ' + capturedTimeouts[0],
    );

    // Post-response timeout on IPv6 must not fail over to IPv4 and must return 504 timeout.
    attemptedFamilies.length = 0;
    mode = 'v6-post-response-timeout';
    await assert.rejects(
      dualStack.resolve('https://dualstack.example.test/stalled-body.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504,
    );
    assert.deepEqual(attemptedFamilies, [6]);

    // All-IP pre-response timeout must return 504 timeout.
    attemptedFamilies.length = 0;
    mode = 'all-timeout';
    await assert.rejects(
      dualStack.resolve('https://dualstack.example.test/all-timeout.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504,
    );
    assert.deepEqual(attemptedFamilies, [6, 4]);

    // Single-IP pre-response timeout must return 504 timeout.
    attemptedFamilies.length = 0;
    mode = 'single-timeout';
    const singleStack = new SafeImageInputResolver(
      { timeoutMs: 10_000 },
      { lookup: async () => [PUBLIC_ADDRESS] },
    );
    await assert.rejects(
      singleStack.resolve('https://single.example.test/timeout.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504,
    );
    assert.deepEqual(attemptedFamilies, [4]);
  } finally {
    (https as unknown as { request: typeof https.request }).request = origHttpsRequest;
  }

  // 2) Real timer test: silently hanging IPv6 triggers runTimed's capped timeout and fails over to IPv4.
  const silentAttempts: Array<{ family: 4 | 6; timeoutMs: number }> = [];
  let ipv6Aborted = false;
  const silentBlackhole = injectedResolver(
    {
      lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS],
      request: async (request) => {
        silentAttempts.push({ family: request.address.family, timeoutMs: request.timeoutMs });
        if (request.address.family === 6) {
          return new Promise<ImageTransportResponse>(() => {
            request.signal.addEventListener('abort', () => {
              ipv6Aborted = true;
            }, { once: true });
          });
        }
        return imageResponse(body);
      },
    },
    2_600,
  );
  const failoverResult = await silentBlackhole.resolve('https://blackhole.example.test/image.png', {
    field: FIELD,
    maxBytes: 100_000,
  });
  assert.equal(failoverResult.dataUrl, dataUrl('image/png', body));
  assert.equal(ipv6Aborted, true);
  assert.deepEqual(
    silentAttempts.map((entry) => entry.family),
    [6, 4],
  );
  assert.ok((silentAttempts[0]?.timeoutMs ?? 0) <= 2_000);
});

test('times out a dual-stack response after headers without failing over', async () => {
  const body = png(2, 2);
  const origHttpsRequest = https.request;
  const attemptedFamilies: number[] = [];

  (https as unknown as { request: typeof https.request }).request = ((
    _url: unknown,
    options: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    const fakeReq = new EventEmitter() as http.ClientRequest;
    fakeReq.setTimeout = (() => fakeReq) as unknown as http.ClientRequest['setTimeout'];
    fakeReq.destroy = (() => fakeReq) as unknown as http.ClientRequest['destroy'];
    fakeReq.end = (() => {
      options.lookup?.('dualstack.example.test', { all: false }, (_err, _addr, family) => {
        attemptedFamilies.push(Number(family));
        queueMicrotask(() => {
          const fakeRes = new EventEmitter() as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.complete = false;
          fakeRes.rawHeaders = [
            'Content-Type',
            'image/png',
            'Content-Length',
            String(body.length),
          ];
          fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
          callback(fakeRes);
          fakeRes.emit('data', body.subarray(0, 2));
        });
      });
      return fakeReq;
    }) as unknown as http.ClientRequest['end'];
    return fakeReq;
  }) as unknown as typeof https.request;

  try {
    const resolver = new SafeImageInputResolver(
      { timeoutMs: 150 },
      { lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS] },
    );
    await assert.rejects(
      resolver.resolve('https://dualstack.example.test/slow-body.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504,
    );
    assert.deepEqual(attemptedFamilies, [6]);
  } finally {
    (https as unknown as { request: typeof https.request }).request = origHttpsRequest;
  }
});

test('keeps a dual-stack response body alive past the connect cap without failover', async () => {
  const body = png(2, 2);
  const origHttpsRequest = https.request;
  const attemptedFamilies: number[] = [];
  const bodyTimers: Array<ReturnType<typeof setTimeout>> = [];

  (https as unknown as { request: typeof https.request }).request = ((
    _url: unknown,
    options: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    const fakeReq = new EventEmitter() as http.ClientRequest;
    fakeReq.setTimeout = (() => fakeReq) as unknown as http.ClientRequest['setTimeout'];
    fakeReq.destroy = (() => fakeReq) as unknown as http.ClientRequest['destroy'];
    fakeReq.end = (() => {
      options.lookup?.('dualstack.example.test', { all: false }, (_err, _addr, family) => {
        attemptedFamilies.push(Number(family));
        queueMicrotask(() => {
          const fakeRes = new EventEmitter() as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.complete = true;
          fakeRes.rawHeaders = [
            'Content-Type',
            'image/png',
            'Content-Length',
            String(body.length),
          ];
          fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
          callback(fakeRes);
          bodyTimers.push(setTimeout(() => {
            fakeRes.emit('data', body);
            fakeRes.emit('end');
          }, 2_300));
        });
      });
      return fakeReq;
    }) as unknown as http.ClientRequest['end'];
    return fakeReq;
  }) as unknown as typeof https.request;

  try {
    const resolver = new SafeImageInputResolver(
      { timeoutMs: 4_200 },
      { lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS] },
    );
    const resolved = await resolver.resolve('https://dualstack.example.test/slow-success.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(resolved.dataUrl, dataUrl('image/png', body));
    assert.deepEqual(attemptedFamilies, [6]);
  } finally {
    for (const bodyTimer of bodyTimers) {
      clearTimeout(bodyTimer);
    }
    (https as unknown as { request: typeof https.request }).request = origHttpsRequest;
  }

  // Synchronous onResponseStart inside request() must preserve the full body deadline
  // instead of being overwritten by the shorter connect timeout cap.
  const syncAttempts: Array<{ family: 4 | 6; timeoutMs: number }> = [];
  const syncBodyTimers: Array<ReturnType<typeof setTimeout>> = [];
  const syncResolver = injectedResolver(
    {
      lookup: async () => [PUBLIC_IPV6_ADDRESS, PUBLIC_ADDRESS],
      request: (request) => {
        syncAttempts.push({ family: request.address.family, timeoutMs: request.timeoutMs });
        request.onResponseStart?.();
        return new Promise<ImageTransportResponse>((resolve) => {
          syncBodyTimers.push(setTimeout(() => resolve(imageResponse(body)), 2_300));
        });
      },
    },
    4_200,
  );
  try {
    const syncResolved = await syncResolver.resolve('https://dualstack.example.test/sync-start.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(syncResolved.dataUrl, dataUrl('image/png', body));
    assert.deepEqual(
      syncAttempts.map((entry) => entry.family),
      [6],
    );
    assert.ok((syncAttempts[0]?.timeoutMs ?? 0) <= 2_100);
  } finally {
    for (const bodyTimer of syncBodyTimers) {
      clearTimeout(bodyTimer);
    }
  }
});

test('fails closed on duplicate Content-Type, Content-Encoding, Content-Length, and Location headers', async () => {
  const body = png(1, 1);
  const duplicateCases: Array<{
    response: ImageTransportResponse;
    code: 'download_failed' | 'redirect_failed';
  }> = [
    {
      response: imageResponse(body, { 'content-type': ['image/png', 'text/html'] }),
      code: 'download_failed',
    },
    {
      response: imageResponse(body, { 'content-encoding': ['identity', 'gzip'] }),
      code: 'download_failed',
    },
    {
      response: imageResponse(body, { 'content-length': [String(body.length), '999999'] }),
      code: 'download_failed',
    },
    {
      response: {
        body: Buffer.alloc(0),
        headers: { location: ['https://cdn.example.test/a.png', 'https://cdn.example.test/b.png'] },
        statusCode: 302,
      },
      code: 'redirect_failed',
    },
  ];

  for (const fixture of duplicateCases) {
    const resolver = injectedResolver({ request: async () => fixture.response });
    await assert.rejects(
      resolver.resolve('https://images.example.test/image.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === fixture.code &&
        error.statusCode === 502,
    );
  }
});

test('rejects HTTPS downgrade, unsafe redirect targets, and more than three redirects', async () => {
  const downgrade = injectedResolver({
    request: async () => ({
      body: Buffer.alloc(0),
      headers: { location: 'http://cdn.example.test/image.png' },
      statusCode: 302,
    }),
  });
  await assert.rejects(
    downgrade.resolve('https://images.example.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'redirect_failed' && error.statusCode === 400,
  );

  const privateRedirect = injectedResolver({
    request: async () => ({
      body: Buffer.alloc(0),
      headers: { location: 'https://127.0.0.1/image.png' },
      statusCode: 302,
    }),
  });
  await assert.rejects(
    privateRedirect.resolve('https://images.example.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'unsafe_address',
  );

  const reservedIpv6Redirect = injectedResolver({
    request: async () => ({
      body: Buffer.alloc(0),
      headers: { location: 'https://[3ffe::1]/image.png' },
      statusCode: 302,
    }),
  });
  await assert.rejects(
    reservedIpv6Redirect.resolve('https://images.example.test/image.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'unsafe_address',
  );

  let redirectCount = 0;
  const redirectLoop = injectedResolver({
    request: async () => {
      redirectCount += 1;
      return {
        body: Buffer.alloc(0),
        headers: { location: 'https://images.example.test/' + redirectCount + '.png' },
        statusCode: 302,
      };
    },
  });
  await assert.rejects(
    redirectLoop.resolve('https://images.example.test/start.png', {
      field: FIELD,
      maxBytes: 100_000,
    }),
    (error: unknown) =>
      error instanceof ImageInputError && error.code === 'redirect_failed',
  );
  assert.equal(redirectCount, 4);
});

test('enforces remote content length and body limits without exposing the URL', async () => {
  const secretReference = 'https://images.example.test/private-token-value.png';
  for (const response of [
    imageResponse(Buffer.alloc(0), { 'content-length': '100001' }),
    imageResponse(Buffer.alloc(10)),
  ]) {
    const resolver = injectedResolver({ request: async () => response });
    await assert.rejects(
      resolver.resolve(secretReference, { field: FIELD, maxBytes: 8 }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'image_too_large' &&
        error.statusCode === 413 &&
        !error.message.includes('private-token-value'),
    );
  }

  const encoded = injectedResolver({
    request: async () => imageResponse(png(1, 1), { 'content-encoding': 'gzip' }),
  });
  await assert.rejects(
    encoded.resolve(secretReference, { field: FIELD, maxBytes: 100_000 }),
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.code === 'download_failed' &&
      error.statusCode === 502,
  );
});

test('distinguishes cancellation, timeout, and upstream failures without unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const controller = new AbortController();
    const aborting = injectedResolver({
      request: async (request) => new Promise<ImageTransportResponse>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          setTimeout(() => reject(new Error('late transport stop')), 5);
        }, { once: true });
      }),
    });
    const aborted = aborting.resolve('https://images.example.test/secret.png', {
      field: FIELD,
      maxBytes: 100_000,
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(
      aborted,
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.name === 'AbortError' &&
        error.code === 'aborted' &&
        error.statusCode === 400 &&
        !error.message.includes('secret.png'),
    );

    // Slow DNS that rejects AFTER timeout must not trigger unhandledRejection.
    let rejectLateDns: ((error: Error) => void) | undefined;
    const slowDnsTimeout = injectedResolver(
      {
        lookup: async () => new Promise<readonly ResolvedImageAddress[]>((_resolve, reject) => {
          rejectLateDns = reject;
        }),
      },
      15,
    );
    await assert.rejects(
      slowDnsTimeout.resolve('https://images.example.test/secret.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504 &&
        !error.message.includes('secret.png'),
    );
    rejectLateDns?.(new Error('late dns error'));

    // Slow HTTP that rejects AFTER timeout must not trigger unhandledRejection.
    let rejectLateHttp: ((error: Error) => void) | undefined;
    const slowHttpTimeout = injectedResolver(
      {
        request: async () => new Promise<ImageTransportResponse>((_resolve, reject) => {
          rejectLateHttp = reject;
        }),
      },
      15,
    );
    await assert.rejects(
      slowHttpTimeout.resolve('https://images.example.test/secret.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'timeout' &&
        error.statusCode === 504 &&
        !error.message.includes('secret.png'),
    );
    rejectLateHttp?.(new Error('late socket error'));

    // Wait for late rejections to settle and verify zero unhandledRejections.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);

    const failing = injectedResolver({ request: async () => { throw new Error('socket secret'); } });
    await assert.rejects(
      failing.resolve('https://images.example.test/private-token.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'download_failed' &&
        error.statusCode === 502 &&
        !error.message.includes('socket secret') &&
        !error.message.includes('private-token'),
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('enforces default transport pinning, SNI servername, and ignores proxy env vars via agent: false', async () => {
  const capturedHttpsOptions: Array<https.RequestOptions> = [];
  const origHttpsRequest = https.request;
  const body = png(1, 1);
  let duplicateContentType = false;

  (https as unknown as { request: typeof https.request }).request = ((
    _url: unknown,
    options: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    capturedHttpsOptions.push(options);
    const fakeReq = new EventEmitter() as http.ClientRequest;
    fakeReq.setTimeout = (() => fakeReq) as unknown as http.ClientRequest['setTimeout'];
    fakeReq.destroy = (() => fakeReq) as unknown as http.ClientRequest['destroy'];
    fakeReq.end = (() => {
      queueMicrotask(() => {
        const fakeRes = new EventEmitter() as http.IncomingMessage;
        fakeRes.statusCode = 200;
        fakeRes.rawHeaders = duplicateContentType
          ? ['Content-Type', 'image/png', 'Content-Type', 'text/html', 'Content-Length', String(body.length)]
          : ['Content-Type', 'image/png', 'Content-Length', String(body.length)];
        fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
        callback(fakeRes);
        fakeRes.emit('data', body);
        fakeRes.emit('end');
      });
      return fakeReq;
    }) as unknown as http.ClientRequest['end'];
    return fakeReq;
  }) as unknown as typeof https.request;

  try {
    const resolver = new SafeImageInputResolver(
      { timeoutMs: 2_000 },
      { lookup: async () => [PUBLIC_ADDRESS] },
    );

    const byHost = await resolver.resolve('https://images.example.test/pic.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(byHost.dataUrl, dataUrl('image/png', body));

    const byIp = await resolver.resolve('https://93.184.216.34/pic.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(byIp.dataUrl, dataUrl('image/png', body));

    duplicateContentType = true;
    await assert.rejects(
      resolver.resolve('https://images.example.test/dup.png', {
        field: FIELD,
        maxBytes: 100_000,
      }),
      (error: unknown) =>
        error instanceof ImageInputError &&
        error.code === 'download_failed' &&
        error.statusCode === 502,
    );

    assert.equal(capturedHttpsOptions.length, 3);
    assert.equal(capturedHttpsOptions[0]?.agent, false);
    assert.equal(capturedHttpsOptions[0]?.rejectUnauthorized, true);
    assert.equal(capturedHttpsOptions[0]?.servername, 'images.example.test');
    assert.equal(capturedHttpsOptions[1]?.agent, false);
    assert.equal(capturedHttpsOptions[1]?.servername, undefined);

    const pinnedLookup = capturedHttpsOptions[0]?.lookup;
    assert.equal(typeof pinnedLookup, 'function');
    const resolvedIp = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      pinnedLookup?.('evil.example.test', { all: false }, (err, address, family) => {
        if (err) {
          reject(err);
        } else {
          resolve({ address: String(address), family: Number(family) });
        }
      });
    });
    assert.deepEqual(resolvedIp, PUBLIC_ADDRESS);
  } finally {
    (https as unknown as { request: typeof https.request }).request = origHttpsRequest;
  }

  // Prototype-colliding remote response header names must not mutate or collide on headers map.
  const origForProtoTest = https.request;
  (https as unknown as { request: typeof https.request }).request = ((
    _url: URL | string,
    _opts: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void,
  ) => {
    const fakeReq = new EventEmitter() as http.ClientRequest;
    fakeReq.setTimeout = (() => fakeReq) as unknown as http.ClientRequest['setTimeout'];
    fakeReq.destroy = (() => fakeReq) as unknown as http.ClientRequest['destroy'];
    fakeReq.end = (() => {
      queueMicrotask(() => {
        const fakeRes = new EventEmitter() as http.IncomingMessage;
        fakeRes.statusCode = 200;
        fakeRes.complete = true;
        fakeRes.rawHeaders = [
          '__proto__', 'polluted',
          '__proto__', 'polluted-2',
          'constructor', 'override',
          'toString', 'override',
          'Content-Type', 'image/png',
          'Content-Length', String(body.length),
        ];
        fakeRes.destroy = (() => fakeRes) as unknown as http.IncomingMessage['destroy'];
        callback(fakeRes);
        fakeRes.emit('data', body);
        fakeRes.emit('end');
      });
      return fakeReq;
    }) as unknown as http.ClientRequest['end'];
    return fakeReq;
  }) as unknown as typeof https.request;
  try {
    const resolver = new SafeImageInputResolver(
      { timeoutMs: 2_000 },
      { lookup: async () => [PUBLIC_ADDRESS] },
    );
    const resolved = await resolver.resolve('https://images.example.test/proto.png', {
      field: FIELD,
      maxBytes: 100_000,
    });
    assert.equal(resolved.dataUrl, dataUrl('image/png', body));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  } finally {
    (https as unknown as { request: typeof https.request }).request = origForProtoTest;
  }

  // Real Node.js child process proof that NODE_USE_ENV_PROXY=1 + HTTP_PROXY/HTTPS_PROXY
  // cannot bypass agent: false + pinnedLookup.
  let proxyHits = 0;
  const trapProxy = http.createServer((_req, res) => {
    proxyHits += 1;
    res.statusCode = 500;
    res.end('proxy hit');
  });
  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise<void>((resolve) => trapProxy.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  try {
    const trapAddr = trapProxy.address();
    const targetAddr = targetServer.address();
    assert.ok(trapAddr && typeof trapAddr !== 'string');
    assert.ok(targetAddr && typeof targetAddr !== 'string');

    const script = [
      "import http from 'node:http';",
      `const req = http.request('http://images.example.test:${targetAddr.port}/img.png', {`,
      '  agent: false,',
      '  lookup: (_h, opts, cb) => {',
      "    if (opts.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);",
      "    else cb(null, '127.0.0.1', 4);",
      '  },',
      '}, (res) => {',
      '  const chunks = [];',
      "  res.on('data', (c) => chunks.push(c));",
      "  res.on('end', () => process.stdout.write(String(Buffer.concat(chunks).length)));",
      '});',
      'req.end();',
    ].join('\n');

    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: `http://127.0.0.1:${trapAddr.port}`,
        HTTPS_PROXY: `http://127.0.0.1:${trapAddr.port}`,
      },
    });
    assert.equal(stdout, String(body.length));
    assert.equal(proxyHits, 0);
  } finally {
    await new Promise<void>((resolve) => trapProxy.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});

test('enforces remote fetch concurrency cap and aborts queued callers immediately', async () => {
  const body = png(1, 1);
  let active = 0;
  let maxActive = 0;
  const gates: Array<() => void> = [];
  const gateWaiters: Array<() => void> = [];
  const waitForGateCount = async (target: number): Promise<void> => {
    while (gates.length < target) {
      await new Promise<void>((resolve) => {
        gateWaiters.push(resolve);
      });
    }
  };

  const resolver = new SafeImageInputResolver(
    { timeoutMs: 2_000, maxConcurrentRemoteFetches: 2 },
    {
      lookup: async () => [PUBLIC_ADDRESS],
      request: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => {
          gates.push(resolve);
          while (gateWaiters.length > 0) {
            gateWaiters.shift()?.();
          }
        });
        active -= 1;
        return imageResponse(body);
      },
    },
  );

  const first = resolver.resolve('https://images.example.test/1.png', {
    field: FIELD,
    maxBytes: 100_000,
  });
  const second = resolver.resolve('https://images.example.test/2.png', {
    field: FIELD,
    maxBytes: 100_000,
  });

  // Wait until both permits are actively in-flight inside request().
  await waitForGateCount(2);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);

  // Queue a 3rd request that will be aborted while waiting on the semaphore,
  // and a 4th request that should proceed once a permit releases.
  const abortController = new AbortController();
  const thirdAborted = resolver.resolve('https://images.example.test/3.png', {
    field: FIELD,
    maxBytes: 100_000,
    signal: abortController.signal,
  });
  const fourth = resolver.resolve('https://images.example.test/4.png', {
    field: FIELD,
    maxBytes: 100_000,
  });

  abortController.abort();
  await assert.rejects(
    thirdAborted,
    (error: unknown) =>
      error instanceof ImageInputError &&
      error.name === 'AbortError' &&
      error.code === 'aborted' &&
      error.statusCode === 400,
  );
  assert.equal(maxActive, 2);

  // Release the first two requests; fourth should run without exceeding cap=2.
  gates.shift()?.();
  gates.shift()?.();
  await Promise.all([first, second]);
  await waitForGateCount(1);
  gates.shift()?.();
  const fourthResult = await fourth;

  assert.equal(fourthResult.dataUrl, dataUrl('image/png', body));
  assert.equal(maxActive, 2);
  assert.equal(active, 0);
});

test('fails fast on unsupported Content-Type or Content-Encoding before buffering response body', async () => {
  const cases = [
    {
      rawHeaders: ['Content-Type', 'text/html; charset=utf-8'],
      expectedCode: 'unsupported_media_type' as const,
    },
    {
      rawHeaders: ['Content-Type', 'image/png', 'Content-Encoding', 'gzip'],
      expectedCode: 'download_failed' as const,
    },
    {
      rawHeaders: ['Content-Type', 'image/png', 'Content-Type', 'text/html'],
      expectedCode: 'download_failed' as const,
    },
  ];

  for (const testCase of cases) {
    let responseDestroyed = false;
    let requestDestroyed = false;
    const origHttpsRequest = https.request;
    (https as unknown as { request: typeof https.request }).request = ((
      _url: URL | string,
      _opts: https.RequestOptions,
      callback: (res: http.IncomingMessage) => void,
    ) => {
      const fakeReq = new EventEmitter() as http.ClientRequest;
      fakeReq.setTimeout = (() => fakeReq) as unknown as http.ClientRequest['setTimeout'];
      fakeReq.destroy = (() => {
        requestDestroyed = true;
        return fakeReq;
      }) as unknown as http.ClientRequest['destroy'];
      fakeReq.end = (() => {
        queueMicrotask(() => {
          const fakeRes = new EventEmitter() as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.complete = false;
          fakeRes.rawHeaders = testCase.rawHeaders;
          fakeRes.destroy = (() => {
            responseDestroyed = true;
            return fakeRes;
          }) as unknown as http.IncomingMessage['destroy'];
          // Intentionally never emit 'data' or 'end': resolver must reject immediately on headers.
          callback(fakeRes);
        });
        return fakeReq;
      }) as unknown as http.ClientRequest['end'];
      return fakeReq;
    }) as unknown as typeof https.request;

    try {
      const resolver = new SafeImageInputResolver(
        { timeoutMs: 2_000 },
        { lookup: async () => [PUBLIC_ADDRESS] },
      );
      await assert.rejects(
        resolver.resolve('https://images.example.test/fail-fast.png', {
          field: FIELD,
          maxBytes: 100_000,
        }),
        (error: unknown) =>
          error instanceof ImageInputError &&
          error.code === testCase.expectedCode &&
          error.statusCode === 502,
      );
      assert.equal(responseDestroyed, true);
      assert.equal(requestDestroyed, true);
    } finally {
      (https as unknown as { request: typeof https.request }).request = origHttpsRequest;
    }
  }
});

function injectedResolver(
  overrides: Partial<ImageInputResolverDependencies>,
  timeoutMs = 1_000,
): SafeImageInputResolver {
  return new SafeImageInputResolver(
    { timeoutMs },
    {
      lookup: async () => [PUBLIC_ADDRESS],
      request: async () => imageResponse(png(1, 1)),
      ...overrides,
    },
  );
}

function imageResponse(
  body: Buffer,
  headers: Record<string, string | string[] | undefined> = {},
): ImageTransportResponse {
  return {
    body,
    headers: {
      'content-length': String(body.length),
      'content-type': 'image/png',
      ...headers,
    },
    statusCode: 200,
  };
}

function dataUrl(mimeType: string, bytes: Buffer): string {
  return 'data:' + mimeType + ';base64,' + bytes.toString('base64');
}

function png(
  width: number,
  height: number,
  pixelData = Buffer.alloc(0),
  interlace: 0 | 1 = 0,
): Buffer {
  const header = pngHeader(width, height, { interlace });
  const dimensionsAreWithinResolverLimit =
    width >= 1 &&
    height >= 1 &&
    width <= 8_192 &&
    height <= 8_192 &&
    width * height <= 20_000_000;
  const imageData = dimensionsAreWithinResolverLimit
    ? deflateSync(pngScanlines(width, height, 32, interlace, pixelData))
    : deflateSync(Buffer.from([0, 0, 0, 0, 0]));
  return pngFile(header, [['IDAT', imageData]]);
}

interface PngHeaderOptions {
  bitDepth?: number;
  colorType?: number;
  compression?: number;
  filter?: number;
  interlace?: number;
}

function pngHeader(
  width: number,
  height: number,
  options: PngHeaderOptions = {},
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = options.bitDepth ?? 8;
  header[9] = options.colorType ?? 6;
  header[10] = options.compression ?? 0;
  header[11] = options.filter ?? 0;
  header[12] = options.interlace ?? 0;
  return header;
}

function pngFile(
  header: Buffer,
  chunks: ReadonlyArray<readonly [type: string, data: Buffer]>,
): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    ...chunks.map(([type, data]) => pngChunk(type, data)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function animatedPng(): Buffer {
  const still = png(1, 1);
  const endOffset = still.length - 12;
  const animationControl = Buffer.alloc(8);
  animationControl.writeUInt32BE(2, 0);
  animationControl.writeUInt32BE(0, 4);
  return Buffer.concat([
    still.subarray(0, endOffset),
    pngChunk('acTL', animationControl),
    still.subarray(endOffset),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(testCrc32(chunk, 4, 8 + data.length), 8 + data.length);
  return chunk;
}

function pngScanlines(
  width: number,
  height: number,
  bitsPerPixel: number,
  interlace: 0 | 1,
  pixelData = Buffer.alloc(0),
): Buffer {
  const passes = interlace === 0
    ? [{ columns: width, rows: height }]
    : [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ].map(([startX = 0, startY = 0, stepX = 1, stepY = 1]) => ({
        columns: width <= startX ? 0 : Math.ceil((width - startX) / stepX),
        rows: height <= startY ? 0 : Math.ceil((height - startY) / stepY),
      }));
  const layouts = passes
    .filter((pass) => pass.columns > 0 && pass.rows > 0)
    .map((pass) => ({
      rowBytes: Math.ceil((pass.columns * bitsPerPixel) / 8),
      rows: pass.rows,
    }));
  const size = layouts.reduce((total, pass) => total + pass.rows * (1 + pass.rowBytes), 0);
  const raw = Buffer.alloc(size);
  let outputOffset = 0;
  let pixelOffset = 0;
  for (const pass of layouts) {
    for (let row = 0; row < pass.rows; row += 1) {
      raw[outputOffset] = 0;
      outputOffset += 1;
      const copied = Math.min(pass.rowBytes, Math.max(0, pixelData.length - pixelOffset));
      if (copied > 0) {
        pixelData.copy(raw, outputOffset, pixelOffset, pixelOffset + copied);
        pixelOffset += copied;
      }
      outputOffset += pass.rowBytes;
    }
  }
  return raw;
}

function testCrc32(bytes: Buffer, start: number, end: number): number {
  let value = 0xffffffff;
  for (let offset = start; offset < end; offset += 1) {
    value ^= bytes[offset] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}

function jpegFrameSegment(
  marker: number,
  width: number,
  height: number,
  numComponents: number,
  segmentLength = 8 + 3 * numComponents,
): Buffer {
  const frame = Buffer.alloc(2 + segmentLength);
  frame[0] = 0xff;
  frame[1] = marker;
  frame.writeUInt16BE(segmentLength, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame[9] = numComponents;
  for (let component = 0; component < numComponents; component += 1) {
    const base = 10 + component * 3;
    if (base + 2 < frame.length) {
      frame[base] = component + 1;
      frame[base + 1] = 0x11;
      frame[base + 2] = 0;
    }
  }
  return frame;
}

function jpeg(width: number, height: number): Buffer {
  const scan = Buffer.from([0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegFrameSegment(0xc0, width, height, 1),
    Buffer.from([0xff, 0xda]),
    scan,
    Buffer.from([0x00, 0xff, 0xd9]),
  ]);
}

function webp(width: number, height: number): Buffer {
  const bits = (width - 1) | ((height - 1) << 14);
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(bits >>> 0, 1);
  return riff([webpChunk('VP8L', payload)]);
}

function animatedWebp(): Buffer {
  const extended = Buffer.alloc(10);
  extended[0] = 0x02;
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  return riff([webpChunk('VP8X', extended), webpChunk('VP8L', payload)]);
}

function webpChunk(type: string, payload: Buffer): Buffer {
  const chunk = Buffer.alloc(8 + payload.length + (payload.length % 2));
  chunk.write(type, 0, 4, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function gif(): Buffer {
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
}

function animatedGif(): Buffer {
  const still = gif();
  const imageStart = still.indexOf(0x2c);
  const trailer = still.lastIndexOf(0x3b);
  assert.ok(imageStart >= 0 && trailer > imageStart);
  const frame = still.subarray(imageStart, trailer);
  return Buffer.concat([still.subarray(0, trailer), frame, Buffer.from([0x3b])]);
}

function detectFixtureMime(bytes: Buffer): string {
  if (bytes.subarray(0, 4).toString('hex') === '89504e47') {
    return 'image/png';
  }
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF') {
    return 'image/webp';
  }
  return 'image/gif';
}
