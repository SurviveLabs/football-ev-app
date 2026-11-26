export default function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  try {
    const {
      leagueTier = 'major',
      homeTeam = 'Home',
      awayTeam = 'Away',
      homeScored,
      homeConceded,
      awayScored,
      awayConceded,
      formWeight = 5,
      customLine = '',
      bookieOdds = {}
    } = req.body || {};

    const hScored = parseFloat(homeScored);
    const hConceded = parseFloat(homeConceded);
    const aScored = parseFloat(awayScored);
    const aConceded = parseFloat(awayConceded);
    const weight = Math.min(10, Math.max(1, parseFloat(formWeight) || 5));

    if ([hScored, hConceded, aScored, aConceded].some((v) => Number.isNaN(v) || v < 0)) {
      return res.status(400).json({ error: 'Please enter valid non-negative goal values for both teams.' });
    }

    // Recent Form Weight (1-10) shifts attack vs. opponent defense influence
    const attackInfluence = 0.45 + (weight / 10) * 0.15;
    const defenseInfluence = 1 - attackInfluence;

    // Pure Home/Away split mode: multipliers set to 1.0 to avoid double-counting venue edge
    const HOME_ADVANTAGE = 1.0;
    const AWAY_FACTOR = 1.0;

    const lambdaHome = Math.max(
      0.05,
      ((hScored * attackInfluence) + (aConceded * defenseInfluence)) * HOME_ADVANTAGE
    );
    const lambdaAway = Math.max(
      0.05,
      ((aScored * attackInfluence) + (hConceded * defenseInfluence)) * AWAY_FACTOR
    );

    // Dixon-Coles parameters
    const RHO = -0.11;
    const MAX_GOALS = 8;

    function poissonPMF(k, lambda) {
      let logP = -lambda + k * Math.log(lambda);
      for (let i = 2; i <= k; i++) {
        logP -= Math.log(i);
      }
      return Math.exp(logP);
    }

    function dixonColesTau(x, y, muH, muA, rho) {
      if (x === 0 && y === 0) return Math.max(0, 1 - muH * muA * rho);
      if (x === 0 && y === 1) return Math.max(0, 1 + muH * rho);
      if (x === 1 && y === 0) return Math.max(0, 1 + muA * rho);
      if (x === 1 && y === 1) return Math.max(0, 1 - rho);
      return 1;
    }

    // Build scoreline probability matrix (0..8 goals per side)
    const matrix = [];
    let matrixSum = 0;
    let topScore = { score: '0 - 0', prob: 0 };

    for (let h = 0; h <= MAX_GOALS; h++) {
      const row = [];
      const pH = poissonPMF(h, lambdaHome);
      for (let a = 0; a <= MAX_GOALS; a++) {
        const pA = poissonPMF(a, lambdaAway);
        const tau = dixonColesTau(h, a, lambdaHome, lambdaAway, RHO);
        const prob = pH * pA * tau;
        row.push(prob);
        matrixSum += prob;
        if (prob > topScore.prob) {
          topScore = { score: `${h} - ${a}`, prob };
        }
      }
      matrix.push(row);
    }

    // Normalize matrix so total probability equals 1.0
    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        matrix[h][a] /= matrixSum;
      }
    }
    const normalizedTopProb = topScore.prob / matrixSum;

    // Aggregate market probabilities
    let probHomeWin = 0;
    let probDraw = 0;
    let probAwayWin = 0;
    let probBTTSYes = 0;
    let probOver15 = 0;
    let probUnder25 = 0;

    const parsedLine = parseFloat(customLine);
    const hasCustomLine = !Number.isNaN(parsedLine) && parsedLine > 0;
    let probCustomOver = 0;
    let probCustomUnder = 0;

    for (let h = 0; h <= MAX_GOALS; h++) {
      for (let a = 0; a <= MAX_GOALS; a++) {
        const p = matrix[h][a];
        const totalGoals = h + a;

        if (h > a) probHomeWin += p;
        else if (h === a) probDraw += p;
        else probAwayWin += p;

        if (h > 0 && a > 0) probBTTSYes += p;
        if (totalGoals > 1.5) probOver15 += p;
        if (totalGoals < 2.5) probUnder25 += p;

        if (hasCustomLine) {
          if (totalGoals > parsedLine) probCustomOver += p;
          if (totalGoals < parsedLine) probCustomUnder += p;
        }
      }
    }

    const probGate = leagueTier === 'lower' ? 60 : 55;

    function buildMarket(key, label, rawProb, oddInput) {
      const probPct = Number((rawProb * 100).toFixed(1));
      const fairOdds = rawProb > 0.0001 ? 1 / rawProb : 99.99;
      const oddVal = parseFloat(oddInput);
      const validOdd = !Number.isNaN(oddVal) && oddVal > 1;
      const evPct = validOdd ? Number((((rawProb * oddVal) - 1) * 100).toFixed(1)) : null;
      const meetsGate = probPct >= probGate;
      const isPositiveEV = validOdd && evPct > 0 && meetsGate;

      return {
        key,
        label,
        probability: probPct,
        fairOdds: Number(fairOdds.toFixed(2)),
        bookieOdds: validOdd ? oddVal : null,
        evPercent: evPct,
        meetsGate,
        isPositiveEV
      };
    }

    const markets = [
      buildMarket('1', `${homeTeam} Win (1)`, probHomeWin, bookieOdds['1']),
      buildMarket('X', 'Draw (X)', probDraw, bookieOdds['X']),
      buildMarket('2', `${awayTeam} Win (2)`, probAwayWin, bookieOdds['2']),
      buildMarket('BTTS_YES', 'BTTS - Yes', probBTTSYes, bookieOdds['BTTS_YES'])
    ];

    if (hasCustomLine) {
      markets.push(
        buildMarket('CUSTOM_OVER', `Over ${parsedLine} Goals`, probCustomOver, bookieOdds['CUSTOM_OVER']),
        buildMarket('CUSTOM_UNDER', `Under ${parsedLine} Goals`, probCustomUnder, bookieOdds['CUSTOM_UNDER'])
      );
    } else {
      markets.push(
        buildMarket('OVER_15', 'Over 1.5 Goals', probOver15, bookieOdds['OVER_15']),
        buildMarket('UNDER_25', 'Under 2.5 Goals', probUnder25, bookieOdds['UNDER_25'])
      );
    }

    return res.status(200).json({
      match: {
        homeTeam,
        awayTeam,
        leagueTier,
        probGate,
        formWeight: weight,
        mode: 'home-away-splits-1.0'
      },
      expectedGoals: {
        home: Number(lambdaHome.toFixed(2)),
        away: Number(lambdaAway.toFixed(2)),
        total: Number((lambdaHome + lambdaAway).toFixed(2))
      },
      mostLikelyScore: {
        score: topScore.score,
        probability: Number((normalizedTopProb * 100).toFixed(1))
      },
      markets
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Unexpected server error.' });
  }
}
