import { databasePoolSize } from "@openpims/db/connection-policy";

/** A file is in memory until it is stored, a few copies of it at times. */
const MAX_IN_MEMORY = 10;

/**
 * Lets only some run at once in one server process, and the others wait for
 * their turn. A phone sends every chosen photo at once, so each sender has a
 * lower limit of its own.
 */
function takeTurns(limits: () => { atOnce: number; perSender: number }) {
  const waiting: { sender: string; start: () => void }[] = [];
  const running = new Map<string, number>();
  let total = 0;

  function mayStart(sender: string): boolean {
    const { atOnce, perSender } = limits();
    return total < atOnce && (running.get(sender) ?? 0) < perSender;
  }

  function count(sender: string, change: 1 | -1): void {
    total += change;
    const left = (running.get(sender) ?? 0) + change;
    if (left > 0) running.set(sender, left);
    else running.delete(sender);
  }

  return async function withTurn<T>(
    sender: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (mayStart(sender)) {
      count(sender, 1);
    } else {
      await new Promise<void>((start) => waiting.push({ sender, start }));
    }
    try {
      return await run();
    } finally {
      count(sender, -1);
      const next = waiting.findIndex((upload) => mayStart(upload.sender));
      if (next >= 0) {
        const [upload] = waiting.splice(next, 1);
        count(upload!.sender, 1);
        upload!.start();
      }
    }
  };
}

/**
 * From the first byte of a file until it is stored. Two phones that go quiet
 * halfway leave turns for everyone else.
 */
export const withUploadSlot = takeTurns(() => ({
  atOnce: MAX_IN_MEMORY,
  perSender: 4,
}));

/**
 * While a file is stored. That holds a database connection until storage has
 * the file, so two in five connections stay free for everything else. Take it
 * only once the whole file is here: a slow phone uses no connection, and must
 * not keep others from storing theirs.
 */
export const withStoringSlot = takeTurns(() => {
  const share = Math.max(1, Math.floor((databasePoolSize() * 3) / 5));
  const atOnce = Math.min(MAX_IN_MEMORY, share);
  return { atOnce, perSender: Math.ceil(atOnce / 2) };
});
