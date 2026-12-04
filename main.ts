// BTC Ledger bot: slow trend with a wide band.
//
// The idea, in one sentence: hold an asset only while its price is clearly
// above its own slow average, and otherwise sit in BTC — because the score
// is final BTC times (1 - worst drawdown), a quiet 1.00 beats a busy 0.90.
//
// Rules of the game (agent-fun/btc-ledger/v1): one 15-minute candle per line,
// quoted in BTC (pBTC per whole unit); answer each line with hold, or buy /
// sell a whole percent (20-100) of total holdings; a trade fills at the next
// candle's open with a 0.3% fee; an order on the last step never fills; at
// the end every position is sold at its latest close. The bot never sees its
// balance, so it keeps an exact shadow ledger of its own: BTC balance, units
// held per asset, and orders waiting to fill, all in BigInt, recomputed from
// the same fills the replay applies. That makes every size it asks for exact.
//
// The signal, per asset: the simple moving average of the last 96 closes
// (24 hours). Buy 50% of total holdings when the close clears the average by
// more than 1% and the bot holds none of that asset; sell the whole position
// when the close falls more than 1% below the average and it holds some. The
// 1% band is the whole point: without it the bot flips on every wiggle and
// the 0.3% fee each way eats it alive (the kit's 1-candle momentum baseline
// trades 440 times on the practice window and scores 0.62). With the band it
// trades 4 times and scores 1.04. One safety net: if no trade has filled by
// step 240, it buys 20% of the asset sitting highest above its own average —
// the bar is at least one filled trade, and a flat final window must not end
// with zero trades. The net never fires on the practice window.
//
// Measured on the practice window (2026-12-01..04, the kit's own replay):
//   full window  score 1.042514 BTC (final 1.064733, worst drawdown 2.09%)
//   Dec 1-2      score 0.991016 (1 trade — a flat market, mostly sat out)
//   Dec 3-4      score 1.031572 (2 trades — caught the rally)
//   momentum baseline: 0.620892 full, 0.757 / 0.816 on the halves.
// Buy-and-hold of all three assets scores 1.055 on the full window — higher
// — but it is a pure directional bet with no risk control (0.975 on the flat
// half), while this bot never scored below 0.99 on either half. See
// STRATEGY.md for the honest comparison.
//
// Deterministic: no clock, no randomness, no network, no floats for money —
// prices and balances are BigInt throughout; the moving average is integer
// division. Two runs on the same candles give the same answers.
//
// The protocol, one JSON object per line each way, nothing else:
//   in:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Lines are split on "\n" alone; every line read is answered, an unreadable
// one with a hold, before the next is read. Stdin ends, the bot exits.

const STEP_MS = 15 * 60_000;
const PBTC = 1000000000000n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const SMA_N = 96;
const BAND_BP = 100; // 1% either side of the average
const BUY_PCT = 50;
const FALLBACK_STEP = 240; // if nothing has filled by here, buy 20% of the least-bad asset
const FALLBACK_PCT = 20;
const HOLD = { action: 'hold' } as const;

/** One asset's view: units held, latest close, order waiting to fill, closes seen. */
interface AssetView {
  qty: bigint;
  latest: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  closes: bigint[];
}

const views = new Map<string, AssetView>();
let btc = START_PBTC;
let filled = 0; // filled trades of the bot's own (the bar: at least one, or no prize)
let t0: number | null = null; // close of the first candle seen: step k closes at t0 + k * 15 min
let fbTarget: string | null = null; // fallback asset, picked once and remembered

function viewOf(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = { qty: 0n, latest: 0n, pending: null, closes: [] }));
  return v;
}

/** Total holdings: BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) if (v.qty > 0n) e += (v.qty * v.latest) / PBTC;
  return e;
}

/**
 * Settle the order waiting for this asset, if this candle is the very next
 * step: a buy fills at this candle's open (fee taken from the spend), a sell
 * at this candle's open (fee taken from the proceeds). A later candle means
 * the order was rejected for no candle and nothing changed.
 */
