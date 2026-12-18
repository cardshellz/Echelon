/** Anonymized regression case. All eleven quantities match, only line eight differs in price.
 * Both the PO and the invoice retain their own amounts and product rates. */
function comparisonLine(lineNumber: number, productName: string, qty: number, rateMills: number,
  productCents: number, packagingCents: number, billedCents: number, billedRateMills = rateMills) {
  return {
    lineNumber, sku: `SAMPLE-${lineNumber}`, productName, qty,
    rateMills, productCents, packagingCents, totalCents: productCents + packagingCents,
    billedRateMills, billedCents,
  };
}

export const invoiceComparisonLines = [
  comparisonLine(1, "35pt blue loader", 200000, 580, 1160000, 117000, 1277000),
  comparisonLine(2, "35pt clear loader", 100000, 580, 580000, 58500, 638500),
  comparisonLine(3, "55pt blue loader", 40000, 760, 304000, 35000, 339000),
  comparisonLine(4, "55pt clear loader", 40000, 760, 304000, 35000, 339000),
  comparisonLine(5, "75pt loader", 20000, 905, 181000, 17500, 198500),
  comparisonLine(6, "100pt loader", 20000, 1095, 219000, 19000, 238000),
  comparisonLine(7, "260pt loader", 12500, 1825, 228125, 12000, 240125),
  comparisonLine(8, "35pt holder with sleeve", 25000, 5000, 1250000, 0, 1338750, 5023),
  comparisonLine(9, "75pt holder", 12500, 5470, 683750, 38400, 722150),
  comparisonLine(10, "180pt holder", 3750, 6900, 258750, 19700, 278450),
  comparisonLine(11, "Standard sleeves", 2000000, 48, 960000, 120000, 1080000),
];
