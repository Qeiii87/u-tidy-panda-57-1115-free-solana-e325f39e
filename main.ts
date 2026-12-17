// Prune-and-reclaim: an hourly, long-only rotation bot for the solana-bars-1h
// universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for a
// 72-hour final window with no warm-up history.
//
// Idea, in one paragraph: start fully invested and equal-weighted, like the
// house buy-and-hold baseline, so a clean rally is never missed. Then let
// the losers go: every 6 hours, sell any holding that sits below its EMA(12)
// with a negative 6-hour return, and at any hour sell a holding that is 4%
// under its cost or 5% under its peak close since entry (a trailing stop).
// Idle cash is only redeployed on a confirmed reclaim -- a symbol up at
// least 3% over 12 hours, above a rising EMA(12), at least 12 hours after
// we last sold it -- into the two strongest such symbols, capped at the
// 25% weight limit. In a broad decline this walks the portfolio to cash;
// in a rally it keeps the winners and concentrates the proceeds of the
// losers into them. One scheduled rotation at hour 36 (weakest 12-hour
// performer into the strongest, only if nothing has been sold yet) keeps
// the trade count above the guardrail minimum even in a flat window and
// adds a momentum tilt exactly when no exit has fired.
//
// Every parameter is a round textbook number (EMA 12, 6-hour checks, 4%
// hard stop, 5% trailing stop, 3% reclaim, 12-hour cooldown); nothing is
// fitted to the dev window. The bot is fully deterministic: no clock, no
// environment, no randomness -- the same bars always produce the same
// orders, byte for byte, across both sandbox runs.

const { runBars } = await import(
  new URL('./vendor/makefun-bars.ts', import.meta.url).href
);

const EMA_SPAN = 12;
const CHECK_EVERY = 6; // hours between prune / reclaim checkpoints
const FIRST_CHECK = 6; // first checkpoint, hours after the window opens
const HARD_STOP = 0.96; // sell at or below 96% of cost
const TRAILING_STOP = 0.95; // sell at or below 95% of the peak close
const RECLAIM_MIN_RETURN = 0.03; // 12-hour return needed to redeploy cash
const RECLAIM_COOLDOWN = 12; // hours after a sale before rebuying that symbol
const RECLAIM_TOP_N = 2; // strongest reclaiming symbols to fund
const ROTATION_HOUR = 36; // scheduled weakest-to-strongest rotation
const MIN_TRADES = 8; // guardrail minimum the rotation protects
const DRAWDOWN_GUARD = 0.88; // sell everything at 12% under peak equity
const GUARD_COOLDOWN = 24; // hours with no redeployment after the guard fires
const MAX_SLIPPAGE_BPS = 10_000; // fills at the next open, whatever it is

interface Series {
  closes: number[];
  ema: number | null;
  emaHistory: number[];
  peakClose: number;
  lastSellHour: number;
}

const series = new Map<string, Series>();
let started = false;
let ordersSent = 0;
let rotationPending = false;
let rotationDone = false;
let peakEquity = 0n;
let guardUntilHour = -1;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, emaHistory: [], peakClose: 0, lastSellHour: -10_000 };
    series.set(symbol, s);
  }
  return s;
}

function observe(symbol: string, close: number): Series {
  const s = seriesFor(symbol);
  s.closes.push(close);
  const k = 2 / (EMA_SPAN + 1);
  s.ema = s.ema === null ? close : s.ema + k * (close - s.ema);
  s.emaHistory.push(s.ema);
  if (close > s.peakClose) s.peakClose = close;
  return s;
}

function trailingReturn(s: Series, hours: number): number | null {
  const n = s.closes.length;
  if (n <= hours) return null;
  return s.closes[n - 1] / s.closes[n - 1 - hours] - 1;
}

