// Mechanical version of AUTONOMY.md. The user sets the level in dlm.config.json; this only decides "where this item goes".
//   L0 ask the user on every merge
//   L1 scripts all green and the Verifier has no objection -> automatic; on ABSTAIN -> ask the user
//   L2 ABSTAIN goes to the Critic; a lateral child node within the parent node's scope is approved automatically;
//      a prereq child outside it goes to the Critic
// Always left to the user: a new top-level feature, contract major, the rules layer, budget, any @e2e hand trial.

// shared nodes (cross-cutting changes such as log, config, contracts) have the widest impact; with no accept command there is no machine acceptance,
// so they are never merged automatically at any level, and at least pass the Critic or the user.

export function acceptRoute({ level, summary, tier, criticAvailable, kind, hasAccept = true }) {
  if (!summary.ok) return 'reject';
  if (level === 0) return 'user';
  const unverifiedShared = kind === 'shared' && !hasAccept;
  const needsSecondOpinion = summary.abstains.length > 0 || tier === 'strict' || unverifiedShared;
  if (!needsSecondOpinion) return 'accept';
  if (level >= 2 && criticAvailable) return 'critic';
  return 'user';
}

// v4.13 real run: the integration node's worker found that v1's endings could not be reached in the headless world and
// proposed a prereq outside its own scope (an integration node owns only its scripts). dlm recommended "no, finish in
// the original scope", which the worker had just said is impossible, so following the recommendation was a dead end.
// A prereq is what the parent cannot finish without: recommend yes and say the user should look at owns.
// A followup child outside the parent's scope is extra work that grows the plan: still recommend no.
export function spawnRecommendation({ contained, relation }) {
  if (contained) return { recommendation: 'yes', reason: '範圍在父節點之內' };
  if (relation === 'prereq') {
    return { recommendation: 'yes', reason: '父節點沒有它做不完(prereq);子節點要寫父節點範圍以外的路徑,批准前看一下 owns 合不合理' };
  }
  return { recommendation: 'no', reason: '子節點要寫父節點範圍以外的路徑,而且不是父節點的前置條件' };
}

// v4.13 real run: the user turned on L2 ("follow the AI's advice") and still had to answer an out-of-scope prereq by hand.
// At L2 with a Critic, a prereq outside the parent's scope goes to the Critic (a followup still grows the plan: the user).
// Loop guard: once the Critic has ruled on a spawn from this node, or the user has answered one, the next goes to the user.
export function spawnRoute({ level, contained, relation = 'prereq', criticAvailable = false, ruledBefore = false }) {
  if (level >= 2 && contained) return 'auto';
  if (level >= 2 && criticAvailable && relation === 'prereq' && !ruledBefore) return 'critic';
  return 'user';
}

export function escalationRoute({ level, criticAvailable }) {
  return level >= 2 && criticAvailable ? 'critic' : 'user';
}
