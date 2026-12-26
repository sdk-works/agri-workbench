/** Build an additive rollout for a reviewed snapshot of internal AI accounts. */
export function planLegacyGreenhouseGrants(users, existing, {tenant, companyId}) {
  if (!tenant || !companyId) throw new Error("Explicit source tenant and destination company required");
  const saved = new Map(existing.map(row => [row.aiUserId, row]));
  const seen = new Set();
  return users.flatMap(user => {
    if (user.tenant !== tenant || user.active !== true || user.identity_source === "unified") return [];
    if (!user.id || seen.has(user.id)) throw new Error("Invalid or duplicate legacy user ID");
    seen.add(user.id);
    const prior = saved.get(user.id);
    if (prior) {
      if (prior.companyId !== companyId) throw new Error("Existing company assignment conflicts");
      return [];
    }
    return [{aiUserId:user.id, companyId, greenhouseRead:true, greenhouseIds:null}];
  });
}
