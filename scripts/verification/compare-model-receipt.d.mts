export function compareBoundedModelReceipt(catalog: unknown, receipt: unknown): {
  version: 1; scope: string; status: string; positiveExpected: number; negativeExpected: number;
  sourceCommit: string | null; receiptJarSha256: string | null; matched: number; issues: {reason: string; configuration?: string; count?: number}[];
};
