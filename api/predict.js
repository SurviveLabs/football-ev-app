export default function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const {
      leagueTier = "major",
      homeTeam = "Home Team",
      awayTeam = "Away Team",
      inputMode = "raw",
      homeMatches = 10,
      awayMatches = 10,
      homeScored = 15,
      homeConceded = 10,
      awayScored = 12,
      awayConceded = 13,
      homeAvgScored,
      homeAvgConceded,
      awayAvgScored,
      awayAvgConceded,
      formWeight = 7.5,
      bookieOdds = {}
    } = req.body || {};

    let hAttRaw, hDefRaw, aAttRaw, aDefRaw;

    if (inputMode === "raw") {
      const hm = Math.max(1, Number(homeMatches) || 1);
      const am = Math.max(1, Number(awayMatches) || 1);
      hAttRaw = Math.max(0.05, (Number(homeScored) || 0) / hm);
      hDefRaw = Math.max(0.05, (Number(homeConceded) || 0) / hm);
      aAttRaw = Math.max(0.05, (Number(awayScored) || 0) / am);
      aDefRaw = Math.max(0.05, (Number(awayConceded) || 0) / am);
    } else {
      hAttRaw = Math.max(0.05, Number(homeAvgScored) || 0);
      hDefRaw = Math.max(0.05, Number(homeAvgConceded) || 0);
      aAttRaw = Math.max(0.05, Number(awayAvgScored) || 0);
      aDefRaw = Math.max(0.05, Number(awayAvgConceded) || 0);
    }

    // 0-15 Form Points scale: 0 pts = 0.425, 7.5 pts (neutral) = 0.50, 15 pts = 0.575
    const clampedPoints = Math.min(15, Math.max(0, Number(formWeight)));
    const safePoints = Number.isFinite(clampedPoints) ? clampedPoints : 7.5;
    const attackBias = 0.5 + (safePoints - 7.5) * 0.01;
    const defenseBias = 1 - attackBias;

    // Pure Home/Away split multipliers (1.0) to avoid double-counting venue effects
    const HOME_ADVANTAGE = 1.0;
    const AWAY_FACTOR = 1.0;

    // Blend attack scoring strength with opponent conceding pressure
    const homeAttackStrength = attackBias * hAttRaw + defenseBias * aDefRaw;
    const awayAttackStrength = attackBias * aAttRaw + defenseBias * hDefRaw;

    // League baseline average per team (~1.35 goals)
    const LEAGUE_AVG = 1.35;
    const lambdaHome = Math.min(6.5, Math.max(0.15, (homeAttackStrength / LEAGUE_AVG) * LEAGUE_AVG * HOME_ADVANTAGE));
    const lambdaAway = Math.min(6.5, Math.max(0.15, (awayAttackStrength / LEAGUE_AVG) * LEAGUE_AVG * AWAY_FACTOR));

    // Poisson helper
    const factorial = (n) => {
      let r = 1;
      for (let i = 2; i <= n; i++) r *= i;
      return r;
    };

    const poissonProb = (lambda, k) => {
      return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);
    };

    // Dixon-Coles low-score correlation adjustment (tau)
    const rho = -0.06;
    const dixonColesTau = (x, y, lh, la) => {
      if (x === 0 && y === 0) return Math.max(0.01, 1 - lh * la * rho);
      if (x === 0 && y === 1) return Math.max(0.01, 1 + lh * rho);
      if (x === 1 && y === 0) return Math.max(0.01, 1 + la * rho);
      if (x === 1 && y === 1) return Math.max(0.01, 1 - rho);
      return 1;
    };

    const maxGoals = 7;
    const matrix = [];
    let totalProb = 0;

    for (let h = 0; h <= maxGoals; h++) {
      for (let a = 0; a <= maxGoals; a++) {
        const baseP = poissonProb(lambdaHome, h) * poissonProb(lambdaAway, a);
        const adjP = baseP * dixonColesTau(h, a, lambdaHome, lambdaAway);
        matrix.push({ h, a, prob: adjP });
        totalProb += adjP;
      }
    }

    // Normalize probabilities so matrix sums to 1.0
    matrix.forEach((cell) => {
      cell.prob = cell.prob / totalProb;
    });

    let probHomeWin = 0;
    let probDraw = 0;
    let probAwayWin = 0;
    let probOver15 = 0;
    let probUnder25 = 0;
    let probBttsYes = 0;
    let topScore = { h: 1, a: 1, prob: 0 };

    for (const cell of matrix) {
      const { h, a, prob } = cell;
      if (h > a) probHomeWin += prob;
      else if (h === a) probDraw += prob;
      else probAwayWin += prob;

      if (h + a > 1.5) probOver15 += prob;
      if (h + a < 2.5) probUnder25 += prob;
      if (h > 0 && a > 0) probBttsYes += prob;

      if (prob > topScore.prob) {
        topScore = { h, a, prob };
      }
    }

    const minGate = leagueTier === "lower" ? 0.6 : 0.55;

    const buildMarket = (key, label, prob) => {
      const fairOdds = prob > 0.001 ? Number((1 / prob).toFixed(2)) : 99.0;
      const bookieRaw = Number(bookieOdds[key]);
      const hasBookie = Number.isFinite(bookieRaw) && bookieRaw > 1;
      const evPercent = hasBookie ? Number(((prob * bookieRaw - 1) * 100).toFixed(1)) : null;
      const passesGate = prob >= minGate;
      const isPositiveEv = hasBookie && evPercent > 0;

      return {
        key,
        label,
        prob: Number((prob * 100).toFixed(1)),
        fairOdds,
        bookieOdds: hasBookie ? bookieRaw : null,
        evPercent,
        passesGate,
        isValueBet: passesGate && isPositiveEv
      };
    };

    const markets = [
      buildMarket("under25", "Under 2.5 Goals", probUnder25),
      buildMarket("over15", "Over 1.5 Goals", probOver15),
      buildMarket("homeWin", `${homeTeam} Win (1)`, probHomeWin),
      buildMarket("draw", "Draw (X)", probDraw),
      buildMarket("awayWin", `${awayTeam} Win (2)`, probAwayWin),
      buildMarket("bttsYes", "BTTS - Yes", probBttsYes)
    ];

    return res.status(200).json({
      matchup: `${homeTeam} vs ${awayTeam}`,
      leagueTier,
      minGatePercent: Math.round(minGate * 100),
      formPoints: safePoints,
      derivedAverages: {
        homeScored: Number(hAttRaw.toFixed(2)),
        homeConceded: Number(hDefRaw.toFixed(2)),
        awayScored: Number(aAttRaw.toFixed(2)),
        awayConceded: Number(aDefRaw.toFixed(2))
      },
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
