import { readFileSync } from "fs";

export type LogEvent = {
  ts: number;
  type: string;
  [k: string]: unknown;
};

export type SlotMeta = {
  slug: string;
  startTime: number;
  endTime: number;
  strategy: string | null;
};

export type ResolutionMeta = {
  direction: "UP" | "DOWN";
  openPrice: number;
  closePrice: number;
};

export type ParsedLog = {
  slot: SlotMeta;
  resolution: ResolutionMeta | null;
  events: LogEvent[];
};

export function parseLogFile(path: string): ParsedLog {
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().startsWith("{"));

  const events: LogEvent[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as LogEvent);
    } catch {
      // skip malformed lines
    }
  }

  const slotStart = events.find(
    (e) => e.type === "slot" && e.action === "start",
  );
  if (!slotStart) {
    throw new Error(`No slot start event found in ${path}`);
  }

  const slug = slotStart.slug as string;
  const startTime = slotStart.startTime as number;
  const endTime = slotStart.endTime as number;
  const strategy = (slotStart.strategy as string) ?? null;

  const resolutionEvent = events.find((e) => e.type === "resolution") as
    | (LogEvent & ResolutionMeta)
    | undefined;

  const resolution: ResolutionMeta | null = resolutionEvent
    ? {
        direction: resolutionEvent.direction,
        openPrice: resolutionEvent.openPrice,
        closePrice: resolutionEvent.closePrice,
      }
    : null;

  // Only keep replayable events (orderbook snapshots, ticker, market_price)
  const replayable = events.filter(
    (e) =>
      e.type === "orderbook_snapshot" ||
      e.type === "ticker" ||
      e.type === "market_price",
  );

  return {
    slot: { slug, startTime, endTime, strategy },
    resolution,
    events: replayable,
  };
}
