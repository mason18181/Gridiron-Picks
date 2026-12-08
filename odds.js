const { pool } = require('./db');
const { abbrForTeamName } = require('./teams');

const BASE = 'https://api.the-odds-api.com/v4/sports/americanfootball_nfl';
const PREFERRED_BOOKS = ['draftkings', 'fanduel', 'betmgm'];

function pickBookmaker(bookmakers) {
  if (!bookmakers || !bookmakers.length) return null;
  for (const key of PREFERRED_BOOKS) {
    const found = bookmakers.find(b => b.key === key);
    if (found) return found;
  }
  return bookmakers[0];
}

// Pulls current spreads for all upcoming NFL games and stores them tagged
// under the given league "week" number (the host decides which week these
// games belong to — the API itself doesn't label NFL week numbers).
// The odds endpoint returns every upcoming game it currently has lines
// for with no date filtering at all — if sportsbooks have posted lines
// further out than just the immediate week (which they sometimes do),
// those get returned right alongside this week's games. Restricting to a
// near-term window is what keeps a genuinely future game (or any other
// anomalous entry) from getting mislabeled as "this week."
async function syncWeekOdds(week) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) throw new Error('ODDS_API_KEY is not set');

  const url = `${BASE}/odds?regions=us&markets=spreads&oddsFormat=american&apiKey=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Odds API error ${res.status}: ${text}`);
  }
  const events = await res.json();

  // Scoped to one NFL week (Thursday through Monday, ~5 days) anchored to
  // the earliest game actually being returned — not to today's date. A
  // window based on "today's calendar week" only works if you happen to
  // sync during the same week the games are played; syncing ahead of time
  // (days or over a week before kickoff) broke it completely, since
  // "today's Monday" has nothing to do with when the games actually are.
  const nowMs = Date.now();
  const upcoming = events.filter(ev => new Date(ev.commence_time).getTime() >= nowMs);
  const earliestMs = upcoming.length ? Math.min(...upcoming.map(ev => new Date(ev.commence_time).getTime())) : null;
  const windowEndMs = earliestMs !== null ? earliestMs + 6 * 24 * 60 * 60 * 1000 : nowMs; // 6 days: enough margin that a Monday game kicking off even a few hours later than the anchor Thursday game still lands inside the window, while still safely short of the following week's Thursday (7 days out)
  const inWindow = events.filter(ev => {
    const t = new Date(ev.commence_time).getTime();
    return t >= nowMs && t <= windowEndMs;
  });
  const skippedFarFuture = events.length - inWindow.length;

  const rows = [];
  let noBookmaker = 0, noMarket = 0;
  const unmappedTeamNames = [];
  for (const ev of inWindow) {
    const book = pickBookmaker(ev.bookmakers);
    if (!book) { noBookmaker++; continue; }
    const market = book.markets.find(m => m.key === 'spreads');
    if (!market) { noMarket++; continue; }

    const homeAbbr = abbrForTeamName(ev.home_team);
    const awayAbbr = abbrForTeamName(ev.away_team);
    if (!homeAbbr) unmappedTeamNames.push(ev.home_team);
    if (!awayAbbr) unmappedTeamNames.push(ev.away_team);
    if (!homeAbbr || !awayAbbr) continue;

    for (const outcome of market.outcomes) {
      const abbr = abbrForTeamName(outcome.name);
      if (!abbr) continue;
      const opponent = abbr === homeAbbr ? awayAbbr : homeAbbr;
      rows.push({
        team: abbr,
        opponent,
        spread: outcome.point,
        commence_time: ev.commence_time,
      });
    }
  }

  for (const r of rows) {
    await pool.query(
      `INSERT INTO weekly_odds (week, team, opponent, spread, commence_time)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (week, team) DO UPDATE
       SET opponent = EXCLUDED.opponent, spread = EXCLUDED.spread, commence_time = EXCLUDED.commence_time`,
      [week, r.team, r.opponent, r.spread, r.commence_time]
    );
  }

  return {
    written: rows.length,
    diagnostics: {
      rawEventCount: events.length,
      windowStart: new Date(nowMs).toISOString(),
      windowEnd: new Date(windowEndMs).toISOString(),
      firstRawEvent: events[0] ? { commence_time: events[0].commence_time, matchup: `${events[0].away_team} @ ${events[0].home_team}` } : null,
      inWindowCount: inWindow.length,
      skippedFarFuture,
      noBookmaker,
      noMarket,
      unmappedTeamNames: [...new Set(unmappedTeamNames)],
    },
  };
}

// ESPN's CDN (Akamai) answers a bare, header-less request from a server with
// "403 Access Denied". Send browser-style headers, and if one ESPN host still
// refuses, try the others. The thrown error names every attempt so the Host
// page can show exactly what happened.
const ESPN_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://www.espn.com/',
  'Origin': 'https://www.espn.com',
};

