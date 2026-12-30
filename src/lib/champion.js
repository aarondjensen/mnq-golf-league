// ══════════════════════════════════════════════════════════════
//  champion — who won the season
// ══════════════════════════════════════════════════════════════

import { isSeasonComplete } from "./seasonPhase";
import { orderByBracketIdx } from "./seeding";
import { isIndivGroupMatch } from "./matches";
import { bracketOutcome } from "./matchCalc";

// Team id of the champion, or null while the season is open. A league with no
// playoff weeks has no championship match, so it has no champion here.
export function seasonChampion(schedule, matchResults) {
  if (!isSeasonComplete(schedule)) return null;
  const playoffs = schedule.filter(w => w.isPlayoff === true && w.rainedOut !== true && w.matches?.length);
  if (!playoffs.length) return null;
  const final = playoffs.reduce((a, b) => (b.week > a.week ? b : a));
  // The array is tee order; bracket position 0 is the championship.
  const [title] = orderByBracketIdx(final.matches.filter(m => !m.isConsolation && !isIndivGroupMatch(m)));
  if (!title) return null;
  const result = (matchResults || []).find(r => r.week === final.week && r.team1Id === title.team1 && r.team2Id === title.team2);
  return bracketOutcome(result, title.team1, title.team2).winner;
}
