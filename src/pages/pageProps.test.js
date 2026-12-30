// Every page takes its data and its writers as props from App. A prop that App
// forgets to pass is invisible to lint and to the build, and only throws when
// somebody presses the button that uses it — which is how season generation and
// rain-outs came to ship broken (applyScheduleOps).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import process from "node:process";
import { resolve } from "node:path";

const read = (p) => readFileSync(resolve(process.cwd(), "src", p), "utf8");
const app = read("App.jsx");

const PAGES = [
  ["LiveScoringView", "pages/Scoring.jsx"],
  ["ScheduleView", "pages/Schedule.jsx"],
  ["StandingsView", "pages/Standings.jsx"],
  ["StatsView", "pages/Stats.jsx"],
  ["PlayersView", "pages/Players.jsx"],
  ["CTPView", "pages/CTP.jsx"],
  ["NotificationsSettings", "pages/NotificationsSettings.jsx"],
];

const declared = (file) => {
  const m = read(file).match(/export default function \w+\(\{([^}]*)\}\)/);
  return m[1].split(",").map(s => s.trim().split(/[\s:=]/)[0]).filter(Boolean);
};

const passed = (tag) => {
  const line = app.split("\n").find(l => l.includes(`<${tag} `));
  return new Set([...line.matchAll(/ (\w+)=\{/g)].map(m => m[1]));
};

describe("App passes every prop its pages declare", () => {
  it.each(PAGES)("%s", (tag, file) => {
    const given = passed(tag);
    expect(declared(file).filter(p => !given.has(p))).toEqual([]);
  });

  it("AdminView gets everything it reads off props", () => {
    const admin = read("pages/Admin.jsx");
    const start = admin.indexOf("export default function AdminView(props)");
    const body = admin.slice(start, admin.indexOf("\nfunction AdminPlayers"));
    const destructured = body.match(/const \{([^}]*)\} = props;/)[1].split(",").map(s => s.trim()).filter(Boolean);
    const dotted = [...body.matchAll(/props\.(\w+)/g)].map(m => m[1]);
    const given = passed("AdminView");
    expect([...new Set([...destructured, ...dotted])].filter(p => !given.has(p))).toEqual([]);
  });
});
