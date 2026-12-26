// Hourly Solana harbor bot for make.fun bars-replay/v1.
// Idea: only carry real size in assets that are trending up on several
// horizons at once; rank candidates by momentum per unit of volatility;
// scale total exposure with how broad/strong the uptrend is; keep tiny
// "probe" positions rotating when nothing qualifies so the minimum trade
// count is met without betting the account on a falling tape.
// Deterministic: no clock, no randomness, stable sort orders everywhere.

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const QUOTE_SCALE = 6; // USDC micro units, confirmed from hello when present
let quoteScale = QUOTE_SCALE;
let warmupBars = 0;
let maxWeightBps = 2500;
let minNotional = 1000000n;
const symbols: SymInfo[] = [];
const info = new Map<string, SymInfo>();
const closes = new Map<string, number[]>(); // float price history (signal only)
const highs = new Map<string, number[]>();
const lows = new Map<string, number[]>();

let seqSeen = -1;
let tradeBars = 0; // batches seen after warmup
let filledTrades = 0;
let peakEquity = 0; // in quote units (float, signal only)
let lastRebalanceBar = 0;
let orderCounter = 0;
const cooldownUntil = new Map<string, number>(); // symbol -> tradeBars value
const heldPeak = new Map<string, number>(); // symbol -> best close since held
const heldSince = new Map<string, number>();
const upStreak = new Map<string, number>(); // consecutive bars trendUp+strong

function priceOf(sym: string, raw: string): number {
  const s = info.get(sym);
  if (!s) return 0;
  return Number(BigInt(raw)) / 10 ** s.priceScale;
}

function ret(hist: number[], bars: number): number {
  // Use whatever history exists: the final window may be only 72 bars with
  // no warmup, so a 42-bar lookback must degrade to "since the start"
  // instead of reporting 0 for most of the window.
  const n = Math.min(bars, hist.length - 1);
  if (n <= 0) return 0;
  const a = hist[hist.length - 1 - n];
  const b = hist[hist.length - 1];
  if (a <= 0) return 0;
  return b / a - 1;
}

function vol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 4) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = Math.log(hist[i] / hist[i - 1]);
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.max(Math.sqrt(v / rs.length), 0.0015);
}

function ema(hist: number[], span: number): number {
  if (hist.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = hist[0];
  for (let i = 1; i < hist.length; i++) e = hist[i] * k + e * (1 - k);
  return e;
}

type Signal = {
  symbol: string;
  score: number; // risk-adjusted momentum
  mom6: number;
  mom18: number;
  mom42: number;
  trendUp: boolean;
  aboveSlow: boolean;
  vol18: number;
};

function signalFor(sym: string): Signal {
  const h = closes.get(sym) ?? [];
  const last = h[h.length - 1] ?? 0;
  const m6 = ret(h, 6);
  const m18 = ret(h, 18);
  const m42 = ret(h, 42);
  const v = vol(h, 18);
  const eFast = ema(h.slice(-40), 8);
  const eSlow = ema(h.slice(-80), 24);
  // Blend horizons; divide by hourly vol so a calm grinder outranks a
  // coin that merely jumped around a lot.
  const blend = 0.45 * m6 + 0.35 * m18 + 0.2 * m42;
  const score = blend / (v * Math.sqrt(12));
  // Strict gate (v1 lesson: a loose gate bought every bounce in a falling
  // tape and churned 78 trades). All horizons must agree.
  const trendUp =
    h.length >= 10 && last > eSlow && eFast > eSlow && m6 > 0 && m18 > 0.008 && m42 > 0;
  return { symbol: sym, score, mom6: m6, mom18: m18, mom42: m42, trendUp, aboveSlow: last > eSlow, vol18: v };
}

function main(): void {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) handle(line);
      idx = buf.indexOf("\n");
    }
  });
}

