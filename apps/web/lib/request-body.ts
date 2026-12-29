/** "incomplete": the sender hung up or went quiet before the end. */
type RefusedBody = { ok: false; reason: "too_large" | "incomplete" };

export type ReadRequestBytesResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer> }
  | RefusedBody;

export type ReadRequestTextResult = { ok: true; text: string } | RefusedBody;

/** A sender that goes quiet for this long is treated like one that hung up. */
export const REQUEST_BODY_SILENCE_MS = 30_000;

/** The next piece, or null when the rest is not going to arrive. */
async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>
) {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read().catch(() => null),
      new Promise<null>((resolve) => {
        quiet = setTimeout(() => {
          resolve(null);
          reader.cancel().catch(() => undefined);
        }, REQUEST_BODY_SILENCE_MS);
      }),
    ]);
  } finally {
    clearTimeout(quiet);
  }
}

export async function readRequestBytesWithLimit(
  request: Request,
  maxBytes: number
): Promise<ReadRequestBytesResult> {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array() };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;

  while (true) {
    const chunk = await nextChunk(reader);
    if (!chunk) return { ok: false, reason: "incomplete" };
    if (chunk.done) break;

    bytes += chunk.value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: "too_large" };
    }

    chunks.push(chunk.value);
  }

  if (chunks.length === 1) {
    return { ok: true, bytes: chunks[0]! };
  }

  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, bytes: body };
}

export async function readRequestTextWithLimit(
  request: Request,
  maxBytes: number
): Promise<ReadRequestTextResult> {
  const body = await readRequestBytesWithLimit(request, maxBytes);
  if (!body.ok) return body;

  return { ok: true, text: new TextDecoder().decode(body.bytes) };
}

/** The fields and files of a multipart body, or null when it is damaged. */
export async function parseFormBody(
  request: Request,
  bytes: Uint8Array<ArrayBuffer>
): Promise<FormData | null> {
  const contentType = request.headers.get("content-type") ?? "";
  try {
    return await new Response(bytes, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return null;
  }
}
