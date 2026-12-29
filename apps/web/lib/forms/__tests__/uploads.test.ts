import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteFile: vi.fn(async (_key: string) => undefined),
}));

vi.mock("@/lib/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/s3")>()),
  deleteFile: mocks.deleteFile,
}));

const { purgeAbandonedFormUploads } = await import("@/lib/forms/uploads");

function database(count: number) {
  const rows = Array.from({ length: count }, (_, index) => ({
    id: `upload-${index}`,
    storageKey: `clinic/form-uploads/upload-${index}`,
  }));
  const where = vi.fn(async () => undefined);
  const select = {
    from: () => select,
    where: () => select,
    orderBy: () => select,
    limit: async (limit: number) => rows.slice(0, limit),
  };
  return {
    deleteRows: where,
    db: { select: () => select, delete: () => ({ where }) } as never,
  };
}

describe("abandoned form uploads", () => {
  beforeEach(() => vi.clearAllMocks());

  it("deletes a full batch and says when there is more", async () => {
    const { db, deleteRows } = database(700);
    await expect(purgeAbandonedFormUploads(db)).resolves.toEqual({
      deleted: 500,
      more: true,
    });
    expect(mocks.deleteFile).toHaveBeenCalledTimes(500);
    expect(deleteRows).toHaveBeenCalledTimes(1);
  });

  it("keeps the record of a file storage could not delete", async () => {
    mocks.deleteFile.mockImplementation(async (key) => {
      if (key.endsWith("upload-1")) throw new Error("Storage unavailable");
    });
    const { db } = database(3);
    await expect(purgeAbandonedFormUploads(db)).resolves.toEqual({
      deleted: 2,
      more: false,
    });
  });

  it("stops asking for more while storage deletes nothing", async () => {
    mocks.deleteFile.mockRejectedValue(new Error("Storage unavailable"));
    const { db, deleteRows } = database(700);
    await expect(purgeAbandonedFormUploads(db)).resolves.toEqual({
      deleted: 0,
      more: false,
    });
    expect(deleteRows).not.toHaveBeenCalled();
  });
});
