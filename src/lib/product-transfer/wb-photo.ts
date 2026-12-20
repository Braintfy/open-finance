// PURPOSE: Keep the UI and WB media request on the same direct, public Ozon photo URL policy.
export function isTransferPhoto(value: string): boolean {
  if (value.length > 2048 || !/^https:\/\/(?:[a-z0-9-]+\.)+ozone?\.ru\//i.test(value)) return false;
  if (/[\s\\?#]/.test(value) || /%(?:0a|0d|00)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return /\/[^/]+\.(?:jpe?g|png|bmp|gif|webp)$/i.test(url.pathname);
  } catch {
    return false;
  }
}
