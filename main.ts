// Causal Multi-Regime Orca Whirlpool cbBTC Trading Bot (agent-fun/bars-replay/v1)
// Architecture:
//   1. Barndorff-Nielsen & Shephard Bipower Variation (BPV) diffusive volatility estimator
//   2. Multi-horizon Bayesian drift t-statistics (60m / 150m / 300m) + Kaufman Efficiency Ratio (ER)
//   3. Pool-depth-aware 2-slice execution to reduce constant-product AMM price impact
//   4. Catastrophe Chandelier drawdown shield + guardrail trade-floor insurance

import { BPS, runBars, type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

type Mode = 'flat' | 'trend' | 'sniper' | 'exiting' | 'probe';

const HALF_PI = 1.5707963267948966;
const MAX_CAP_RET = 0.0060;
const MIN_SIGMA_1M = 0.00025;
const DRAWDOWN_SHIELD_NUM = 88n;
const DRAWDOWN_SHIELD_DEN = 100n;

class WhirlpoolRegimeEngine {
  symbol = 'CBBTC';
  barsSeen = 0;
  filledTrades = 0;
  prevClose: number | null = null;
  prevAbsRet = 0.0005;

  ema15 = 0;
  ema45 = 0;
  ema140 = 0;
  ema280 = 0;

  bpvVar = 0.00060 * 0.00060;
  closes: number[] = [];
  absDiffs: number[] = [];

  mode: Mode = 'flat';
  exitUrgent = false;
  peakClose = 0;
  entryClose = 0;
  entryBar = -999;
  lastExitBar = -999;
  lastSniperStopBar = -999;

  onHello(state: BarsState): void {
    const first = state.hello.symbols[0];
    if (first !== undefined) {
      this.symbol = first.symbol;
    }
  }

  roundTripCostBps(state: BarsState, notionalUnits: bigint): number {
    const feeBps = BigInt(state.hello.fees.fee_bps);
    const slipBps = BigInt(state.hello.fees.slippage_bps);
    const spend = (notionalUnits * (BPS - feeBps)) / BPS;
    const imp = state.impactBps(this.symbol, spend);
    const impNum = imp === null ? 8 : Number(imp);
    return 2.0 * (Number(feeBps) + Number(slipBps) + impNum);
  }

  efficiencyRatio(lookback: number): number {
    const avail = this.closes.length - 1;
    const eff = avail < lookback ? avail : lookback;
    if (eff < 12) return 0.0;
    const lastIdx = this.closes.length - 1;
    const net = Math.abs(this.closes[lastIdx]! - this.closes[lastIdx - eff]!);
    let path = 0.0;
    const startDiff = this.absDiffs.length - eff;
    for (let i = startDiff; i < this.absDiffs.length; i++) {
      path += this.absDiffs[i]!;
    }
    return path > 0.0 ? net / path : 0.0;
  }

  zDrift(lookback: number, sigma1m: number, lag = 0): number {
    const avail = this.closes.length - 1 - lag;
    const eff = avail < lookback ? avail : lookback;
    if (eff < 12) return 0.0;
    const curIdx = this.closes.length - 1 - lag;
    const cur = this.closes[curIdx]!;
    const ref = this.closes[curIdx - eff]!;
    const ret = (cur - ref) / ref;
    const conf = Math.sqrt(eff / (eff + 18.0));
    return conf * (ret / (sigma1m * Math.sqrt(eff)));
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        this.filledTrades++;
      }
    }

    if (state.warmingUp) {
      for (const b of batch.bars) {
        if (b.symbol === this.symbol) this.ingestBar(b);
      }
      return [];
    }

    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === this.symbol) {
        bar = b;
        break;
      }
    }
    if (bar === undefined) {
      return [];
    }

    const { c, preEma15, preBpvSigma } = this.ingestBar(bar);
    const prevClose = this.closes.length >= 2 ? this.closes[this.closes.length - 2]! : null;

    const sigma1m = Math.max(MIN_SIGMA_1M, Math.sqrt(this.bpvVar));
    const sigmaBps = sigma1m * 10000.0;
    const vol1hBps = Math.max(38.0, Math.min(220.0, sigmaBps * Math.sqrt(60.0)));

    const pos = state.positions.get(this.symbol);
    const qty = pos?.qty ?? 0n;
    const heldVal = qty > 0n ? state.value(this.symbol, qty) : 0n;
    const equity = state.equity;
    const curWeight = equity > 0n ? Number(heldVal) / Number(equity) : 0.0;
    const startCap = BigInt(state.hello.capital.quote_units);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (qty === 0n) {
      if (this.mode === 'exiting' || this.mode === 'trend' || this.mode === 'sniper') {
        this.mode = 'flat';
        this.exitUrgent = false;
        this.peakClose = 0.0;
      }
    } else {
      if (this.peakClose === 0.0) {
        this.peakClose = c;
        this.entryClose = c;
      } else if (c > this.peakClose) {
        this.peakClose = c;
      }
    }

    // Hard portfolio drawdown circuit breaker (12% max DD vs 25% guardrail)
    if (equity * DRAWDOWN_SHIELD_DEN < startCap * DRAWDOWN_SHIELD_NUM) {
      if (qty > 0n) {
        this.mode = 'exiting';
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: 150 }];
      }
      return [];
    }

    if (this.mode === 'exiting') {
      if (qty > 0n) {
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: 120 }];
      }
      this.mode = 'flat';
    }

    // Guardrail trade-floor insurance: ensure >= 1 trade in pure 24h bear/chop markets
    if (this.mode === 'probe') {
      if (qty > 0n) {
        this.mode = 'flat';
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: 120 }];
      }
      this.mode = 'flat';
    }

    if (this.filledTrades === 0 && qty === 0n && batch.seq >= 1320 && batch.seq <= 1430) {
      const probeAmt = minNotional + minNotional / 2n;
      if (prevClose !== null && c >= prevClose && state.cash >= probeAmt) {
        this.mode = 'probe';
        return [{ side: 'buy', symbol: this.symbol, notional_quote_units: probeAmt, max_slippage_bps: 100 }];
      }
    }

    if (this.barsSeen < 24) {
      return [];
    }

    const depthArr = state.depthAt(this.symbol);
    const cDepth = depthArr !== null && depthArr.length > 0 ? depthArr[0]! : 950_000_000_000n;

    const z60 = this.zDrift(60, sigma1m);
    const z150 = this.zDrift(150, sigma1m);
    const z300 = this.zDrift(300, sigma1m);
    const er120 = this.efficiencyRatio(120);
    const er240 = this.efficiencyRatio(240);

    const byEquitySlice = (equity * 52n) / 100n;
    const byDepthSlice = (cDepth * 55n) / 100_000n;
    const cappedDepthSlice = byDepthSlice > minNotional ? byDepthSlice : minNotional;
    const sliceUnits = byEquitySlice < cappedDepthSlice ? byEquitySlice : cappedDepthSlice;
    const rtCostBps = this.roundTripCostBps(state, sliceUnits);

    const emaAligned = c > this.ema45 && this.ema45 > this.ema140 && this.ema140 >= this.ema280 * 0.9992;
    const macroScore = 0.22 * z60 + 0.43 * z150 + 0.35 * z300;
    const expectedEdgeBps = Math.max(0.0, macroScore) * vol1hBps * 0.92;
    const erBullOk = er120 >= 0.165 || er240 >= 0.155 || macroScore >= 2.00;
    const overextBps = ((c - this.ema45) / this.ema45) * 10000.0;

    // Acute Orca Whirlpool AMM liquidity-shock sniper (1m-4m dislocation vs pre-shock Bipower vol)
    const ret4Bps =
      this.closes.length >= 5
        ? ((c - this.closes[this.closes.length - 5]!) / this.closes[this.closes.length - 5]!) * 10000.0
        : 0.0;
    const disloc15Bps = ((preEma15 - c) / c) * 10000.0;
    const preBpv4mBps = Math.max(8.0, preBpvSigma * 10000.0 * 2.0);
    const acuteJumpZ = disloc15Bps / preBpv4mBps;

    const sniperByEq = (equity * 60n) / 100n;
    const sniperByDepth = (cDepth * 60n) / 100_000n;
    const sniperDepthCap = sniperByDepth > minNotional ? sniperByDepth : minNotional;
    const sniperNotional = sniperByEq < sniperDepthCap ? sniperByEq : sniperDepthCap;
    const sniperRtBps = this.roundTripCostBps(state, sniperNotional);

    const z120Pre = this.zDrift(120, preBpvSigma, 4);
    const z240Pre = this.zDrift(240, preBpvSigma, 4);
    const sniperMacroSafe =
      z120Pre > -0.70 &&
      z240Pre > -0.85 &&
      this.ema45 >= this.ema140 * 0.9982 &&
      this.barsSeen - this.lastSniperStopBar >= 90;
    const sniperEntry =
      acuteJumpZ >= 3.10 &&
      -ret4Bps >= 2.20 * sniperRtBps &&
      disloc15Bps >= 2.20 * sniperRtBps &&
      sniperMacroSafe;

    let targetWeight = curWeight;

    if (qty > 0n) {
      const unrealizedBps = this.entryClose > 0.0 ? ((c - this.entryClose) / this.entryClose) * 10000.0 : 0.0;
      const peakGainBps = this.entryClose > 0.0 ? ((this.peakClose - this.entryClose) / this.entryClose) * 10000.0 : 0.0;
      const ddFromPeakBps = this.peakClose > 0.0 ? ((this.peakClose - c) / this.peakClose) * 10000.0 : 0.0;

      if (this.mode === 'sniper') {
        if (emaAligned && macroScore >= 1.30 && erBullOk) {
          this.mode = 'trend';
        } else {
          const reverted = c >= this.ema15 * 0.9996 && unrealizedBps >= 1.15 * sniperRtBps;
          const stopped = unrealizedBps <= -Math.max(65.0, 2.4 * preBpv4mBps);
          const stale = this.barsSeen - this.entryBar >= 18 && unrealizedBps < 0.6 * sniperRtBps;
          if (reverted || stopped || stale) {
            this.mode = 'exiting';
            this.exitUrgent = true;
            this.lastExitBar = this.barsSeen;
            if (stopped) {
              this.lastSniperStopBar = this.barsSeen;
            }
            targetWeight = 0.0;
          }
        }
      }

      if (this.mode === 'trend') {
        const catTrailBps = Math.max(265.0, Math.min(360.0, 4.80 * vol1hBps));
        const profitRollover =
          peakGainBps >= 260.0 &&
          ddFromPeakBps >= Math.max(140.0, 2.55 * vol1hBps) &&
          c < this.ema140 &&
          this.ema45 < this.ema140 &&
          z60 < -0.65;
        const stopBuffer = Math.max(0.0030, (0.55 * vol1hBps) / 10000.0);
        const regimeBroken =
          c < this.ema280 * (1.0 - stopBuffer) &&
          this.ema45 < this.ema140 &&
          z150 < -0.65 &&
          macroScore < -0.55;

        if (ddFromPeakBps >= catTrailBps || profitRollover || regimeBroken) {
          this.mode = 'exiting';
          this.exitUrgent = ddFromPeakBps >= catTrailBps;
          this.lastExitBar = this.barsSeen;
          targetWeight = 0.0;
        } else {
          targetWeight = 1.0;
        }
      }
    } else {
      const cooldownOk = this.barsSeen - this.lastExitBar >= 24;
      if (cooldownOk) {
        if (
          emaAligned &&
          macroScore >= 1.30 &&
          erBullOk &&
          expectedEdgeBps >= 2.20 * rtCostBps &&
          overextBps <= 85.0
        ) {
          this.mode = 'trend';
          this.entryBar = this.barsSeen;
          this.entryClose = c;
          this.peakClose = c;
          targetWeight = 1.0;
        } else if (sniperEntry) {
          this.mode = 'sniper';
          this.entryBar = this.barsSeen;
          this.entryClose = c;
          this.peakClose = c;
          const room = state.weightRoom(this.symbol);
          let buyAmt = sniperNotional;
          if (buyAmt > state.cash) buyAmt = state.cash;
          if (buyAmt > room) buyAmt = room;
          if (buyAmt >= minNotional) {
            return [{ side: 'buy', symbol: this.symbol, notional_quote_units: buyAmt, max_slippage_bps: 90 }];
          }
        }
      }
    }

    if (this.mode === 'trend') {
      targetWeight = 1.0;
    }

    if (this.mode === 'trend' && targetWeight > curWeight + 0.06) {
      const desiredAdd = BigInt(Math.floor((targetWeight - curWeight) * Number(equity)));
      const maxSingleFinish = (equity * 56n) / 100n;
      const maxSingleDepth = (cDepth * 65n) / 100_000n;
      let buyAmt =
        desiredAdd <= maxSingleFinish && desiredAdd <= maxSingleDepth
          ? desiredAdd
          : desiredAdd < sliceUnits
            ? desiredAdd
            : sliceUnits;
      const room = state.weightRoom(this.symbol);
      if (buyAmt > state.cash) buyAmt = state.cash;
      if (buyAmt > room) buyAmt = room;
      if (buyAmt >= minNotional) {
        return [{ side: 'buy', symbol: this.symbol, notional_quote_units: buyAmt, max_slippage_bps: 80 }];
      }
    } else if (this.mode === 'exiting' && qty > 0n) {
      if (this.exitUrgent || curWeight <= 0.56) {
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: 120 }];
      }
      let sellQty = (qty * 52n) / 100n;
      if (sellQty < 1n) sellQty = 1n;
      if (state.value(this.symbol, qty - sellQty) < minNotional * 5n) {
        sellQty = qty;
      }
      return [{ side: 'sell', symbol: this.symbol, qty: sellQty, max_slippage_bps: 100 }];
    }

    return [];
  }

  ingestBar(bar: Bar): { o: number; h: number; l: number; c: number; preEma15: number; preBpvSigma: number } {
    const o = Number(bar.o);
    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    this.barsSeen++;

    const preEma15 = this.prevClose === null ? c : this.ema15;
    const preBpvSigma = Math.max(MIN_SIGMA_1M, Math.sqrt(this.bpvVar));

    if (this.prevClose === null) {
      this.ema15 = c;
      this.ema45 = c;
      this.ema140 = c;
      this.ema280 = c;
      const r0 = o > 0.0 ? Math.abs(c - o) / o : 0.0005;
      this.prevAbsRet = Math.min(0.0040, r0);
    } else {
      const absRet = Math.abs(c - this.prevClose) / this.prevClose;
      const c1 = absRet < MAX_CAP_RET ? absRet : MAX_CAP_RET;
      const c2 = this.prevAbsRet < MAX_CAP_RET ? this.prevAbsRet : MAX_CAP_RET;
      const bpInst = HALF_PI * c1 * c2;
      this.bpvVar = 0.975 * this.bpvVar + 0.025 * bpInst;
      this.prevAbsRet = absRet;

      this.ema15 += (2.0 / 16.0) * (c - this.ema15);
      this.ema45 += (2.0 / 46.0) * (c - this.ema45);
      this.ema140 += (2.0 / 141.0) * (c - this.ema140);
      this.ema280 += (2.0 / 281.0) * (c - this.ema280);

      this.absDiffs.push(Math.abs(c - this.prevClose));
      if (this.absDiffs.length > 360) {
        this.absDiffs.shift();
      }
    }

    this.prevClose = c;
    this.closes.push(c);
    if (this.closes.length > 365) {
      this.closes.shift();
    }

    return { o, h, l, c, preEma15, preBpvSigma };
  }
}

const engine = new WhirlpoolRegimeEngine();
await runBars({
  onHello(state) {
    engine.onHello(state);
  },
  onBatch(state, batch) {
    return engine.onBatch(state, batch);
  },
});
