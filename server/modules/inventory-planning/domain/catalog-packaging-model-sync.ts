import { isInventoryManagedVariant } from "@shared/catalog/variant-inventory-eligibility";
import {
  isCustomerSellableVariant,
  type VariantSalesEligibility,
} from "@shared/catalog/variant-sales-eligibility";
import type { InventoryBehavior } from "@shared/inventory/inventory-behavior";
import {
  calculateTransformationModelDefinitionHash,
  transformationModelDefinitionSchema,
  type TransformationModelDefinition,
} from "./inventory-availability-master-data.contracts";

export interface PackagingSyncVariantSnapshot {
  id: number;
  productId: number;
  unitsPerVariant: number;
  hierarchyLevel?: number | null;
  isActive: boolean;
  requiresShipping: boolean;
  trackInventory: boolean | null;
  salesEligibility: VariantSalesEligibility;
}

export interface PackagingSyncExistingPath {
  sourceVariantId: number;
  destinationVariantId: number;
  inputQty: number;
  outputQty: number;
  sourceUnitsPerVariant: number;
  destinationUnitsPerVariant: number;
  operationType: "break_pack" | "assemble_pack" | "directed_conversion";
  authorityState: "allowed" | "blocked";
  transformationRecipeBindingKey: string | null;
}

export interface PackagingSyncExistingModel {
  definitionHash: string;
  inventoryBehavior?: InventoryBehavior | null;
  buildToPromiseEnabled: boolean;
  paths: readonly PackagingSyncExistingPath[];
  recipeBindings: readonly unknown[];
}

export type PackagingModelAutoSyncPlan =
  | {
      kind: "skip";
      reason:
        | "product_inactive"
        | "unapplied_draft_exists"
        | "recipe_or_build_managed"
        | "reviewed_model_exists"
        | "no_sellable_managed_variants";
    }
  | {
      kind: "up_to_date";
      definitionHash: string;
      pathCount: number;
    }
  | {
      kind: "sync_needed";
      definition: TransformationModelDefinition;
      definitionHash: string;
      pathCount: number;
    };

/** Bootstrap an exact-SKU-only model. Catalog facts never grant conversion authority
 * or replace a reviewed definition. Package conversions require a reviewed draft. */
export function buildAutoSyncedPackagingModelDefinition(input: {
  product: { id: number; isActive: boolean };
  variants: readonly PackagingSyncVariantSnapshot[];
  activeRecipeCount: number;
  existingActiveModel: PackagingSyncExistingModel | null;
  hasUnappliedDraft: boolean;
}): PackagingModelAutoSyncPlan {
  if (!input.product.isActive) {
    return { kind: "skip", reason: "product_inactive" };
  }
  if (input.hasUnappliedDraft) {
    return { kind: "skip", reason: "unapplied_draft_exists" };
  }
  if (
    input.activeRecipeCount > 0 ||
    (input.existingActiveModel !== null &&
      (input.existingActiveModel.recipeBindings.length > 0 ||
        input.existingActiveModel.buildToPromiseEnabled ||
        input.existingActiveModel.inventoryBehavior === "build_managed"))
  ) {
    return { kind: "skip", reason: "recipe_or_build_managed" };
  }

  if (input.existingActiveModel !== null) {
    return { kind: "skip", reason: "reviewed_model_exists" };
  }
  const hasInventory = input.variants.some((variant) => variant.productId === input.product.id
    && variant.isActive && isInventoryManagedVariant(variant) && isCustomerSellableVariant(variant)
    && Number.isSafeInteger(variant.unitsPerVariant) && variant.unitsPerVariant > 0);
  if (!hasInventory) return { kind: "skip", reason: "no_sellable_managed_variants" };
  const paths: TransformationModelDefinition["paths"] = [];
  const definition = transformationModelDefinitionSchema.parse({
    productId: input.product.id,
    inventoryBehavior: "physical_only",
    buildToPromiseEnabled: false,
    paths,
    recipeBindings: [],
  });
  const definitionHash = calculateTransformationModelDefinitionHash(definition);

  return {
    kind: "sync_needed",
    definition,
    definitionHash,
    pathCount: paths.length,
  };
}
