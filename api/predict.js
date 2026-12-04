export default function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const {
      leagueTier = "major",
      leagueTempo = "standard", // "low" | "standard" | "high"
      homeTeam = "Home Team",
      awayTeam = "Away Team",
      homeMatchesPlayed = 8,
      awayMatchesPlayed = 8,
      homeAvgScored = 1.5,
      homeAvgConceded = 1.0,
      awayAvgScored = 1.2,
      awayAvgConceded = 1.3,
      homeFormPoints = 7.5,
      awayFormPoints = 7.5,
      bookieOdds = {}
    } = req.body || {};

    // 1. True League Home & Away Goal Baselines (stops weak/strong matchups from distorting the denominator)
    const tempoMap = {
      low: { homeBase: 1.25, awayBase: 0.95 },      // e.g. NPFL, Greece, Argentina, Ligue 2
      standard: { homeBase: 1.52, awayBase: 1.18 }, // e.g. EPL, La Liga, Serie A, Championship
      high: { homeBase: 1.78, awayBase: 1.42 }      // e.g. Bundesliga, Eredivisie, Austria, Youth/Reserves
    };
    const { homeBase, awayBase } = tempoMap[leagueTempo] || tempoMap.standard;

    // 2. Clamp inputs safely
    const clampAvg = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(4.5, Math.max(0.05, n)) : fallback;
    };
    const clampMP = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(38, Math.max(1, n)) : 8;
    };
    const clampPts = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(15, Math.max(0, n)) : 7.5;
    };

    const hMP = clampMP(homeMatchesPlayed);
    const aMP = clampMP(awayMatchesPlayed);

    const rawHAtt = clampAvg(homeAvgScored, homeBase);
    const rawHDef = clampAvg(homeAvgConceded, awayBase);
    const rawAAtt = clampAvg(awayAvgScored, awayBase);
    const rawADef = clampAvg(awayAvgConceded, homeBase);

    // 3. Bayesian Empirical Shrinkage toward League Venue Baseline (prior strength k = 6 matches)
    // Prevents 5-6 early games or one 5-0 blowout from creating fake 85% probabilities
    const K_PRIOR = 6;
    const shrink = (raw, mp, prior) => (raw * mp + prior * K_PRIOR) / (mp + K_PRIOR);

    const adjHAtt = shrink(rawHAtt, hMP, homeBase);
    const adjHDef = shrink(rawHDef, hMP, awayBase);
    const adjAAtt = shrink(rawAAtt, aMP, awayBase);
    const adjADef = shrink(rawADef, aMP, homeBase);

    // 4. Relative Attack & Defense Strength Ratios (exact Dixon-Coles venue formulation)
    const homeAttackStrength = adjHAtt / homeBase;
    const awayDefenseWeakness = adjADef / homeBase;

    const awayAttackStrength = adjAAtt / awayBase;
    const homeDefenseWeakness = adjHDef / awayBase;

    // 5. Dampened 0-15 Form Momentum (±8% max swing so recent 5 games refine, not hijack, season data)
    const hPts = clampPts(homeFormPoints);
    const aPts = clampPts(awayFormPoints);

    const hFormMult = 1 + ((hPts - 7.5) / 7.5) * 0.08;
    const aFormMult = 1 + ((aPts - 7.5) / 7.5) * 0.08;

    const lambdaHome = Math.min(4.8, Math.max(0.2, homeAttackStrength * awayDefenseWeakness * homeBase * hFormMult));
    const lambdaAway = Math.min(4.8, Math.max(0.2, awayAttackStrength * homeDefenseWeakness * awayBase * aFormMult));

    // 6. Dixon-Coles Scoreline Matrix (0-8 goals) with bounded rho
    const factorial = (n) => {
      let r = 1;
      for (let i = 2; i <= n; i++) r *= i;
      return r;
    };

    const poissonProb = (lambda, k) => (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);

    const rho = -0.07;
    const dixonColesTau = (x, y, lh, la) => {
      if (x === 0 && y === 0) return Math.max(0.05, 1 - lh * la * rho);
      if (x === 0 && y === 1) return Math.max(0.05, 1 + lh * rho);
      if (x === 1 && y === 0) return Math.max(0.05, 1 + la * rho);
      if (x === 1 && y === 1) return Math.max(0.05, 1 - rho);
      return 1;
    };

    const maxGoals = 8;
    const matrix = [];
    let totalProb = 0;

    for (let h = 0; h <= maxGoals; h++) {
      for (let a = 0; a <= maxGoals; a++) {
        const p = poissonProb(lambdaHome, h) * poissonProb(lambdaAway, a) * dixonColesTau(h, a, lambdaHome, lambdaAway);
        matrix.push({ h, a, prob: p });
        totalProb += p;
      }
    }

    matrix.forEach((cell) => {
      cell.prob /= totalProb;
    });

    // 7. Aggregate All Core + Safety Markets
    let probHomeWin = 0;
    let probDraw = 0;
    let probAwayWin = 0;
    let probOver15 = 0;
    let probOver25 = 0;
    let probUnder25 = 0;
    let probBttsYes = 0;
    let topScore = { h: 1, a: 1, prob: 0 };

    for (const cell of matrix) {
      const { h, a, prob } = cell;
      if (h > a) probHomeWin += prob;
      else if (h === a) probDraw += prob;
      else probAwayWin += prob;

      if (h + a > 1.5) probOver15 += prob;
      if (h + a > 2.5) probOver25 += prob;
      if (h + a < 2.5) probUnder25 += prob;
      if (h > 0 && a > 0) probBttsYes += prob;

      if (prob > topScore.prob) {
        topScore = { h, a, prob };
      }
    }

    const probDouble1X = probHomeWin + probDraw;
    const probDoubleX2 = probAwayWin + probDraw;

    // Stricter probability gate: 58% Major Leagues, 63% Lower/Niche Leagues
    const minGate = leagueTier === "lower" ? 0.63 : 0.58;
    const smallSample = hMP < 7 || aMP < 7;

    const buildMarket = (key, label, prob) => {
      const fairOdds = prob > 0.001 ? Number((1 / prob).toFixed(2)) : 99.0;
      const bookieRaw = Number(bookieOdds[key]);
      const hasBookie = Number.isFinite(bookieRaw) && bookieRaw > 1.01;
      const evPercent = hasBookie ? Number(((prob * bookieRaw - 1) * 100).toFixed(1)) : null;

      // Quarter-Kelly stake percentage (capped at 3% bankroll max)
      let kellyStake = null;
      if (hasBookie && evPercent > 0) {
        const b = bookieRaw - 1;
        const fullKelly = (prob * b - (1 - prob)) / b;
        kellyStake = Number(Math.min(3.0, Math.max(0.25, fullKelly * 0.25 * 100)).toFixed(2));
      }

      const passesGate = prob >= minGate;
      const isPositiveEv = hasBookie && evPercent >= 3.0; // Require at least +3% real edge over vig
      const isTrapWarning = hasBookie && (evPercent > 18.0 || smallSample);

      return {
        key,
        label,
        prob: Number((prob * 100).toFixed(1)),
        fairOdds,
        bookieOdds: hasBookie ? bookieRaw : null,
        evPercent,
        kellyStake,
        passesGate,
        isValueBet: passesGate && isPositiveEv,
        isTrapWarning,
        trapReason: smallSample
          ? "Low MP (<7 games) — stats still noisy"
          : evPercent > 18.0
          ? "EV > +18% — verify injuries/rotations before betting"
          : null
      };
    };

    const markets = [
      buildMarket("homeWin", `${homeTeam} Win (1)`, probHomeWin),
      buildMarket("awayWin", `${awayTeam} Win (2)`, probAwayWin),
      buildMarket("double1X", `${homeTeam} or Draw (1X)`, probDouble1X),
      buildMarket("doubleX2", `${awayTeam} or Draw (X2)`, probDoubleX2),
      buildMarket("over15", "Over 1.5 Goals", probOver15),
      buildMarket("over25", "Over 2.5 Goals", probOver25),
      buildMarket("under25", "Under 2.5 Goals", probUnder25),
      buildMarket("bttsYes", "BTTS - Yes", probBttsYes)
    ];

    return res.status(200).json({
      matchup: `${homeTeam} vs ${awayTeam}`,
      minGatePercent: Math.round(minGate * 100),
      smallSample,
      homeFormPoints: hPts,
      awayFormPoints: aPts,
      xg: {
        home: Number(lambdaHome.toFixed(2)),
        away: Number(lambdaAway.toFixed(2)),
        total: Number((lambdaHome + lambdaAway).toFixed(2))
      },
      topScoreline: {
        score: `${topScore.h} - ${topScore.a}`,
        prob: Number((topScore.prob * 100).toFixed(1))
      },
      markets
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Prediction error" });
  }
}
