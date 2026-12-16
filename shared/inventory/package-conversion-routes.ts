export type ExclusivePackageOutput = { sourceVariantId: number; destinationVariantId: number };
type Edge = ExclusivePackageOutput & { authorityState: "allowed" | "blocked" };

/** Compute legal edges' reachability once; self stock is not a conversion. */
export function packageConversionRoutes(paths: readonly Edge[], sourceVariantId: number): Map<number, number[]> {
  const adjacency = new Map<number, number[]>();
  for (const path of paths) {
    if (path.authorityState !== "allowed") continue;
    const next = adjacency.get(path.sourceVariantId) ?? [];
    next.push(path.destinationVariantId);
    adjacency.set(path.sourceVariantId, next);
  }
  const seen = new Set([sourceVariantId]);
  const routes = new Map<number, number[]>();
  const queue = [[sourceVariantId]];
  for (let i = 0; i < queue.length; i++) {
    const route = queue[i]!;
    for (const next of adjacency.get(route[route.length - 1]!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      const step = [...route, next];
      routes.set(next, step);
      queue.push(step);
    }
  }
  return routes;
}

export function exclusivePackageOutputConflicts(paths: readonly Edge[], limits: readonly ExclusivePackageOutput[]) {
  return limits.flatMap(limit => [...packageConversionRoutes(paths, limit.sourceVariantId)]
    .filter(([destination]) => destination !== limit.destinationVariantId).map(([, route]) => route));
}
