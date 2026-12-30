import { describe, it, expect } from "vitest";
import { startNewSeason, seasonStartDate, ARCHIVE_COL } from "./seasonRollover";

function fakeDb(seed, { failArchive = false } = {}) {
  const store = structuredClone(seed);
  const log = [];
  return {
    store, log,
    getStrict: async (col) => store[col] || [],
    batchUpsert: async (col, items) => {
      if (failArchive && col === ARCHIVE_COL) throw new Error("permission-denied");
      log.push(`upsert ${col}`);
      const byId = new Map((store[col] || []).map(d => [d.id, d]));
      items.forEach(d => byId.set(d.id, { ...byId.get(d.id), ...d }));
      store[col] = [...byId.values()];
    },
    batchDelete: async (col) => { log.push(`delete ${col}`); store[col] = []; return true; },
    set: async (col, d) => { log.push(`set ${col}`); store[col] = [d]; return d; },
  };
}

const seed = {
  league_schedule: [{ id: "L_w1", week: 1, date: "Apr 21", side: "front" }],
  league_match_results: [{ id: "L_w1_a_b", week: 1 }],
  league_teams: [{ id: "a" }],
  league_players: [{ id: "p1", handicapIndex: 4, startingHandicapIndex: 7 }],
  league_hole_scores: [{ id: "h", season: 2026 }],
};
const config = { id: "L_config", season: 2026, lockedSeeds: { a: 1 }, customSeedWeeks: [[[1, 2]]], inviteCode: "X" };
const run = (db) => startNewSeason({ db, filters: [], leagueId: "L", season: 2026, config });

describe("startNewSeason", () => {
  it("archives before it deletes, and keeps hole scores and teams", async () => {
    const db = fakeDb(seed);
    const next = await run(db);
    expect(db.log[0]).toBe(`upsert ${ARCHIVE_COL}`);
    expect(db.store.league_schedule).toEqual([]);
    expect(db.store.league_match_results).toEqual([]);
    expect(db.store.league_hole_scores).toHaveLength(1);
    expect(db.store.league_teams).toHaveLength(1);
    expect(db.store[ARCHIVE_COL].map(d => d.col)).toContain("league_match_results");
    expect(next).toMatchObject({ season: 2027, year: 2027, inviteCode: "X", seasonStarts: { 2026: "2026-04-21" }, seasonSides: { 2026: { 1: "front" } } });
    expect(next.lockedSeeds).toBeUndefined();
    expect(db.store.league_players[0].startingHandicapIndex).toBe(4);
  });

  it("deletes nothing when the archive can't be written", async () => {
    const db = fakeDb(seed, { failArchive: true });
    await expect(run(db)).rejects.toThrow("permission-denied");
    expect(db.log).toEqual([]);
    expect(db.store.league_schedule).toHaveLength(1);
  });

  it("refuses to close a season that was never scheduled", async () => {
    const db = fakeDb({ ...seed, league_schedule: [] });
    await expect(run(db)).rejects.toThrow("no 2026 schedule");
    expect(db.log).toEqual([]);
  });
});

describe("seasonStartDate", () => {
  it("is null without dated weeks", () => {
    expect(seasonStartDate([], 2026)).toBe(null);
  });
});
