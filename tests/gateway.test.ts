/**
 * The gateway on its own: normalization of recorded venue messages, batching and backpressure, reconnection
 * against a real (local) WebSocket server that drops the connection, and log redaction.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { readFileSync } from "node:fs";
import { parseCoinbase, productToInstrument } from "../gateway/adapters/coinbase.js";
import { parseKraken } from "../gateway/adapters/kraken.js";
import { parseAlpaca, positionSymbol } from "../gateway/adapters/alpaca.js";
import { IngestSink } from "../gateway/sink.js";
import { ResilientSocket } from "../gateway/socket.js";
import type { IngestEvent } from "../gateway/adapter.js";
import { sleep } from "./helpers.js";
import { setLogWriter } from "../gateway/log.js";

setLogWriter(() => {}); // keep the reporter's output clean

const recorded = JSON.parse(readFileSync(new URL("./fixtures/ws-messages.json", import.meta.url), "utf8"));

test("Coinbase messages normalize to quotes and trades with venue time, sequence, trade id and the raw message", () => {
  const [ticker, lastMatch, match, heartbeat] = recorded.coinbase as string[];
  const q = parseCoinbase(ticker, 1_000).events[0];
  assert.equal(q.kind, "quote");
  assert.equal(q.instrumentKey, "coinbase:BTC-USD");
  assert.deepEqual(q.quote, { bid: 49204.35, ask: 49204.36, bidSize: 0.04350044, askSize: 0.82342415, last: 49204.35 });
  assert.equal(q.eventTime, Date.parse("2026-12-27T05:52:30.628355Z"));
  assert.equal(q.sequence, 142754854789);
  assert.equal(q.contiguous, false, "Coinbase sequences span channels: a jump is not a gap");
  assert.equal(q.raw, ticker);
  const t = parseCoinbase(match, 1_000).events[0];
  assert.equal(t.providerEventId, "1202956223");
  assert.deepEqual(t.trade, { price: 49204.35, size: 0.00000004, side: "sell" }, "Coinbase reports the maker side: the taker sold");
  assert.equal(parseCoinbase(lastMatch, 1).events[0].sequence, undefined, "last_match repeats a sequence: not used for dedupe");
  assert.deepEqual(parseCoinbase(heartbeat, 1), { events: [], heartbeat: { productId: "BTC-USD", lastTradeId: 1202956225 } });
});

test("Kraken v2 messages normalize; heartbeats and status carry no market events", () => {
  const [ticker, trade, heartbeat, status] = recorded.kraken as string[];
  const [q] = parseKraken(ticker, 5);
  assert.equal(q.instrumentKey, "kraken:BTC/USD");
  assert.deepEqual(q.quote, { bid: 49201.8, ask: 49201.9, bidSize: 0.1544401, askSize: 0.08769195, last: 49201.9 });
  const [t] = parseKraken(trade, 5);
  assert.equal(t.providerEventId, "123655366");
  assert.equal(t.trade!.side, "buy");
  assert.deepEqual(parseKraken(heartbeat, 5), []);
  assert.deepEqual(parseKraken(status, 5), []);
});

test("Alpaca stream messages and position symbols normalize", () => {
  const events = parseAlpaca(JSON.stringify([{ T: "q", S: "AAPL", bp: 190.1, bs: 3, ap: 190.12, as: 2, t: "2026-12-28T15:00:00.123456789Z" }, { T: "t", S: "BTC/USD", p: 49_000, s: 0.01, t: "2026-12-28T15:00:01Z", i: 77 }, { T: "success", msg: "authenticated" }]), 9);
  assert.equal(events.length, 2);
  assert.equal(events[0].instrumentKey, "alpaca:AAPL");
  assert.equal(events[1].providerEventId, "77");
  assert.equal(positionSymbol({ symbol: "BTCUSD", asset_class: "crypto" }), "BTC/USD");
  assert.equal(positionSymbol({ symbol: "AAPL", asset_class: "us_equity" }), "AAPL");
});

test("Coinbase product metadata keeps the venue's precision and status", () => {
  const p = JSON.parse(readFileSync(new URL("./fixtures/coinbase-btc-usd-1m.json", import.meta.url), "utf8")).product;
  const i = productToInstrument(p);
  assert.equal(i.priceIncrement, 0.01);
  assert.equal(i.sizeIncrement, 1e-8);
  assert.equal(i.minNotional, 1);
  assert.equal(i.status, "online");
  assert.equal(productToInstrument({ ...p, trading_disabled: true }).status, "halted");
});

const q = (k: string, t: number): IngestEvent => ({ kind: "quote", provider: "x", instrumentKey: k, stream: "s", eventTime: t, receivedAt: t, quote: { bid: 1, ask: 2 }, raw: "" });
const tr = (k: string, t: number): IngestEvent => ({ kind: "trade", provider: "x", instrumentKey: k, stream: "s", eventTime: t, receivedAt: t, trade: { price: 1, size: 1 }, raw: "" });

test("the sink coalesces quotes, keeps every trade in order, bounds the queue visibly, and retries a failed batch", async () => {
  const sent: IngestEvent[][] = [];
  let fail = 1;
  const sink = new IngestSink(async (b) => {
    if (fail-- > 0) throw Object.assign(new Error("conflict"), { code: "CONFLICT", retryable: true });
    sent.push(b);
  }, { maxQueue: 5 });
  sink.push([q("A", 1), q("A", 2), q("A", 3), q("B", 1), tr("A", 1), tr("A", 2)]);
  assert.equal(sink.stats.coalescedQuotes, 2);
  await sink.flush(true); // fails: retryable, the batch is kept
  assert.equal(sent.length, 0);
  assert.equal(sink.stats.failures, 1);
  await sink.flush(true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].map((e) => `${e.kind}:${e.instrumentKey}:${e.eventTime}`), ["trade:A:1", "trade:A:2", "quote:A:3", "quote:B:1"]);
  sink.push([1, 2, 3, 4, 5, 6, 7].map((i) => tr("A", 10 + i)));
  assert.equal(sink.stats.droppedTrades, 2, "past the bound, the oldest are dropped and counted, never silently");
  await sink.flush(true);
  assert.deepEqual(sent[1].map((e) => e.eventTime), [13, 14, 15, 16, 17]);
});

/** A minimal WebSocket server (RFC 6455 handshake and text frames) that can drop its clients. */
function wsServer(onConnect: (send: (text: string) => void, socket: Socket) => void): Promise<{ server: Server; port: number; connections: number; drop: () => void }> {
  const sockets = new Set<Socket>();
  const state = { server: null as unknown as Server, port: 0, connections: 0, drop: () => sockets.forEach((s) => s.destroy()) };
  state.server = createServer();
  state.server.on("upgrade", (req, socket: Socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    state.connections++;
    onConnect((text) => {
      const payload = Buffer.from(text);
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    }, socket);
  });
  return new Promise((resolve) => state.server.listen(0, "127.0.0.1", () => resolve({ ...state, port: (state.server.address() as { port: number }).port, get connections() { return state.connections; } } as never)));
}

