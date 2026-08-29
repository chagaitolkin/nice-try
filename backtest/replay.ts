import sinon, { type SinonFakeTimers } from "sinon";
import { MarketLifecycle } from "../engine/market-lifecycle.ts";
import { EarlyBirdSimClient } from "../engine/client.ts";
import { WalletTracker } from "../engine/wallet-tracker.ts";
import { SimUserChannel } from "../engine/user-channel.ts";
import type { Strategy } from "../engine/strategy/types.ts";
import { SimOrderBook } from "../test/engine/helpers/sim-orderbook.ts";
import { SimTickerTracker } from "../test/engine/helpers/sim-ticker.ts";
import type { ParsedLog, ResolutionMeta } from "./log-parser.ts";
import { APIQueue } from "../tracker/api-queue.ts";
import type { Slot } from "../utils/slot.ts";

const TICK_MS = 100;

/**
 * Chunk size for advancing the fake clock. Must be large enough to avoid
 * running forever, but small enough that events are applied at roughly
 * the right time. Log snapshots arrive every ~1s, so 1s chunks are ideal.
 */
const ADVANCE_CHUNK_MS = 1000;

export type ReplayResult = {
  slug: string;
  strategyName: string;
  pnl: number;
  resolution: ResolutionMeta | null;
  orderHistory: Array<{
    action: "buy" | "sell";
    price: number;
    shares: number;
  }>;
  entered: boolean;
  finalState: string;
};

/**
 * Replay a parsed log file through a strategy using fake timers.
 * Returns the PnL and order history produced by the strategy.
 */
export async function replayLog(
  parsed: ParsedLog,
  strategy: Strategy,
  strategyName: string,
  walletBalance = 50,
): Promise<ReplayResult> {
  // Suppress delays for instant fill simulation
  process.env.SIM_DELAY_MS = "0";
  process.env.SIM_BALANCE_DELAY_MS = "0";

  const { slot, resolution, events } = parsed;

  const UP_TOKEN = "BACKTEST_UP_TOKEN";
  const DOWN_TOKEN = "BACKTEST_DOWN_TOKEN";
  const CONDITION_ID = "0xbacktest_condition";

  // Build mock APIQueue with pre-populated data
  const apiQueue = new (class extends APIQueue {
    constructor() {
      super();
      (this as any).eventResponse.set(slot.slug, {
        id: "backtest-event",
        ticker: "BACKTEST",
        negRisk: false,
        markets: [
          {
            id: "backtest-market",
            conditionId: CONDITION_ID,
            clobTokenIds: JSON.stringify([UP_TOKEN, DOWN_TOKEN]),
            outcomes: JSON.stringify(["Up", "Down"]),
            outcomePrices: JSON.stringify(["0.5", "0.5"]),
            closed: false,
          },
        ],
      });

      if (resolution) {
        (this as any)._marketResult.set(slot.startTime, {
          startTime: slot.startTime,
          endTime: slot.endTime,
          completed: true,
          openPrice: resolution.openPrice,
          closePrice: resolution.closePrice,
        });
      }
    }
    override async queueEventDetails(_slug: string): Promise<void> {}
    override queueMarketPrice(_slot: Slot): { cancel: () => void } {
      return { cancel: () => {} };
    }
  })();

  const simBook = new SimOrderBook();
  const simTicker = new SimTickerTracker();
  const tracker = new WalletTracker(walletBalance);

  let lifecycle: MarketLifecycle;

  const getBook = (tokenId: string) => {
    if (!lifecycle) {
      return {
        bestAsk: null,
        bestAskLiquidity: null,
        bestBid: null,
        bestBidLiquidity: null,
      };
    }
    return (
      lifecycle.getBookSnapshot(tokenId) ?? {
        bestAsk: null,
        bestAskLiquidity: null,
        bestBid: null,
        bestBidLiquidity: null,
      }
    );
  };

  const client = new EarlyBirdSimClient(getBook);
  const simUserChannel = new SimUserChannel({
    getBook,
    cancelCallbacks: client.cancelCallbacks,
  });

  // Find the first event timestamp to seed the fake clock
  const firstTs = events.length > 0 ? events[0]!.ts : slot.startTime;

  const clock: SinonFakeTimers = sinon.useFakeTimers({
    now: firstTs,
    toFake: [
      "Date",
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "performance",
    ],
    shouldClearNativeTimers: true,
  });

  // Enforce a minimum interval for setInterval to avoid strategies with
  // setInterval(..., 0) creating millions of timer firings during replay.
  const origSetInterval = globalThis.setInterval;
  const MIN_INTERVAL_MS = TICK_MS;
  globalThis.setInterval = ((fn: Function, ms?: number, ...args: any[]) => {
    const clamped = Math.max(ms ?? 0, MIN_INTERVAL_MS);
    return origSetInterval(fn as any, clamped, ...args);
  }) as typeof setInterval;

  try {
    lifecycle = new MarketLifecycle({
      slug: slot.slug,
      apiQueue,
      client,
      log: () => {},
      strategyName,
      strategy,
      tracker,
      ticker: simTicker as any,
      orderBook: simBook,
      userChannel: simUserChannel,
      alwaysLog: false,
    });

    // Apply the first snapshot so the book has data before INIT
    if (events.length > 0) {
      applyEvent(events[0]!, simBook, simTicker, apiQueue, slot, UP_TOKEN, DOWN_TOKEN);
    }

    // Schedule initial tick and advance through INIT → RUNNING
    scheduleTick(lifecycle, 0);
    await clock.tickAsync(TICK_MS * 3);

    // Replay events in chunks, applying log data and lifecycle ticks together.
    // This avoids the problem of strategies with setInterval(..., 0) creating
    // millions of timer firings in a single tickAsync() call.
    let eventIdx = 1; // skip first, already applied
    const lastTs = events.length > 0 ? events[events.length - 1]!.ts : slot.endTime;
    const replayEndTs = Math.max(lastTs, slot.endTime) + 5000;

    while (clock.now < replayEndTs && lifecycle.state !== "DONE") {
      const chunkEnd = Math.min(clock.now + ADVANCE_CHUNK_MS, replayEndTs);

      // Apply all log events in this chunk immediately (before advancing)
      while (eventIdx < events.length && events[eventIdx]!.ts <= chunkEnd) {
        const event = events[eventIdx]!;
        const delay = Math.max(0, event.ts - clock.now);
        const e = event;
        setTimeout(
          () => applyEvent(e, simBook, simTicker, apiQueue, slot, UP_TOKEN, DOWN_TOKEN),
          delay,
        );
        eventIdx++;
      }

      // Schedule lifecycle ticks within this chunk
      const delta = chunkEnd - clock.now;
      for (let t = TICK_MS; t <= delta; t += TICK_MS) {
        scheduleTick(lifecycle, t);
      }

      await clock.tickAsync(delta);
    }

    // If still not DONE, advance a bit more for settlement
    if (lifecycle.state !== "DONE") {
      for (let i = 0; i < 100; i++) {
        scheduleTick(lifecycle, 0);
        await clock.tickAsync(TICK_MS);
        if (lifecycle.state === "DONE") break;
      }
    }

    const orderHistory = lifecycle.orderHistory.map((o) => ({
      action: o.action,
      price: o.price,
      shares: o.shares,
    }));

    return {
      slug: slot.slug,
      strategyName,
      pnl: lifecycle.pnl,
      resolution,
      orderHistory,
      entered: orderHistory.length > 0,
      finalState: lifecycle.state,
    };
  } finally {
    globalThis.setInterval = origSetInterval;
    lifecycle!?.destroy();
    clock.restore();
    delete process.env.SIM_DELAY_MS;
    delete process.env.SIM_BALANCE_DELAY_MS;
  }
}

