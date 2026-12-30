import { describe, it, expect } from "vitest";
import { attesterPids, isAttestedBy } from "./attest";

const teams = { team1Pids: ["a", "b"], team2Pids: ["c", "d"] };

describe("attesterPids", () => {
  it("is the other team, from either side", () => {
    expect(attesterPids({ signerPid: "a", ...teams })).toEqual(["c", "d"]);
    expect(attesterPids({ signerPid: "d", ...teams })).toEqual(["a", "b"]);
  });
  it("leaves out absent opponents", () => {
    expect(attesterPids({ signerPid: "a", ...teams, isAbsent: p => p === "c" })).toEqual(["d"]);
  });
  it("falls back to the partner when no opponent is there", () => {
    expect(attesterPids({ signerPid: "a", ...teams, isAbsent: p => p === "c" || p === "d" })).toEqual(["b"]);
  });
  it("is anyone present when the signer is not playing", () => {
    expect(attesterPids({ signerPid: "z", ...teams })).toEqual(["a", "b", "c", "d"]);
  });
});

describe("isAttestedBy", () => {
  it("needs one golfer from the pool", () => {
    expect(isAttestedBy(["c", "d"], [])).toBe(false);
    expect(isAttestedBy(["c", "d"], ["b"])).toBe(false);
    expect(isAttestedBy(["c", "d"], ["d"])).toBe(true);
  });
  it("is satisfied when nobody can attest", () => {
    expect(isAttestedBy([], [])).toBe(true);
  });
});
