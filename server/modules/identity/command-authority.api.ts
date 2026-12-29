/**
 * Transaction-scoped command authority reader for `identity` (CI-03).
 * Deliberately free of database singletons; callers pass their active transaction executor.
 */
export { readPurchaseApproverName as readCommandActorName } from "./infrastructure/purchase-approval-access.repository";
export { readCommandAuthorityActor } from "./infrastructure/command-authority.repository";
export {
  commandAuthorityActorSchema,
  type CommandAuthorityActor,
} from "./domain/command-authority";