function scheduleTick(lifecycle: MarketLifecycle, delayMs: number): void {
  setTimeout(() => {
    lifecycle.tick().catch(() => {});
  }, delayMs);
}

function applyEvent(
  event: { ts: number; type: string; [k: string]: unknown },
  simBook: SimOrderBook,
  simTicker: SimTickerTracker,
  apiQueue: APIQueue,
  slot: { startTime: number; endTime: number },
  upToken: string,
  downToken: string,
): void {
  if (event.type === "orderbook_snapshot") {
    const up = event.up as {
      bids: [number, number][];
      asks: [number, number][];
    } | null;
    const down = event.down as {
      bids: [number, number][];
      asks: [number, number][];
    } | null;
    simBook.applyLogSnapshot(upToken, downToken, { up, down });
  } else if (event.type === "ticker") {
    simTicker.setTicker({
      assetPrice: event.assetPrice as number,
      binancePrice: event.binancePrice as number,
      coinbasePrice: event.coinbasePrice as number,
      okxPrice: event.okxPrice as number | undefined,
      bybitPrice: event.bybitPrice as number | undefined,
      divergence: event.divergence as number,
    });
  } else if (event.type === "market_price") {
    const openPrice = event.openPrice as number | undefined;
    if (openPrice) {
      const existing = (apiQueue as any)._marketResult.get(slot.startTime);
      if (!existing || !existing.openPrice) {
        (apiQueue as any)._marketResult.set(slot.startTime, {
          startTime: slot.startTime,
          endTime: slot.endTime,
          completed: false,
          openPrice,
          closePrice: null,
        });
      }
    }
  }
}
