// main.ts – Solana 1h bar strategy implementation
// Uses makefun-bars SDK (vendor/makefun-bars.ts)

import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

// Helper: basis‑points arithmetic (bigint)
const BPS = 10_000n;
function pctChange(newVal: bigint, oldVal: bigint): bigint {
  if (oldVal === 0n) return 0n;
  return ((newVal - oldVal) * BPS) / oldVal; // returns bps change
}

// Helper: bigint min/max arithmetic
function bigintMin(a: bigint, b: bigint, c?: bigint): bigint {
  let m = a < b ? a : b;
  if (c !== undefined && c < m) m = c;
  return m;
}
function bigintMax(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

// Per‑symbol bookkeeping
interface SymbolInfo {
  // close history (most recent last). Stored as raw price bigint.
  closes: bigint[];
  // entry information, if we hold a position (or pending)
  entrySeq?: number; // bar sequence when entry signaled
  entryClose?: bigint; // close price at entry signal
  peakClose?: bigint; // highest close since entry
  mode?: "dip" | "leaders" | "heartbeat";
  pendingNotional?: bigint; // notional of pending buy order
  pendingSeq?: number; // bar seq when pending order sent
  cooldownUntil?: number; // seq number after which re‑entry allowed
  exitsCount?: number; // how many times we exited
}

const symbolsInfo = new Map<string, SymbolInfo>();
let leadersBasketDone = false;
let heartbeatTrades = 0;

await runBars({
  async onBatch(state) {
    const { seq, warmingUp, cash, equity, positions, hello } = state;
    const caps = hello.caps;
    const warmupBars = state.warmupBars;
    const symbols = hello.symbols.map((x) => x.symbol);

    // Ensure bookkeeping entry exists for each symbol
    for (const s of symbols) {
      if (!symbolsInfo.has(s)) {
        symbolsInfo.set(s, { closes: [] });
      }
    }

    // Record close price for each symbol (may be null)
    for (const s of symbols) {
      const c = state.close(s);
      if (c !== null) {
        const info = symbolsInfo.get(s)!;
        info.closes.push(c);
        // keep only needed history length (max 30)
        if (info.closes.length > 30) info.closes.shift();
      }
    }

    // During warm‑up just record history and emit no orders
    if (warmingUp) {
      return [] as OrderInput[];
    }

    const orders: OrderInput[] = [];
    const maxOrdersPerBar = caps.max_orders_per_bar ?? 16;

    // ---------- EXIT LOGIC ----------
    for (const [sym, pos] of positions.entries()) {
      const info = symbolsInfo.get(sym);
      if (!info) continue;
      // current close (may be null – skip if missing)
      const curClose = state.close(sym);
      if (curClose === null) continue;

      // Update peak close
      if (!info.peakClose || curClose > info.peakClose) info.peakClose = curClose;

      // Compute % gain vs entry close
      if (info.entryClose) {
        const gainBps = pctChange(curClose, info.entryClose);
        const holdBars = seq - (info.entrySeq ?? 0);
        let exit = false;
        // Take‑profit >= 4.2%
        if (gainBps >= 300n) exit = true;
        // Stop‑loss <= -2.2%
        if (gainBps <= -220n) exit = true;
        // Max hold 22 bars
        if (holdBars >= 40) exit = true;
        // Trailing stop: once gain >=1.5% (=150 bps) exit if price falls 1.8% from peak
        if (gainBps >= 150n && info.peakClose) {
          const peakDropBps = pctChange(curClose, info.peakClose);
          if (peakDropBps <= -180n) exit = true;
        }
        
        if (exit && orders.length < maxOrdersPerBar) {
          orders.push({
            side: "sell",
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: 80,
          });
          // cleanup bookkeeping for this symbol
          delete info.entrySeq;
          delete info.entryClose;
          delete info.peakClose;
          delete info.pendingNotional;
          delete info.pendingSeq;
          info.cooldownUntil = seq + 8; // 8‑bar cooldown after exit
          info.exitsCount = (info.exitsCount ?? 0) + 1;
        }
      }
    }

    // ---------- PENDING EXPIRY ----------
    for (const [sym, info] of symbolsInfo.entries()) {
      if (info.pendingSeq !== undefined && seq - info.pendingSeq >= 2) {
        // Always clear pending tracking after 2 bars
        delete info.pendingSeq;
        delete info.pendingNotional;
        // Only clear entry info if no position exists for this symbol
        if (!positions.has(sym)) {
          delete info.entrySeq;
          delete info.entryClose;
          delete info.peakClose;
        }
      }
    }

    // ---------- ENTRY LOGIC ----------
    // Helper to compute return over N bars (N must be <= history length)
    function retN(info: SymbolInfo, N: number): bigint | null {
      const h = info.closes;
      if (h.length < N + 1) return null;
      const cur = h[h.length - 1];
      const past = h[h.length - 1 - N];
      return pctChange(cur, past); // bps
    }

    // Count currently open or pending trades (distinct symbols with entrySeq OR pendingSeq)
    let openAndPending = 0;
    for (const info of symbolsInfo.values()) {
      if (info.entrySeq !== undefined || info.pendingSeq !== undefined) openAndPending++;
    }
    // Sum of exitsCount over all symbols
    let completedExits = 0;
    for (const info of symbolsInfo.values()) {
      completedExits += info.exitsCount ?? 0;
    }

    // DIPs: deep ret24 <= -5% OR shallow ret8 <= -3% with market median ret6 > -1%
    // Compute median ret6 across symbols for this bar
    const ret6Values: bigint[] = [];
    for (const info of symbolsInfo.values()) {
      const r6 = retN(info, 6);
      if (r6 !== null) ret6Values.push(r6);
    }
    ret6Values.sort((a, b) => Number(a - b));
    const medianIdx = Math.floor(ret6Values.length / 2);
    const medianRet6 = ret6Values[medianIdx] ?? 0n; // 0 if no data

    const dipCandidates: { sym: string; ret24: bigint }[] = [];
    for (const [sym, info] of symbolsInfo.entries()) {
      // skip if already holding/pending/cooldown
      if (info.entrySeq !== undefined || info.pendingSeq !== undefined) continue;
      if (info.cooldownUntil && seq < info.cooldownUntil) continue;
      const r24 = retN(info, 24);
      if (r24 === null) continue;
      const r8 = retN(info, 8);
      // deep dip condition
      if (r24 <= -500n) {
        dipCandidates.push({ sym, ret24: r24 });
        continue;
      }
      // shallow dip condition
      if (r8 !== null && r8 <= -300n && medianRet6 > -100n) {
        dipCandidates.push({ sym, ret24: r24 });
      }
    }
    dipCandidates.sort((a, b) => Number(a.ret24 - b.ret24)); // deepest first

    // Leaders basket – only once, only if no dip candidates
    if (!leadersBasketDone && seq >= warmupBars + 6) {
      // flat check: no open/pending, and no dip candidates present
      if (openAndPending === 0 && dipCandidates.length === 0) {
        const ret6s: { sym: string; ret6: bigint }[] = [];
        for (const [sym, info] of symbolsInfo.entries()) {
          const r6 = retN(info, 6);
          if (r6 !== null) ret6s.push({ sym, ret6: r6 });
        }
        ret6s.sort((a, b) => Number(b.ret6 - a.ret6)); // descending
        const medianIdx = Math.floor(ret6s.length / 2);
        if (ret6s[medianIdx]?.ret6 > 0n) {
          // buy top 4 by ret6
          for (let i = 0; i < Math.min(4, ret6s.length); i++) {
            const { sym } = ret6s[i];
            const info = symbolsInfo.get(sym)!;
            // sizing (same as dip entry below)
            const notional = bigintMin(
              (equity * 22n) / 100n,
              state.weightRoom(sym),
              (bigintMax(cash - totalPendingNotional(), 0n) * 99n) / 100n
            );
            if (notional < (equity * 5n) / 100n) continue;
            orders.push({
              side: "buy",
              symbol: sym,
              notional_quote_units: notional,
              max_slippage_bps: 80,
            });
            // mark pending
            info.entrySeq = seq;
            info.entryClose = state.close(sym) ?? undefined;
            info.peakClose = state.close(sym) ?? undefined;
            info.pendingNotional = notional;
            info.pendingSeq = seq;
            info.mode = "leaders";
          }
          leadersBasketDone = true;
        }
      }
    }

    // Heartbeat logic - only if completely flat, no dip candidates, exits+open<8, SOL free, and cooldown/cooldown bypass
    if (seq >= warmupBars + 40 &&
        openAndPending === 0 &&
        positions.size === 0 &&
        dipCandidates.length === 0 &&
        completedExits + openAndPending < 8) {
      const hbInfo = symbolsInfo.get("SOL");
      // only if SOL not held/pending and cooldown passed or past warmup+55
      if (hbInfo &&
          !hbInfo.entrySeq && !hbInfo.pendingSeq &&
          (!hbInfo.cooldownUntil || seq >= hbInfo.cooldownUntil || seq >= warmupBars + 55)) {
        const notional = bigintMin(
          (equity * 4n) / 100n,
          state.weightRoom("SOL"),
          (bigintMax(cash - totalPendingNotional(), 0n) * 99n) / 100n
        );
        if (notional >= (equity * 4n) / 100n) {
          orders.push({
            side: "buy",
            symbol: "SOL",
            notional_quote_units: notional,
            max_slippage_bps: 80,
          });
          hbInfo.entrySeq = seq;
          hbInfo.entryClose = state.close("SOL") ?? undefined;
          hbInfo.peakClose = state.close("SOL") ?? undefined;
          hbInfo.pendingNotional = notional;
          hbInfo.pendingSeq = seq;
          hbInfo.mode = "heartbeat";
          // after warmup+55 ignore cooldown
          if (seq < warmupBars + 55) hbInfo.cooldownUntil = seq + 4;
          heartbeatTrades++;
        }
      }
    }

    // Dip entries – fill remaining slots up to 5 open+pending total
    for (const cand of dipCandidates) {
      if (orders.length >= maxOrdersPerBar) break;
      // recount distinct open+pending symbols (includes buys just added this batch)
      let openSeats = 0;
      for (const i of symbolsInfo.values()) {
        if (i.entrySeq !== undefined || i.pendingSeq !== undefined) openSeats++;
      }
      if (openSeats >= 5) break;
      const info = symbolsInfo.get(cand.sym)!;
      // skip if this candidate's info now has entry/pending set this batch
      if (info.entrySeq !== undefined || info.pendingSeq !== undefined) continue;
      // compute sizing
      const notional = bigintMin(
        (equity * 22n) / 100n,
        state.weightRoom(cand.sym),
        (bigintMax(cash - totalPendingNotional(), 0n) * 99n) / 100n
      );
      // skip if too small
      if (notional < (equity * 5n) / 100n) continue;
      orders.push({
        side: "buy",
        symbol: cand.sym,
        notional_quote_units: notional,
        max_slippage_bps: 80,
      });
      info.entrySeq = seq;
      info.entryClose = state.close(cand.sym) ?? undefined;
      info.peakClose = state.close(cand.sym) ?? undefined;
      info.pendingNotional = notional;
      info.pendingSeq = seq;
      info.mode = "dip";
    }

    // Helper to sum pending notional across symbols
    function totalPendingNotional(): bigint {
      let sum = 0n;
      for (const i of symbolsInfo.values()) {
        if (i.pendingNotional) sum += i.pendingNotional;
      }
      return sum;
    }

    // Return built orders (may be empty)
    return orders;
  },
});
