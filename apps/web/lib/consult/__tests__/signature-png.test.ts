import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isSignaturePng } from "../signature-png";

const MB = 1024 * 1024;

function chunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, "latin1");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(
    crc32(bytes.subarray(4, data.length + 8)),
    data.length + 8,
  );
  return bytes;
}

/** An 8-bit header with transparency, as a browser canvas writes it. */
function header(width: number, height: number, colorType = 6): Buffer {
  const data = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, colorType, 0, 0, 0]);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  return chunk("IHDR", data);
}

const png = (...chunks: Buffer[]) =>
  Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    ...chunks,
    chunk("IEND", Buffer.alloc(0)),
  ]);
const packedImage = (width: number, height: number) =>
  deflateSync(Buffer.alloc(height * (width * 4 + 1)));
const profile = (packed: Buffer) =>
  chunk("iCCP", Buffer.concat([Buffer.from("sRGB\0\0", "latin1"), packed]));

const image = packedImage(300, 100);
const bomb = deflateSync(Buffer.alloc(40 * MB), { level: 9 });

describe("isSignaturePng", () => {
  it("accepts what a browser canvas produces", () => {
    expect(isSignaturePng(png(header(300, 100), chunk("IDAT", image)))).toBe(
      true,
    );
    // Image data in parts, next to a color profile and other small extras.
    expect(
      isSignaturePng(
        png(
          header(300, 100),
          profile(deflateSync(Buffer.alloc(3_000))),
          chunk("pHYs", Buffer.from([0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1])),
          chunk("IDAT", image.subarray(0, 20)),
          chunk("IDAT", image.subarray(20)),
        ),
      ),
    ).toBe(true);
    expect(
      isSignaturePng(
        png(header(2_000, 1_000), chunk("IDAT", packedImage(2_000, 1_000))),
      ),
    ).toBe(true);
  });

  it("refuses a small file that unpacks to far more than its image", () => {
    const files = {
      "image data": png(header(300, 100), chunk("IDAT", bomb)),
      "data behind the image": png(
        header(300, 100),
        chunk("IDAT", Buffer.concat([image, bomb])),
      ),
      "color profile": png(
        header(300, 100),
        profile(bomb),
        chunk("IDAT", image),
      ),
      "many color profiles": png(
        header(300, 100),
        ...Array.from({ length: 50 }, () =>
          profile(deflateSync(Buffer.alloc(900_000))),
        ),
        chunk("IDAT", image),
      ),
    };
    for (const [name, file] of Object.entries(files)) {
      expect(file.length, name).toBeLessThan(500_000);
      expect(isSignaturePng(file), name).toBe(false);
    }
  });

  it("limits the colors an image may bring along", () => {
    const withPalette = (colors: number, opacities: Buffer[]) =>
      png(
        header(1, 1, 3),
        chunk("PLTE", Buffer.alloc(colors * 3)),
        ...opacities.map((data) => chunk("tRNS", data)),
        chunk("IDAT", deflateSync(Buffer.alloc(2))),
      );
    expect(isSignaturePng(withPalette(256, [Buffer.alloc(256)]))).toBe(true);
    // The renderer adds an opacity to every color, for each part it finds.
    const none = Array.from({ length: 2_500 }, () => Buffer.alloc(0));
    expect(isSignaturePng(withPalette(256, none))).toBe(false);
    expect(isSignaturePng(withPalette(40_000, [Buffer.alloc(1)]))).toBe(false);
    expect(isSignaturePng(withPalette(256, [Buffer.alloc(40_000)]))).toBe(
      false,
    );
  });

  it("refuses an image that is too large, also in a second header", () => {
    const large = chunk("IDAT", packedImage(3_000, 3_000));
    expect(isSignaturePng(png(header(3_000, 3_000), large))).toBe(false);
    expect(
      isSignaturePng(png(header(300, 100), header(3_000, 3_000), large)),
    ).toBe(false);
    expect(isSignaturePng(png(header(0, 100), chunk("IDAT", image)))).toBe(
      false,
    );
  });

  it("refuses damaged and incomplete files", () => {
    const valid = png(header(300, 100), chunk("IDAT", image));
    const wrongChecksum = Buffer.from(valid);
    wrongChecksum[60] = wrongChecksum[60]! ^ 0xff;
    for (const file of [
      Buffer.alloc(0),
      Buffer.from("not a png"),
      valid.subarray(0, 40),
      valid.subarray(0, valid.length - 12),
      png(header(300, 100)),
      png(chunk("IDAT", image)),
      wrongChecksum,
      Buffer.concat([valid, Buffer.alloc(500_000)]),
    ]) {
      expect(isSignaturePng(file)).toBe(false);
    }
  });
});
