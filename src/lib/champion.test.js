import { describe, it, expect } from "vitest";
import { seasonChampion } from "./champion";

// Championship tees LAST, so it is last in the array but bracketIdx 0.
const final = (locked) => ({
  week: 16, isPlayoff: true, locked,
  matches: [
    { team1: "c", team2: "d", bracketIdx: 1 },
    { team1: "a", team2: "b", bracketIdx: 0 },
  ],
});
const results = [
  { week: 16, team1Id: "c", team2Id: "d", matchWinnerId: "c" },
  { week: 16, team1Id: "a", team2Id: "b", matchWinnerId: "b", team1Points: 2, team2Points: 1 },
];

describe("seasonChampion", () => {
  it("is the winner of the championship match, not of the last tee time's neighbor", () => {
    expect(seasonChampion([final(true)], results)).toBe("b");
  });
  it("is nobody until the final week is finalized", () => {
    expect(seasonChampion([final(false)], results)).toBe(null);
  });
  it("is nobody without a result for the title match", () => {
    expect(seasonChampion([final(true)], [results[0]])).toBe(null);
  });
});
