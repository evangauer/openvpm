import { inflateSync } from "node:zlib";
import { consentSignaturePngDecodes } from "@/lib/consult/consent-pdf";

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_FILE_BYTES = 500_000;
const MAX_DIMENSION = 2_048;
const MAX_PIXELS = 2_000_000;
/** At most 8 bytes for a pixel, plus one for each row of an interlaced image. */
const MAX_IMAGE_BYTES = MAX_PIXELS * 8 + MAX_DIMENSION * 2;
/** A browser adds a color profile of a few kilobytes at most. */
const MAX_PROFILE_BYTES = 1_000_000;
/** An image has at most 256 colors to choose from, each with its opacity. */
const MAX_PALETTE_BYTES: Record<string, number> = { PLTE: 256 * 3, tRNS: 256 };

function sizeAllowed(header: Buffer): boolean {
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  return (
    header.length === 13 &&
    width > 0 &&
    height > 0 &&
    width <= MAX_DIMENSION &&
    height <= MAX_DIMENSION &&
    width * height <= MAX_PIXELS
  );
}

/** Throws when the data is damaged or unpacks to more than `limit` bytes. */
function unpacksWithin(limit: number, packed: Buffer): boolean {
  const { engine } = inflateSync(packed, {
    maxOutputLength: limit,
    info: true,
  }) as unknown as { engine: { bytesWritten: number } };
  // The PDF renderer would go on with anything hidden behind the image.
  return engine.bytesWritten === packed.length;
}

/**
 * Whether this is a signature the consent PDF can show.
 *
 * A tiny file can claim a huge image or unpack to gigabytes, and the renderer
 * sets no limit. So the size is checked in the one header an image may have,
 * every other part but the image itself may appear once, and everything
 * compressed is unpacked within bounds before the renderer gets to see it.
 */
export function isSignaturePng(bytes: Buffer): boolean {
  if (
    bytes.length > MAX_FILE_BYTES ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
  ) {
    return false;
  }
  try {
    const image: Buffer[] = [];
    const seen = new Set<string>();
    let type = "";
    for (let start = 8; type !== "IEND"; ) {
      const length = bytes.readUInt32BE(start);
      type = bytes.toString("latin1", start + 4, start + 8);
      const data = bytes.subarray(start + 8, start + 8 + length);
      if (data.length !== length) return false;
      if ((type === "IHDR") !== (start === 8)) return false;
      if (type === "IHDR" && !sizeAllowed(data)) return false;
      if (type === "IDAT") image.push(data);
      else if (seen.has(type)) return false;
      if (length > (MAX_PALETTE_BYTES[type] ?? MAX_FILE_BYTES)) return false;
      // A name, a zero byte and the method come before the packed profile.
      if (
        type === "iCCP" &&
        !unpacksWithin(MAX_PROFILE_BYTES, data.subarray(data.indexOf(0) + 2))
      ) {
        return false;
      }
      seen.add(type);
      start += length + 12;
    }
    if (!unpacksWithin(MAX_IMAGE_BYTES, Buffer.concat(image))) return false;
  } catch {
    return false;
  }
  return consentSignaturePngDecodes(
    `data:image/png;base64,${bytes.toString("base64")}`,
  );
}
