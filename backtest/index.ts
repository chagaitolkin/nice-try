#!/usr/bin/env bun
import { Command } from "commander";
import { globSync } from "fs";
import { basename } from "path";
import { parseLogFile } from "./log-parser.ts";
import { replayLog, type ReplayResult } from "./replay.ts";
import { strategies } from "../engine/strategy/index.ts";

const program = new Command()
  .description(
    "Backtest a strategy against recorded market logs.\n\n" +
      "Replays order book snapshots and ticker data from NDJSON log files\n" +
      "through the chosen strategy using fake timers, then reports PnL.\n\n" +
      "Examples:\n" +
      "  bun backtest/index.ts -s late-entry logs/early-bird-btc-*.log\n" +
      "  bun backtest/index.ts -s simulation logs/early-bird-btc-updown-5m-1777108200.log",
  )
  .requiredOption(
    "-s, --strategy <name>",
    `Strategy to backtest (${Object.keys(strategies).join(", ")})`,
  )
  .option(
    "-b, --balance <n>",
    "Simulated wallet balance",
    (v) => parseFloat(v),
    50,
  )
  .option("--json", "Output results as JSON")
  .option("--no-prod-guard", "Bypass the PROD guard in strategies")
  .argument("<logs...>", "Log file paths (supports glob patterns)")
  .parse();

const opts = program.opts<{
  strategy: string;
  balance: number;
  json: boolean;
  prodGuard: boolean;
}>();

const strategy = strategies[opts.strategy];
if (!strategy) {
  console.error(`Unknown strategy: "${opts.strategy}"`);
  console.error(`Available: ${Object.keys(strategies).join(", ")}`);
  process.exit(1);
}

// Bypass prod guard for backtesting (strategies check Env.get("PROD"))
if (!opts.prodGuard) {
  process.env.PROD = "false";
}

// Expand globs
const rawArgs = program.args;
const logFiles: string[] = [];
for (const arg of rawArgs) {
  if (arg.includes("*") || arg.includes("?")) {
    logFiles.push(...globSync(arg));
  } else {
    logFiles.push(arg);
  }
}

if (logFiles.length === 0) {
  console.error("No log files found.");
  process.exit(1);
}

// Filter to only files that have a slot start event (skip session logs)
const validLogs: Array<{ path: string; parsed: ReturnType<typeof parseLogFile> }> = [];
for (const path of logFiles) {
  try {
    const parsed = parseLogFile(path);
    if (!parsed.resolution) {
      if (!opts.json)
        console.warn(`  Skipping ${basename(path)} (no resolution data)`);
      continue;
    }
    validLogs.push({ path, parsed });
  } catch (e) {
    if (!opts.json)
      console.warn(`  Skipping ${basename(path)}: ${(e as Error).message}`);
  }
}

if (validLogs.length === 0) {
  console.error("No valid log files with resolution data found.");
  process.exit(1);
}

if (!opts.json) {
  console.log(
    `\nBacktesting "${opts.strategy}" against ${validLogs.length} market(s)...\n`,
  );
}

// Run backtests sequentially (fake timers are global)
const results: ReplayResult[] = [];
for (const { path, parsed } of validLogs) {
  if (!opts.json)
    process.stdout.write(`  ${basename(path)}... `);
  try {
    const result = await replayLog(
      parsed,
      strategy,
      opts.strategy,
      opts.balance,
    );
    results.push(result);
    if (!opts.json) {
      const pnlStr =
        result.pnl >= 0
          ? `\x1b[32m+$${result.pnl.toFixed(2)}\x1b[0m`
          : `\x1b[31m-$${Math.abs(result.pnl).toFixed(2)}\x1b[0m`;
      const status = result.entered ? pnlStr : "\x1b[2mno entry\x1b[0m";
      console.log(status);
    }
  } catch (e) {
    if (!opts.json) {
      console.log(`\x1b[31merror: ${(e as Error).message}\x1b[0m`);
    }
  }
}

// Summary
if (opts.json) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const entered = results.filter((r) => r.entered);
  const wins = entered.filter((r) => r.pnl > 0);
  const losses = entered.filter((r) => r.pnl < 0);
  const breakeven = entered.filter((r) => r.pnl === 0);
  const totalPnl = entered.reduce((sum, r) => sum + r.pnl, 0);

  console.log("\n" + "─".repeat(50));
  console.log(`Strategy:      ${opts.strategy}`);
  console.log(`Markets:       ${results.length} total, ${entered.length} entered`);
  console.log(
    `Win/Loss:      ${wins.length}W / ${losses.length}L / ${breakeven.length}BE` +
      (entered.length > 0
        ? ` (${((wins.length / entered.length) * 100).toFixed(0)}% win rate)`
        : ""),
  );
  const pnlColor = totalPnl >= 0 ? "\x1b[32m" : "\x1b[31m";
  console.log(
    `Total PnL:     ${pnlColor}${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}\x1b[0m`,
  );
  if (entered.length > 0) {
    const avgPnl = totalPnl / entered.length;
    const avgColor = avgPnl >= 0 ? "\x1b[32m" : "\x1b[31m";
    console.log(
      `Avg PnL:       ${avgColor}${avgPnl >= 0 ? "+" : ""}$${avgPnl.toFixed(2)}\x1b[0m per entry`,
    );
    const maxWin = Math.max(...entered.map((r) => r.pnl));
    const maxLoss = Math.min(...entered.map((r) => r.pnl));
    console.log(
      `Best/Worst:    \x1b[32m+$${maxWin.toFixed(2)}\x1b[0m / \x1b[31m$${maxLoss.toFixed(2)}\x1b[0m`,
    );
  }
  console.log("─".repeat(50));
}