test("a dropped stream reconnects with backoff, re-subscribes, and asks to catch up", async () => {
  const got: string[] = [];
  const reconnects: number[] = [];
  const srv = await wsServer((send) => setTimeout(() => send(`{"n":${Date.now()}}`), 20));
  const socket = new ResilientSocket({ name: "test", url: `ws://127.0.0.1:${srv.port}`, subscribe: () => [{ subscribe: true }], onMessage: (d) => got.push(d), onReconnect: (ms) => reconnects.push(ms), minBackoffMs: 50, maxBackoffMs: 200, silenceMs: 5_000 });
  try {
    for (let i = 0; i < 50 && got.length < 1; i++) await sleep(20);
    assert.equal(got.length, 1);
    srv.drop(); // the network fails
    for (let i = 0; i < 100 && got.length < 2; i++) await sleep(20);
    assert.equal(got.length, 2, "messages flow again after reconnecting");
    assert.ok(socket.state.reconnects >= 1);
    assert.equal(reconnects.length, 1, "the adapter was told to catch up once");
    assert.equal(srv.connections, 2);
  } finally {
    socket.close();
    srv.drop(); // the test server does not answer close frames: end its sockets
    srv.server.close();
  }
});

test("a silent stream is treated as failed and reconnected", async () => {
  const srv = await wsServer(() => {}); // accepts, then says nothing
  const socket = new ResilientSocket({ name: "silent", url: `ws://127.0.0.1:${srv.port}`, subscribe: () => [], onMessage: () => {}, minBackoffMs: 20, maxBackoffMs: 50, silenceMs: 150 });
  try {
    for (let i = 0; i < 100 && srv.connections < 2; i++) await sleep(20);
    assert.ok(srv.connections >= 2, "silence beyond the limit forced a reconnection");
  } finally {
    socket.close();
    srv.drop(); // the test server does not answer close frames: end its sockets
    srv.server.close();
  }
});

test("logs never print credentials, whatever a caller passes", async () => {
  const { log, setLogWriter } = await import("../gateway/log.js");
  const writes: string[] = [];
  setLogWriter((l) => writes.push(l));
  try {
    log("info", "x", { apiKey: "AKXXXX", secret: "s3cr3t", authorization: "Bearer abc", token: "fks_1", ok: "visible" });
  } finally {
    setLogWriter(() => {});
  }
  const line = writes.join("");
  for (const v of ["AKXXXX", "s3cr3t", "Bearer abc", "fks_1"]) assert.ok(!line.includes(v), `${v} leaked`);
  assert.ok(line.includes("visible"));
});