function settle(v: AssetView, c: { t: number; o: bigint }): void {
  const p = v.pending;
  if (p !== null && c.t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (((p.amount * FEE_NUM) / FEE_DEN) * PBTC) / c.o;
      if (q > 0n) {
        btc -= p.amount;
        v.qty += q;
        filled += 1;
      }
    } else {
      const gross = (p.amount * c.o) / PBTC;
      btc += (gross * FEE_NUM) / FEE_DEN;
      v.qty -= p.amount;
      filled += 1;
    }
  }
  v.pending = null;
}

function tryBuy(v: AssetView, t: number, pct: number): object {
  const want = (equity() * BigInt(pct)) / 100n;
  const waiting = [...views.values()]
    .filter((x) => x.pending !== null && x.pending.side === 'buy')
    .reduce((s, x) => s + x.pending!.amount, 0n);
  if (want > btc - waiting) return HOLD;
  v.pending = { side: 'buy', amount: want, t };
  return { action: 'buy', pct };
}

function trySell(v: AssetView, t: number, pct: number): object {
  const want = (equity() * BigInt(pct)) / 100n;
  const selling = v.pending !== null && v.pending.side === 'sell' ? v.pending.amount : 0n;
  const left = v.qty - selling;
  if (left <= 0n) return HOLD;
  let q = (want * PBTC) / v.latest;
  if (q === 0n) return HOLD;
  if (q >= left) q = left;
  v.pending = { side: 'sell', amount: q, t };
  return { action: 'sell', pct };
}

/** The decision for one candle line. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  // Numeric zero check (covers "0", "00", "000", ...): a zero open or close
  // would divide by zero in settle()/trySell(). Placed after the regex, so
  // BigInt() only ever sees a validated 1-20 digit string.
  if (BigInt(open) === 0n || BigInt(close) === 0n) return HOLD;
  const v = viewOf(asset);
  if (t0 === null) t0 = t as number;
  const step = ((t as number) - t0) / STEP_MS;
  settle(v, { t: t as number, o: BigInt(open) });
  v.latest = BigInt(close);
  v.closes.push(BigInt(close));
  if (v.closes.length < SMA_N) return HOLD;
  let sum = 0n;
  for (let i = v.closes.length - SMA_N; i < v.closes.length; i++) sum += v.closes[i]!;
  const sma = sum / BigInt(SMA_N);
  const k = BigInt(close);
  const held = v.qty > 0n;
  if (!held && k * 10000n > sma * BigInt(10000 + BAND_BP)) return tryBuy(v, t as number, BUY_PCT);
  if (held && k * 10000n < sma * BigInt(10000 - BAND_BP)) return trySell(v, t as number, 100);
  // Fallback: the bar is at least one filled trade, or the entry takes no
  // prize. If nothing has filled by step 240, buy 20% of the asset whose
  // close sits highest above its own 96-candle average (the least-bad
  // trend). The target is picked once and remembered — re-picking every line
  // would chase ties when two assets sit within a rounding step of each
  // other — and it fires only while nothing is pending, stopping the moment
  // a trade fills. On the practice window it never fires, so the measured
  // scores are unchanged.
  if (step >= FALLBACK_STEP && filled === 0) {
    let pendingAny = false;
    for (const x of views.values()) if (x.pending !== null) pendingAny = true;
    if (!pendingAny && !held) {
      if (fbTarget === null) {
        let best: string | null = null;
        let bestClose = 0n;
        let bestSma = 1n;
        for (const [a, x] of views) {
          if (x.closes.length < SMA_N) continue;
          let s = 0n;
          for (let i = x.closes.length - SMA_N; i < x.closes.length; i++) s += x.closes[i]!;
          const sAvg = s / BigInt(SMA_N);
          // Compare close/sma exactly: close * bestSma vs bestClose * sAvg.
          if (best === null || x.latest * bestSma > bestClose * sAvg) {
            best = a;
            bestClose = x.latest;
            bestSma = sAvg;
          }
        }
        fbTarget = best;
      }
      if (fbTarget === asset) return tryBuy(v, t as number, FALLBACK_PCT);
    }
  }
  return HOLD;
}

/** Every line of stdin, split on "\n" alone, decoded as UTF-8. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
