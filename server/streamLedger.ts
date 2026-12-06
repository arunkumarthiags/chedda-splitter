import { once } from "node:events";
import type { Response } from "express";
import type postgres from "postgres";
import { quoteCsvText } from "./csv";
import type { ExportRow } from "./ledgerReads";

// The complete legacy JSON/CSV formats remain available. A Postgres cursor holds
// one consistent snapshot and brings at most this many parent rows into Node.
const batchSize = 64;

export async function streamLedger<T extends postgres.Row>(
  res: Response, query: postgres.PendingQuery<T[]>, format: {
    type: string;
    prefix: string;
    separator: string;
    suffix: string;
    row: (item: T) => string;
  },
) {
  if (res.destroyed) return;
  const controller = new AbortController();
  const stop = () => { controller.abort(); };
  const timeout = setTimeout(stop, 120_000);
  timeout.unref();
  res.once("close", stop);
  const cancelQuery = () => query.cancel();
  controller.signal.addEventListener("abort", cancelQuery, { once: true });

  async function write(text: string) {
    controller.signal.throwIfAborted();
    if (!res.write(text)) await once(res, "drain", { signal: controller.signal });
  }

  let first = true;
  try {
    res.type(format.type);
    for await (const batch of query.cursor(batchSize)) {
      for (const item of batch) {
        const prefix = first ? format.prefix : format.separator;
        await write(prefix + format.row(item));
        first = false;
      }
    }
    controller.signal.throwIfAborted();
    res.end((first ? format.prefix : "") + format.suffix);
  } catch (error) {
    if (res.headersSent || controller.signal.aborted) {
      res.destroy();
    } else {
      throw error;
    }
  } finally {
    clearTimeout(timeout);
    res.off("close", stop);
    controller.signal.removeEventListener("abort", cancelQuery);
  }
}

export function streamJson<T extends postgres.Row>(res: Response, query: postgres.PendingQuery<T[]>) {
  return streamLedger(res, query, {
    type: "json", prefix: "[", separator: ",", suffix: "]", row: row => JSON.stringify(row),
  });
}

const exporting = new Set<number>();

export async function streamCsv(res: Response, userId: number, filename: string, query: postgres.PendingQuery<ExportRow[]>) {
  if (exporting.has(userId) || exporting.size >= 3) {
    res.set("Retry-After", "5").status(429).json({ message: "An export is in progress. Try again shortly." });
    return;
  }
  exporting.add(userId);
  try {
    res.set("Content-Disposition", `attachment; filename="${filename}"`);
    // Include a newline before each row; the header is still returned for an empty group.
    await streamLedger(res, query, {
      type: "text/csv", prefix: "Type,Date,Description,Category,Amount,PaidBy,Notes", separator: "", suffix: "",
      row: item => "\n" + [
        item.type, quoteCsvText(new Date(item.createdAt).toLocaleDateString()), quoteCsvText(item.description),
        item.type === "expense" ? quoteCsvText(item.category) : "", item.amount.toFixed(2),
        quoteCsvText(item.paidBy), quoteCsvText(item.notes ?? ""),
      ].join(","),
    });
  } finally {
    exporting.delete(userId);
  }
}
