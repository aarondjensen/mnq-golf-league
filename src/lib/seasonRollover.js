// ══════════════════════════════════════════════════════════════
//  seasonRollover — close one season and open the next
// ══════════════════════════════════════════════════════════════
//
// Keeps players, teams, course, settings, members and every hole score (the
// handicap history). Archives, then clears, what belongs to one season only:
// their doc ids are keyed by week number, so next year's week 1 would collide
// with this year's.
//
// `db` is passed in so this can be tested without Firestore.

export const ARCHIVE_COL = "league_season_archive";

// Cleared at rollover. Schedule goes last: while it survives, a failed run
// still looks like an open season and can simply be run again.
const CLEARED = [
  "league_match_results",
  "league_group_results",
  "league_ctp",
  "league_attendance",
  "league_schedule",
];

// First week's date as YYYY-MM-DD, for dating this season's rounds later.
export function seasonStartDate(schedule, season) {
  const first = [...schedule].sort((a, b) => a.week - b.week).find(w => w.date);
  const d = first ? new Date(`${first.date}, ${season}`) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${season}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Returns the new season's config. Throws, having deleted nothing, if the
// archive cannot be written; safe to run again after any later failure.
export async function startNewSeason({ db, filters, leagueId, season, config }) {
  // Archive the teams and players too: both change between seasons, and past
  // results are unreadable without them.
  const sources = [...CLEARED, "league_teams", "league_players"];
  const docs = {};
  for (const col of sources) docs[col] = await db.getStrict(col, filters);

  if (!docs.league_schedule.length) {
    const archived = await db.getStrict(ARCHIVE_COL, [...filters, { field: "season", op: "==", value: season }]);
    if (!archived.length) throw new Error(`There is no ${season} schedule to close.`);
  }

  const entry = (col, data) => ({ id: `${season}__${col}__${data.id}`, league_id: leagueId, season, col, data });
  const archive = sources.flatMap(col => docs[col].map(d => entry(col, d)));
  // customSeedWeeks is a nested array, which Firestore rejects.
  const { customSeedWeeks: _seeds, ...plainConfig } = config;
  const cfgId = config.id || `${leagueId}_config`;
  archive.push(entry("league_config", { ...plainConfig, id: cfgId }));
  await db.batchUpsert(ARCHIVE_COL, archive);

  for (const col of CLEARED) {
    if (await db.batchDelete(col, filters) === null) throw new Error("Some of last season couldn't be cleared.");
  }

  // Everyone starts the new season on the handicap they finished with.
  const players = docs.league_players
    .filter(p => p.handicapIndex !== undefined && p.handicapIndex !== null)
    .map(p => ({ id: p.id, startingHandicapIndex: p.handicapIndex }));
  if (players.length) await db.batchUpsert("league_players", players);

  const { lockedSeeds: _locked, ...kept } = plainConfig;
  const start = seasonStartDate(docs.league_schedule, season);
  // Which nine each week was played, for labelling this season's rounds once
  // its schedule is gone.
  const sides = Object.fromEntries(docs.league_schedule.filter(w => w.side).map(w => [w.week, w.side]));
  const next = {
    ...kept,
    id: cfgId,
    league_id: leagueId,
    season: season + 1,
    year: season + 1,
    seasonStarts: { ...(config.seasonStarts || {}), ...(start ? { [season]: start } : {}) },
    seasonSides: { ...(config.seasonSides || {}), ...(Object.keys(sides).length ? { [season]: sides } : {}) },
  };
  if (await db.set("league_config", next) === null) throw new Error("The new season couldn't be saved.");
  return next;
}