function handle(line: string): void {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    quoteScale = msg.capital?.quote_scale ?? QUOTE_SCALE;
    warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
    maxWeightBps = msg.caps?.max_weight_bps ?? 2500;
    if (msg.fees?.min_notional_quote_units) minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of msg.symbols ?? []) {
      const si: SymInfo = { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale };
      symbols.push(si);
      info.set(s.symbol, si);
      closes.set(s.symbol, []);
      highs.set(s.symbol, []);
      lows.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;

  seqSeen = msg.seq;
  for (const b of msg.bars ?? []) {
    if (!closes.has(b.symbol)) continue;
    closes.get(b.symbol)!.push(priceOf(b.symbol, b.c));
    highs.get(b.symbol)!.push(priceOf(b.symbol, b.h));
    lows.get(b.symbol)!.push(priceOf(b.symbol, b.l));
  }
  for (const f of msg.fills ?? []) {
    if (f.status === "filled") filledTrades++;
  }

  const orders: Order[] = [];
  const reply = () => {
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  };

  // Warmup bars are history only; orders there are rejected.
  if (seqSeen < warmupBars) {
    reply();
    return;
  }
  tradeBars++;

  const account = msg.account ?? {};
  const cash = BigInt(account.cash_quote_units ?? "0");
  const equity = Number(BigInt(account.equity_quote_units ?? "0"));
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  type Pos = { symbol: string; qty: bigint; value: number; avgCost: number };
  const positions = new Map<string, Pos>();
  for (const p of account.positions ?? []) {
    const qty = BigInt(p.qty);
    if (qty <= 0n) continue;
    const si = info.get(p.symbol);
    const hist = closes.get(p.symbol) ?? [];
    const last = hist[hist.length - 1] ?? 0;
    const qtyFloat = Number(qty) / 10 ** (si?.qtyScale ?? 6);
    const costFloat = Number(BigInt(p.cost_quote_units ?? "0")) / 10 ** quoteScale;
    positions.set(p.symbol, {
      symbol: p.symbol,
      qty,
      value: qtyFloat * last * 10 ** quoteScale,
      avgCost: qtyFloat > 0 ? costFloat / qtyFloat : last,
    });
    if (!heldSince.has(p.symbol)) heldSince.set(p.symbol, tradeBars);
    const prevPeak = heldPeak.get(p.symbol) ?? last;
    heldPeak.set(p.symbol, Math.max(prevPeak, last));
  }
  for (const sym of [...heldSince.keys()]) {
    if (!positions.has(sym)) {
      heldSince.delete(sym);
      heldPeak.delete(sym);
    }
  }

  const signals = symbols.map((s) => signalFor(s.symbol));
  for (const s of signals) {
    upStreak.set(s.symbol, s.trendUp && s.score > 0.35 ? (upStreak.get(s.symbol) ?? 0) + 1 : 0);
  }
  const bySym = new Map(signals.map((s) => [s.symbol, s]));
  const ranked = [...signals].sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1,
  );

  const cid = (tag: string) => `${tag}-${seqSeen}-${orderCounter++}`;
  const sellAll = (pos: Pos) => {
    orders.push({
      side: "sell",
      client_id: cid("x"),
      symbol: pos.symbol,
      qty: pos.qty.toString(),
      max_slippage_bps: 90,
    });
    cooldownUntil.set(pos.symbol, tradeBars + 10);
  };
  const sellQty = (pos: Pos, frac: number) => {
    let q = (pos.qty * BigInt(Math.round(frac * 10000))) / 10000n;
    if (q <= 0n) q = pos.qty;
    if (q > pos.qty) q = pos.qty;
    orders.push({
      side: "sell",
      client_id: cid("t"),
      symbol: pos.symbol,
      qty: q.toString(),
      max_slippage_bps: 90,
    });
  };

  // ---- exits that should not wait for the rebalance clock ----
  const exiting = new Set<string>();
  for (const pos of positions.values()) {
    const hist = closes.get(pos.symbol) ?? [];
    const last = hist[hist.length - 1] ?? 0;
    const sig = bySym.get(pos.symbol)!;
    const peak = heldPeak.get(pos.symbol) ?? last;
    const fromPeak = peak > 0 ? last / peak - 1 : 0;
    const fromCost = pos.avgCost > 0 ? last / pos.avgCost - 1 : 0;
    const age = tradeBars - (heldSince.get(pos.symbol) ?? tradeBars);
    // Hard stop and trailing stop, scaled a little by the asset's own vol.
    // Wider than v1 and with a minimum hold: tight stops on hourly crypto
    // mostly manufactured fees.
    const hardStop = -Math.max(0.05, 6 * sig.vol18);
    const trailStop = -Math.max(0.04, 5 * sig.vol18);
    if (age >= 4 && pos.value > equity * 0.03 && (fromCost <= hardStop || (fromPeak <= trailStop && fromCost < 0.005))) {
      sellAll(pos);
      exiting.add(pos.symbol);
      continue;
    }
    // Trend clearly broken: below slow EMA with negative 18h momentum.
    // Probe-size positions are exempt; they rotate on the slow clock.
    if (age >= 8 && pos.value > equity * 0.03 && !sig.aboveSlow && sig.mom18 < -0.03 && sig.mom6 < 0) {
      sellAll(pos);
      exiting.add(pos.symbol);
    }
  }

  // ---- portfolio drawdown guard ----
  // If we are bleeding, shrink: above 6% DD halve targets, above 10% go
  // to probe size only. (Guardrail is 25%; stay far away from it.)
  let exposureScale = 1;
  if (drawdown > 0.1) exposureScale = 0.15;
  else if (drawdown > 0.06) exposureScale = 0.45;
  else if (drawdown > 0.035) exposureScale = 0.7;

  // ---- target book ----
  // Qualified: uptrend + positive blended momentum. Exposure grows with
  // breadth (how many qualify) and strength (best score).
  // Persistence requirement: a name must look strong for 6 straight bars
  // before it earns real size. One-bar bear-market bounces were v3's
  // biggest losses; a real trend is still there 6 hours later.
  const qualified = ranked.filter(
    (s) =>
      s.trendUp &&
      s.score > 0.35 &&
      (upStreak.get(s.symbol) ?? 0) >= 6 &&
      (cooldownUntil.get(s.symbol) ?? -1) <= tradeBars,
  );
  const best = qualified[0] ?? ranked[0];
  // Market breadth gate: if the median asset is falling over 18h, cap
  // exposure hard no matter how good the single best name looks.
  const med18 = [...signals].sort((a, b) => a.mom18 - b.mom18)[Math.floor(signals.length / 2)].mom18;
  let targetExposure = 0;
  if (qualified.length >= 3 && best.score > 0.7) targetExposure = 0.9;
  else if (qualified.length >= 3) targetExposure = 0.72;
  else if (qualified.length === 2 && best.score > 0.5) targetExposure = 0.62;
  else if (qualified.length === 2) targetExposure = 0.48;
  else if (qualified.length === 1 && best.score > 1.0) targetExposure = 0.3;
  else if (qualified.length === 1) targetExposure = 0.16;
  if (med18 < 0) targetExposure = Math.min(targetExposure, 0.25);
  else if (med18 < 0.005) targetExposure = Math.min(targetExposure, 0.55);
  targetExposure *= exposureScale;

  const perNameCap = Math.min(0.23, maxWeightBps / 10000 - 0.02);
  const targets = new Map<string, number>(); // symbol -> fraction of equity
  if (targetExposure > 0 && qualified.length > 0) {
    const picks = qualified.slice(0, 4);
    // Weight by score, floored so the 4th name still matters, capped.
    const weights = picks.map((s) => Math.max(s.score, 0.08));
    const wSum = weights.reduce((a, b) => a + b, 0);
    picks.forEach((s, i) => {
      targets.set(s.symbol, Math.min(perNameCap, (targetExposure * weights[i]) / wSum));
    });
    // Hysteresis: a held name that still passes the loose hold gate
    // (above slow EMA, 18h momentum not negative) keeps its size even
    // if it drops out of the strict entry set on a noisy bar. Without
    // this the bot sold its winners on every 6h wobble and captured
    // only a fraction of an uptrend in synthetic tests.
    for (const pos of positions.values()) {
      if (targets.has(pos.symbol) || exiting.has(pos.symbol)) continue;
      const sig = bySym.get(pos.symbol)!;
      if (pos.value > equity * 0.03 && sig.aboveSlow && sig.mom18 > -0.005) {
        targets.set(pos.symbol, Math.min(perNameCap, pos.value / equity));
      }
    }
  } else {
    // Probe book: four micro positions (~0.9% each) in the least weak
    // names, bought once and held. Rotating probes in a downtrend just
    // realizes a small loss every few bars (that was most of v2's bleed);
    // holding four diversified micros costs about the same as holding
    // cash if the tape falls, and the late micro-trade safeguard below
    // tops up the trade count. Wait for a few bars of history before
    // picking them so the choice is not alphabetical.
    if (tradeBars >= 6 || positions.size > 0) {
      for (const pos of positions.values()) {
        const sig = bySym.get(pos.symbol)!;
        if (pos.value <= equity * 0.03) targets.set(pos.symbol, pos.value / equity);
        else if (!exiting.has(pos.symbol) && sig.aboveSlow && sig.mom18 > -0.005) {
          // Same hysteresis as the qualified book: do not dump a real
          // position just because the entry set emptied on one bar.
          targets.set(pos.symbol, Math.min(perNameCap, pos.value / equity));
        }
      }
      for (const s of ranked) {
        if (targets.size >= 4) break;
        if (targets.has(s.symbol)) continue;
        if ((cooldownUntil.get(s.symbol) ?? -1) > tradeBars) continue;
        targets.set(s.symbol, 0.009);
      }
    }
  }

  // ---- rebalance clock: every 4 bars, or immediately if book is empty
  // and something qualified, or a held name fell out of the target set
  // with real size on. ----
  const heldNotTargeted = [...positions.values()].some(
    (p) => !targets.has(p.symbol) && !exiting.has(p.symbol) && p.value > equity * 0.08,
  );
  const emptyBook = positions.size === 0;
  const due =
    tradeBars - lastRebalanceBar >= 6 || (emptyBook && qualified.length > 0) || heldNotTargeted;
  // Trade-count safeguard: from bar 36 on, if fills are behind pace for a
  // 72-bar window, rebalance (probe rotation) until safely above 8.
  const needTrades = filledTrades + orders.length < 12 && tradeBars >= 42 && tradeBars - lastRebalanceBar >= 6;

  if (due || needTrades) {
    lastRebalanceBar = tradeBars;
    // Sells / trims first so buys can reuse the cash next bar.
    let plannedSellValue = 0;
    for (const pos of positions.values()) {
      if (exiting.has(pos.symbol)) {
        plannedSellValue += pos.value;
        continue;
      }
      const tgt = (targets.get(pos.symbol) ?? 0) * equity;
      if (tgt <= equity * 0.008) {
        // Not wanted any more (probe rotation included).
        if (pos.value > equity * 0.004) {
          sellAll(pos);
          exiting.add(pos.symbol);
          plannedSellValue += pos.value;
        }
      } else if ((pos.value > tgt * 1.25 && pos.value - tgt > equity * 0.02) || pos.value > equity * 0.24) {
        const frac = Math.min(0.9, (pos.value - tgt) / pos.value);
        sellQty(pos, frac);
        plannedSellValue += pos.value * frac;
      }
    }
    // Buys toward target with a deadband so we do not churn on noise.
    // Cash available now plus a haircut on sells decided this bar (they
    // fill next bar, same as these buys, so keep a buffer).
    let budget = Number(cash) + plannedSellValue * 0.92;
    const buyList = [...targets.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : 1,
    );
    for (const [sym, frac] of buyList) {
      if (exiting.has(sym)) continue;
      const cur = positions.get(sym)?.value ?? 0;
      const tgt = frac * equity;
      const gap = tgt - cur;
      if (gap < equity * 0.025 && cur > 0) continue; // deadband
      let notional = Math.min(gap, budget * 0.98, perNameCap * equity - cur);
      if (notional < Number(minNotional) * 2) continue;
      const notionalInt = BigInt(Math.floor(notional));
      if (notionalInt < minNotional) continue;
      orders.push({
        side: "buy",
        client_id: cid("b"),
        symbol: sym,
        notional_quote_units: notionalInt.toString(),
        max_slippage_bps: 90,
      });
      budget -= Number(notionalInt);
    }
    // Safeguard: if still short of trades late, add one micro trade
    // (~0.7% of equity) per rebalance: trim a held name a little, or
    // open a micro position in the strongest name not held. Cheap
    // insurance for the 8-trade guardrail in a flat/falling window.
    if (filledTrades + orders.length < 12 && tradeBars >= 42) {
      const ordered = new Set(orders.map((o) => o.symbol));
      const pos = [...positions.values()]
        .filter((p) => !exiting.has(p.symbol) && !ordered.has(p.symbol) && p.value > equity * 0.012)
        .sort((a, b) => b.value - a.value)[0];
      const fresh = ranked.find((s) => !positions.has(s.symbol) && !exiting.has(s.symbol));
      if (pos && (filledTrades % 2 === 0 || !fresh)) {
        sellQty(pos, Math.min(0.6, (equity * 0.007) / pos.value));
      } else if (fresh) {
        const notionalInt = BigInt(Math.floor(equity * 0.007));
        if (notionalInt >= minNotional && Number(cash) > Number(notionalInt)) {
          orders.push({
            side: "buy",
            client_id: cid("p"),
            symbol: fresh.symbol,
            notional_quote_units: notionalInt.toString(),
            max_slippage_bps: 90,
          });
        }
      } else if (pos) {
        sellQty(pos, Math.min(0.6, (equity * 0.007) / pos.value));
      }
    }
  }

  reply();
}

main();
