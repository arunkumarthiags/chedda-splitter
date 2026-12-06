import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Response } from "express";
import type postgres from "postgres";
import { streamCsv, streamJson } from "../server/streamLedger.ts";
import type { ExportRow } from "../server/ledgerReads.ts";

class Sink extends EventEmitter {
  destroyed = false;
  headersSent = false;
  stalled = false;
  statusCode = 200;
  body = "";
  type() { return this; }
  set() { return this; }
  status(code: number) { this.statusCode = code; return this; }
  json(body: object) { this.end(JSON.stringify(body)); }
  write(text: string) { this.headersSent = true; this.body += text; return !this.stalled; }
  end(text: string) { this.headersSent = true; this.body += text; }
  destroy() { this.destroyed = true; this.emit("close"); }
  asResponse() { return this as unknown as Response; }
}

function fixture<T extends postgres.Row>(pages: T[][]) {
  const state = { read: 0, closed: false, canceled: false };
  const query = {
    async *cursor(batch: number) {
      assert.ok(batch > 0 && batch <= 100);
      try {
        for (const page of pages) { state.read++; yield page; }
      } finally {
        state.closed = true;
      }
    },
    cancel() { state.canceled = true; },
  };
  return { state, query: query as unknown as postgres.PendingQuery<T[]> };
}

test("a slow reader stops additional batches until drain; all rows remain valid JSON", async () => {
  const sink = new Sink();
  sink.stalled = true;
  const { query, state } = fixture([[{ id: 1 }], [{ id: 2 }]]);
  const reading = streamJson(sink.asResponse(), query);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.read, 1);
  assert.equal(state.closed, false);
  sink.stalled = false;
  sink.emit("drain");
  await reading;
  assert.deepEqual(JSON.parse(sink.body), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(state, { read: 2, closed: true, canceled: false });
});

test("a disconnected reader closes its cursor and releases the concurrent export slot", async () => {
  const row: ExportRow = {
    type: "expense", createdAt: "2026-01-01", amount: 1, description: "Test", category: "food", paidBy: "Peer", notes: null,
  };
  const slow = new Sink();
  slow.stalled = true;
  const { query, state } = fixture([[row], [row]]);
  const first = streamCsv(slow.asResponse(), 1, "group.csv", query);
  await new Promise(resolve => setImmediate(resolve));
  const second = new Sink();
  const skipped = fixture<ExportRow>([]);
  await streamCsv(second.asResponse(), 1, "group.csv", skipped.query);
  assert.equal(second.statusCode, 429);
  assert.equal(skipped.state.read, 0);
  slow.destroy();
  await first;
  assert.deepEqual(state, { read: 1, closed: true, canceled: true });
  const retry = new Sink();
  await streamCsv(retry.asResponse(), 1, "group.csv", fixture<ExportRow>([]).query);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body, "Type,Date,Description,Category,Amount,PaidBy,Notes");
});
