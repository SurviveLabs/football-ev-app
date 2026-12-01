export default function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const {
      leagueTier = "major",
      homeTeam = "Home Team",
      awayTeam = "Away Team",
      homeAvgScored = 1.5,
      homeAvgConceded = 1.0,
      awayAvgScored = 1.2,
      awayAvgConceded = 1.3,
      homeFormPoints = 7.5,
      awayFormPoints = 7.5,
      bookieOdds = {}
    } = req.body || {};

    // Clamp per-game averages safely
    const hAtt = Math.min(5.0, Math.max(0.1, Number(homeAvgScored) || 0.1));
    const hDef = Math.min(5.0, Math.max(0.1, Number(homeAvgConceded) || 0.1));
    const aAtt = Math.min(5.0, Math.max(0.1, Number(awayAvgScored) || 0.1));
    const aDef = Math.min(5.0, Math.max(0.1, Number(awayAvgConceded) || 0.1));

    // Estimate realistic league baseline from the 4 team averages (bounded 1.05 - 1.75)
    const rawPoolAvg = (hAtt + hDef + aAtt + aDef) / 4;
    const LEAGUE_AVG = Math.min(1.75, Math.max(1.05, rawPoolAvg));

    // 0-15 Form Points -> ±12% momentum multiplier (0 pts = 0.88x, 7.5 pts = 1.00x, 15 pts = 1.12x)
    const clampPts = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(15, Math.max(0, n)) : 7.5;
    };

    const hPts = clampPts(homeFormPoints);
    const aPts = clampPts(awayFormPoints);

    const hFormMult = 1 + ((hPts - 7.5) / 7.5) * 0.12;
    const aFormMult = 1 + ((aPts - 7.5) / 7.5) * 0.12;

    // True multiplicative Poisson using Home/Away split averages (no double venue multiplier)
    const rawLambdaHome = ((hAtt * aDef) / LEAGUE_AVG) * hFormMult;
    const rawLambdaAway = ((aAtt * hDef) / LEAGUE_AVG) * aFormMult;

    const lambdaHome = Math.min(5.5, Math.max(0.15, rawLambdaHome));
    const lambdaAway = Math.min(5.5, Math.max(0.15, rawLambdaAway));

    const factorial = (n) => {
      let r = 1;
      for (let i = 2; i <= n; i++) r *= i;
      return r;
    };

    const poissonProb = (lambda, k) => (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);

    // Dixon-Coles low-score correlation adjustment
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
        const p = poissonProb(lambdaHome, h) * poissonProb(lambdaAway, a) * dixonColesTau(h, a, lambdaHome, lambdaAway);
        matrix.push({ h, a, prob: p });
        totalProb += p;
      }
    }

    matrix.forEach((cell) => {
      cell.prob /= totalProb;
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
      const isTrapWarning = hasBookie && evPercent > 30;

      return {
        key,
        label,
        prob: Number((prob * 100).toFixed(1)),
        fairOdds,
        bookieOdds: hasBookie ? bookieRaw : null,
        evPercent,
        passesGate,
        isValueBet: passesGate && isPositiveEv,
        isTrapWarning
      };
    };

    const markets = [
      buildMarket("homeWin", `${homeTeam} Win (1)`, probHomeWin),
      buildMarket("draw", "Draw (X)", probDraw),
      buildMarket("awayWin", `${awayTeam} Win (2)`, probAwayWin),
      buildMarket("under25", "Under 2.5 Goals", probUnder25),
      buildMarket("over15", "Over 1.5 Goals", probOver15),
      buildMarket("bttsYes", "BTTS - Yes", probBttsYes)
    ];

    return res.status(200).json({
      matchup: `${homeTeam} vs ${awayTeam}`,
      minGatePercent: Math.round(minGate * 100),
      leagueAvgUsed: Number(LEAGUE_AVG.toFixed(2)),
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