async function fetchEspnScoreboard(week) {
  const now = new Date();
  const year = now.getUTCMonth() <= 1 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const qs = `dates=${year}&seasontype=2&week=${week}`;
  const attempts = [
    { name: 'site.api.espn.com', url: `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?${qs}`, pick: d => d },
    { name: 'site.web.api.espn.com', url: `https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?${qs}`, pick: d => d },
    { name: 'cdn.espn.com', url: `https://cdn.espn.com/core/nfl/scoreboard?xhr=1&year=${year}&seasontype=2&week=${week}`, pick: d => d && d.content && d.content.sbData },
  ];
  const errors = [];
  for (const a of attempts) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(a.url, { headers: ESPN_HEADERS, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) { errors.push(`${a.name}: HTTP ${res.status}`); continue; }
      const data = a.pick(await res.json());
      if (data && Array.isArray(data.events)) return data;
      errors.push(`${a.name}: unexpected response shape`);
    } catch (e) {
      errors.push(`${a.name}: ${e.name === 'AbortError' ? 'timed out' : e.message}`);
    }
  }
  throw new Error(`ESPN scoreboard unreachable for week ${week} — ${errors.join('; ')}`);
}

// Pulls final scores for a given NFL week from ESPN's public scoreboard.
// Switched from The Odds API's /scores endpoint, which is hard-capped by
// the provider at 3 days back (confirmed in their own docs) — by the time
// our weekly automation runs on the closing Tuesday, an early-week game
// (a Wednesday opener, or even a normal Thursday game) is already 5-6+
// days old and silently never comes back. ESPN's scoreboard is queried by
// week number directly, not a rolling day window, so it has no such
// limit — and it's free, with no API key required.
async function syncWeekResults(week) {
  const now = new Date();
  // NFL "season year" is the year the season started — games in Jan/Feb
  // still belong to the season that began the previous September.
  const seasonYear = now.getUTCMonth() <= 1 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();

  const data = await fetchEspnScoreboard(week);

  let written = 0;
  for (const event of data.events || []) {
    const competition = event.competitions && event.competitions[0];
    if (!competition) continue;
    const statusType = competition.status && competition.status.type;
    if (!statusType || !statusType.completed) continue; // only record finished games

    const competitors = competition.competitors || [];
    if (competitors.length !== 2) continue;
    // A tied final has no winner:true on either side. House rule: a tie
    // counts as a loss for both teams, which the W/L mapping below yields.

    for (const c of competitors) {
      const abbr = abbrForTeamName(c.team && c.team.displayName);
      if (!abbr) continue;
      const result = c.winner === true ? 'W' : 'L';
      await pool.query(
        `INSERT INTO weekly_results (week, team, result) VALUES ($1,$2,$3)
         ON CONFLICT (week, team) DO UPDATE SET result = EXCLUDED.result`,
        [week, abbr, result]
      );
      written++;
    }
  }
  return written;
}

// Stores final scores (both sides) for completed games into game_results,
// which feeds the matchup info pop-up. Fetches any week from 1 up to
// throughWeek that has no rows yet, and always re-fetches the two most recent
// weeks so late finishers are picked up. Returns the number of rows written.
async function syncGameHistory(throughWeek) {
  const now = new Date();
  const seasonYear = now.getUTCMonth() <= 1 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const have = new Set((await pool.query('SELECT DISTINCT week FROM game_results')).rows.map(r => r.week));
  const weeks = [];
  for (let w = 1; w <= throughWeek; w++) {
    if (!have.has(w) || w >= throughWeek - 1) weeks.push(w);
  }

  let written = 0;
  for (const week of weeks) {
    const data = await fetchEspnScoreboard(week);
    for (const event of data.events || []) {
      const competition = event.competitions && event.competitions[0];
      if (!competition) continue;
      const statusType = competition.status && competition.status.type;
      if (!statusType || !statusType.completed) continue;
      const comps = competition.competitors || [];
      if (comps.length !== 2) continue;
      const parsed = comps.map(c => ({
        abbr: abbrForTeamName(c.team && c.team.displayName),
        score: parseInt(c.score, 10),
        winner: c.winner === true,
      }));
      if (parsed.some(p => !p.abbr || Number.isNaN(p.score))) continue;
      for (let i = 0; i < 2; i++) {
        const me = parsed[i], opp = parsed[1 - i];
        const result = me.score === opp.score ? 'T' : (me.winner ? 'W' : 'L');
        await pool.query(
          `INSERT INTO game_results (week, team, opponent, team_score, opp_score, result)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (week, team) DO UPDATE
           SET opponent=EXCLUDED.opponent, team_score=EXCLUDED.team_score, opp_score=EXCLUDED.opp_score, result=EXCLUDED.result`,
          [week, me.abbr, opp.abbr, me.score, opp.score, result]
        );
        written++;
      }
    }
  }
  return written;
}

module.exports = { syncWeekOdds, syncWeekResults, syncGameHistory };
