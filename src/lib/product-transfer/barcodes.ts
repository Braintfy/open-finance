// PURPOSE: Apply the same barcode checks in offline drafts and WB previews without loading the planner.
export function wbBarcode(value: string) {
  return /^[a-z0-9/*+@№%&$!=(){}[\]-]{1,30}$/i.test(value) && !/^(?:ozn|ozon)/i.test(value);
}

export function validGtin(text: string) {
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(text) || /^0+$/.test(text)) return false;
  return (
    [...text]
      .reverse()
      .reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) %
      10 ===
    0
  );
}