await runBars({
  onBatch(state: any, batch: any) {
    for (const bar of batch.bars) observe(bar.symbol, Number(bar.c));
    if (state.warmingUp) return [];

    const hour = batch.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / 10_000n;
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Opening trade: equal slices of every priced symbol, fully invested.
    if (!started) {
      const priced = state.hello.symbols
        .map((s: any) => s.symbol)
        .filter((symbol: string) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const even = state.cash / BigInt(priced.length);
      const slice = even < weightCap ? even : weightCap;
      if (slice < minNotional) return [];
      const buys = priced.map((symbol: string) => {
        seriesFor(symbol).peakClose = seriesFor(symbol).closes.at(-1) ?? 0;
        return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
      });
      ordersSent += buys.length;
      return buys;
    }

    const sells: any[] = [];
    const buys: any[] = [];
    const selling = new Set<string>();
    const sell = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (held === undefined || selling.has(symbol)) return;
      selling.add(symbol);
      seriesFor(symbol).lastSellHour = hour;
      seriesFor(symbol).peakClose = seriesFor(symbol).closes.at(-1) ?? 0;
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const buy = (symbol: string, amount: bigint) => {
      if (amount < minNotional) return;
      seriesFor(symbol).peakClose = seriesFor(symbol).closes.at(-1) ?? 0;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const roomToCap = (symbol: string): bigint => {
      const held = state.positions.get(symbol);
      const current = held === undefined ? 0n : state.value(symbol, held.qty);
      return weightCap > current ? weightCap - current : 0n;
    };

    // Drawdown guard: 12% under peak equity, everything goes to cash and
    // redeployment pauses for a day. This only fires in a gap crash the
    // per-symbol stops were too slow for; the guardrail allows 25%.
    if (peakEquity > 0n && state.equity * 100n <= peakEquity * 88n && state.positions.size > 0) {
      for (const symbol of state.positions.keys()) sell(symbol);
      guardUntilHour = hour + GUARD_COOLDOWN;
      rotationPending = false;
      const orders = sells.slice(0, caps.max_orders_per_bar);
      ordersSent += orders.length;
      return orders;
    }

    // Stops, checked every hour: hard stop under cost, trailing stop
    // under the peak close since entry.
    for (const [symbol, held] of state.positions) {
      const s = seriesFor(symbol);
      const close = s.closes.at(-1);
      if (close === undefined) continue;
      const value = state.value(symbol, held.qty);
      const hardStop = value * 100n <= held.cost * BigInt(Math.round(HARD_STOP * 100));
      const trailingStop = s.peakClose > 0 && close <= s.peakClose * TRAILING_STOP;
      if (hardStop || trailingStop) sell(symbol);
    }

    const isCheckpoint = hour >= FIRST_CHECK && hour % CHECK_EVERY === 0;
    if (isCheckpoint) {
      // Prune: below the EMA with a negative 6-hour return is a downtrend
      // we do not argue with.
      for (const symbol of state.positions.keys()) {
        if (selling.has(symbol)) continue;
        const s = seriesFor(symbol);
        const close = s.closes.at(-1);
        const ret6 = trailingReturn(s, 6);
        if (close !== undefined && s.ema !== null && close < s.ema && ret6 !== null && ret6 < 0) {
          sell(symbol);
        }
      }
      // Reclaim: redeploy idle cash (never this reply's sale proceeds,
      // which land at the next open) into confirmed strength only.
      if (state.cash * 50n > state.equity && hour > guardUntilHour) {
        const candidates: { symbol: string; ret12: number }[] = [];
        for (const { symbol } of state.hello.symbols) {
          if (selling.has(symbol)) continue;
          const s = seriesFor(symbol);
          const close = s.closes.at(-1);
          const ret12 = trailingReturn(s, 12);
          const emaSixAgo = s.emaHistory.at(-7);
          if (close === undefined || s.ema === null || ret12 === null || emaSixAgo === undefined) continue;
          if (ret12 < RECLAIM_MIN_RETURN) continue;
          if (close <= s.ema || s.ema <= emaSixAgo) continue;
          if (hour - s.lastSellHour < RECLAIM_COOLDOWN) continue;
          candidates.push({ symbol, ret12 });
        }
        candidates.sort((a, b) => b.ret12 - a.ret12 || (a.symbol < b.symbol ? -1 : 1));
        const chosen = candidates.slice(0, RECLAIM_TOP_N).filter((c) => roomToCap(c.symbol) >= minNotional);
        if (chosen.length > 0) {
          const perSymbol = state.cash / BigInt(chosen.length);
          for (const c of chosen) {
            const room = roomToCap(c.symbol);
            buy(c.symbol, perSymbol < room ? perSymbol : room);
          }
        }
      }
    }

    // Rotation, second leg: the proceeds of the weakest holding fund the
    // strongest 12-hour performer, if it is actually rising.
    if (rotationPending && hour > ROTATION_HOUR) {
      rotationPending = false;
      if (state.cash * 50n > state.equity && hour > guardUntilHour) {
        let best: { symbol: string; ret12: number } | null = null;
        for (const { symbol } of state.hello.symbols) {
          const ret12 = trailingReturn(seriesFor(symbol), 12);
          if (ret12 === null || ret12 <= 0) continue;
          if (best === null || ret12 > best.ret12) best = { symbol, ret12 };
        }
        if (best !== null) {
          const room = roomToCap(best.symbol);
          buy(best.symbol, state.cash < room ? state.cash : room);
        }
      }
    }

    // Rotation, first leg: at hour 36, if no exit has fired yet (a clean
    // rally or a flat window), sell the weakest 12-hour performer. This
    // guarantees the minimum trade count and tilts toward momentum.
    if (hour === ROTATION_HOUR && !rotationDone && ordersSent + sells.length + buys.length < MIN_TRADES) {
      let weakest: { symbol: string; ret12: number } | null = null;
      for (const symbol of state.positions.keys()) {
        if (selling.has(symbol)) continue;
        const ret12 = trailingReturn(seriesFor(symbol), 12) ?? 0;
        if (weakest === null || ret12 < weakest.ret12) weakest = { symbol, ret12 };
      }
      if (weakest !== null) {
        sell(weakest.symbol);
        rotationPending = true;
        rotationDone = true;
      }
    }

    const orders = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    ordersSent += orders.length;
    return orders;
  },
});
