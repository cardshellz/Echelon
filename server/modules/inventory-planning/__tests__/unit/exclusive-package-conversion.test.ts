import { expect, it } from "vitest";
import { exclusivePackageOutputConflicts, packageConversionRoutes } from "@shared/inventory/package-conversion-routes";
import { calculateTransformationModelDefinitionHash, transformationModelDefinitionSchema } from "../../domain/inventory-availability-master-data.contracts";

const U = { P50: 50, P100: 100, C2500: 2500, C5000: 5000 } as const;
type Sku = keyof typeof U;
const rule = (a: Sku,b: Sku, authorityState: "allowed" | "blocked" = "allowed") => ({
  sourceVariantId: U[a], destinationVariantId: U[b], sourceProductId: 21, destinationProductId: 21,
  sourceUnitsPerVariant: U[a], destinationUnitsPerVariant: U[b], inputQty: 1, outputQty: U[a] / U[b],
  authorityState, operationType: "break_pack" as const, transformationRecipeBindingKey: null,
});
const limits = [{ sourceVariantId: 2500, destinationVariantId: 50 }, { sourceVariantId: 5000, destinationVariantId: 100 }];
const paths = [rule("C2500","P50"), rule("C5000","P100")];
const definition = { productId: 21, inventoryBehavior: "package_hierarchy" as const, buildToPromiseEnabled: false, recipeBindings: [], paths };

it("preserves the exact two case yields and excludes every other case output", () => {
  expect(transformationModelDefinitionSchema.safeParse({ ...definition, exclusivePackageOutputs: limits }).success).toBe(true);
  expect(paths.map(p => p.outputQty)).toEqual([50,50]);
  expect([...packageConversionRoutes(paths,2500).keys()]).toEqual([50]);
  expect([...packageConversionRoutes(paths,5000).keys()]).toEqual([100]);
});
it.each([rule("C2500","P100"),rule("C5000","P50"),rule("C5000","C2500")])("rejects forbidden direct route %#", path => {
  expect(transformationModelDefinitionSchema.safeParse({ ...definition, paths: [...paths,path], exclusivePackageOutputs: limits }).success).toBe(false);
});
it("rejects the indirect C5000 → P100 → P50 route without banning unrelated chains", () => {
  const added = [...paths, rule("P100","P50")];
  expect(exclusivePackageOutputConflicts(added,limits)).toEqual([[5000,100,50]]);
  expect(transformationModelDefinitionSchema.safeParse({ ...definition, paths: added, exclusivePackageOutputs: limits }).success).toBe(false);
  expect(transformationModelDefinitionSchema.safeParse({ ...definition, paths: added }).success).toBe(true);
  expect(exclusivePackageOutputConflicts([...paths,rule("P100","P50","blocked")],limits)).toEqual([]);
});
it("retains legacy definition hashes; adding limits changes the hash and order does not", () => {
  const unchanged = calculateTransformationModelDefinitionHash(definition);
  expect(calculateTransformationModelDefinitionHash({...definition,exclusivePackageOutputs:[]})).toBe(unchanged);
  const limited = calculateTransformationModelDefinitionHash({...definition,exclusivePackageOutputs:limits});
  expect(limited).not.toBe(unchanged);
  expect(calculateTransformationModelDefinitionHash({...definition,exclusivePackageOutputs:[...limits].reverse()})).toBe(limited);
});
