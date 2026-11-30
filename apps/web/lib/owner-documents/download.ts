import { and, eq, isNull } from "drizzle-orm";
import {
  files,
  fileObjectReplicas,
  type ownerDocumentShares,
} from "@openpims/db";
import type { Database } from "@openpims/db/client";
import {
  FILE_REPLICA_TARGET,
  normalizeS3VersionId,
  readPrimaryObject,
  readReplicaObject,
} from "@/lib/s3";
import { checksumSha256Hex } from "@/lib/file-replication";
import { UPLOAD_FILE_MAX_BYTES } from "@/lib/upload-limits";

/** Immutable content evidence survives a verified byte-identical storage repair. */
export async function readSharedFile(
  db: Database,
  share: typeof ownerDocumentShares.$inferSelect,
): Promise<Uint8Array | null> {
  if (
    share.kind !== "document" ||
    !share.fileId ||
    !share.fileKey ||
    !share.fileChecksum ||
    !share.fileSizeBytes ||
    share.fileSizeBytes > UPLOAD_FILE_MAX_BYTES
  )
    return null;
  const [metadata] = await db
    .select({ file: files, replica: fileObjectReplicas })
    .from(files)
    .leftJoin(
      fileObjectReplicas,
      and(
        eq(fileObjectReplicas.fileId, files.id),
        eq(fileObjectReplicas.practiceId, share.practiceId),
        eq(fileObjectReplicas.replicaTarget, FILE_REPLICA_TARGET),
        isNull(fileObjectReplicas.deletedAt),
      ),
    )
    .where(
      and(
        eq(files.id, share.fileId),
        eq(files.practiceId, share.practiceId),
        eq(files.patientId, share.patientId),
        isNull(files.deletedAt),
      ),
    )
    .limit(1);
  if (
    !metadata ||
    !["available", "missing", "corrupt"].includes(
      metadata.file.storageStatus,
    ) ||
    metadata.file.fileKey !== share.fileKey ||
    metadata.file.checksumSha256 !== share.fileChecksum ||
    metadata.file.fileSizeBytes !== share.fileSizeBytes
  )
    return null;
  const valid = (
    object: Awaited<ReturnType<typeof readPrimaryObject>>,
    version: string | null,
  ) =>
    object.status === "available" &&
    object.body.byteLength === share.fileSizeBytes &&
    checksumSha256Hex(object.body) === share.fileChecksum &&
    (!version ||
      normalizeS3VersionId(object.versionId) === normalizeS3VersionId(version));
  const primary = await readPrimaryObject(share.fileKey, {
    maxBytes: UPLOAD_FILE_MAX_BYTES,
    ...(share.fileVersionId ? { versionId: share.fileVersionId } : {}),
  });
  if (valid(primary, share.fileVersionId) && primary.status === "available")
    return primary.body;
  const replica = metadata.replica;
  const version = normalizeS3VersionId(replica?.objectVersionId);
  if (
    replica &&
    replica.status === "available" &&
    version &&
    replica.checksumSha256 === share.fileChecksum &&
    replica.fileSizeBytes === share.fileSizeBytes
  ) {
    const object = await readReplicaObject(replica.objectKey, {
      versionId: version,
      maxBytes: UPLOAD_FILE_MAX_BYTES,
    });
    if (valid(object, version) && object.status === "available")
      return object.body;
  }
  // Repair may create a new object version for the same verified bytes. Keep the
  // publication's original pin unchanged and verify the repaired bytes again.
  const repairedVersion = normalizeS3VersionId(metadata.file.objectVersionId);
  if (
    metadata.file.storageStatus === "available" &&
    repairedVersion &&
    repairedVersion !== normalizeS3VersionId(share.fileVersionId)
  ) {
    const repaired = await readPrimaryObject(share.fileKey, {
      versionId: repairedVersion,
      maxBytes: UPLOAD_FILE_MAX_BYTES,
    });
    if (valid(repaired, repairedVersion) && repaired.status === "available")
      return repaired.body;
  }
  return null;
}
