// ══════════════════════════════════════════════════════════════
//  attest — who can attest a signed match card
// ══════════════════════════════════════════════════════════════
//
// League rule: ONE golfer from the other team attests. Falls back to any other
// present golfer in the match when the other team has nobody there, or when the
// signer is not one of the four (a commissioner signing for them).
//
// functions/index.js carries its own copy of this for the push recipients.

export function attesterPids({ signerPid, team1Pids, team2Pids, isAbsent = () => false }) {
  const present = [...team1Pids, ...team2Pids].filter(pid => pid && pid !== signerPid && !isAbsent(pid));
  const opponents = team1Pids.includes(signerPid) ? team2Pids
    : team2Pids.includes(signerPid) ? team1Pids
    : null;
  if (!opponents) return present;
  const presentOpponents = present.filter(pid => opponents.includes(pid));
  return presentOpponents.length ? presentOpponents : present;
}

// True when nobody is left who could attest, or one of them has.
export function isAttestedBy(pool, attestedBy) {
  return pool.length === 0 || pool.some(pid => (attestedBy || []).includes(pid));
}
