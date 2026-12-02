import { FORM_UPLOAD_MAX_BYTES } from "./schema";
import { readRequestBytesWithLimit } from "@/lib/request-body";

/** Room for the multipart envelope around one file. */
export const FORM_UPLOAD_REQUEST_MAX_BYTES = FORM_UPLOAD_MAX_BYTES + 64 * 1024;

/** The one file (and other fields) of a multipart upload, read within the size limit. */
export async function readFormUploadRequest(
  req: Request,
): Promise<
  | { ok: true; file: { name: string; mimeType: string; bytes: Buffer }; fields: FormData }
  | { ok: false; status: number; error: string }
> {
  const length = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > FORM_UPLOAD_REQUEST_MAX_BYTES)
    return { ok: false, status: 413, error: "Files can be up to 4 MB. Try a smaller photo or a shorter PDF." };
  const body = await readRequestBytesWithLimit(req, FORM_UPLOAD_REQUEST_MAX_BYTES);
  if (!body.ok)
    return { ok: false, status: 413, error: "Files can be up to 4 MB. Try a smaller photo or a shorter PDF." };
  let fields: FormData;
  try {
    const copy = new ArrayBuffer(body.bytes.byteLength);
    new Uint8Array(copy).set(body.bytes);
    fields = await new Request(req.url, { method: "POST", headers: req.headers, body: copy }).formData();
  } catch {
    return { ok: false, status: 400, error: "That upload didn't arrive whole. Try again." };
  }
  const file = fields.get("file");
  if (!(file instanceof File)) return { ok: false, status: 400, error: "Choose a file to attach." };
  return {
    ok: true,
    file: { name: file.name, mimeType: file.type, bytes: Buffer.from(await file.arrayBuffer()) },
    fields,
  };
}
