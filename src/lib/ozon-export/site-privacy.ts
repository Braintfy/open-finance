// PURPOSE: Redact credential-bearing links in storefront copies, without modifying private source rows.
const hidden = '[ссылка скрыта]';
const suppression = 'В черновике сайта скрыты ссылки с данными доступа или электронной подписью.';
const entities: Record<string, string> = {
  amp: '&',
  colon: ':',
  sol: '/',
  commat: '@',
  quest: '?',
  equals: '=',
  num: '#',
  percnt: '%',
  lowbar: '_',
  period: '.',
  bsol: '\\',
  semi: ';',
  hyphen: '-',
};
const escapes =
  /\\(?:u([\da-f]{4})|x([\da-f]{2})|(\/))|%([\da-f]{2})|&#x([\da-f]{1,6});?|&#(\d{1,7});?|&([a-z]{2,8});/gi;
// Inspect a bounded number of encoding layers. Decoded content is never rendered.
function unwrap(s: string) {
  return s.replace(escapes, (original, unicode, hex, slash, percent, entityHex, number, named) => {
    if (named) return entities[named.toLowerCase()] ?? original;
    if (slash) return slash;
    const code = number ? Number(number) : parseInt(unicode || hex || percent || entityHex, 16);
    return code <= 127 ? String.fromCharCode(code) : original;
  });
}

const credentials = /\/\/[^/?#\s<>"]*(?:@|%40|&#(?:0*64|x0*40);?|&commat;)/i;
const signed =
  /[?&#;](?:x-(?:amz|goog|oss|cos)-[\w.-]+|[\w.-]{0,64}(?:auth|token|credential|secret|password|passwd|signature|hmac|(?:api|access)[-_]?key|session)[\w.-]*|sig|sign|key|pass|jwt|policy|expires|ticket|hdnea|hdnts|key-pair-id|s|tk|code|hash)\s*=/i;
const privatePath = /\/(?:signed|signature|access[-_]?token|api[-_]?key|hmac)\//i;
function sensitive(value: string) {
  if (!/[?&#@%\\]/.test(value)) return privatePath.test(value);
  let s = value;
  for (let depth = 0; depth <= 5; depth++) {
    s = s.replace(/[\r\n\t\u200b-\u200f\ufeff]/g, '');
    if (credentials.test(s) || signed.test(s) || privatePath.test(s)) return true;
    const decoded = unwrap(s);
    if (decoded === s) return false;
    s = decoded;
  }
  // Beyond the supported nesting depth the link cannot be verified.
  return true;
}

export function siteText(value: string, warnings?: string[]) {
  if (!sensitive(value)) return value;
  if (warnings && !warnings.includes(suppression)) warnings.push(suppression);
  // Never preserve part of a split or quoted query value (including encoded delimiters).
  let check = value;
  for (let depth = 0; depth <= 5; depth++) {
    if (/[?&#;][\w.-]{1,128}\s*=[\\\s"'`<>]/.test(check)) return hidden;
    const decoded = unwrap(check);
    if (decoded === check) break;
    check = decoded;
  }
  const clean = value.replace(/[^\s<>"'`]+/g, (part) => {
    if (!sensitive(part)) return part;
    // Preserve escaping of the following quote in nested JSON and HTML strings.
    let cut = part.length;
    while (cut && part[cut - 1] === '\\') cut--;
    return hidden + part.slice(cut);
  });
  return sensitive(clean) ? hidden : clean;
}

// Only called on the explicitly selected draft shape, never on raw Ozon data.
export function siteCopy<T extends object>(record: T, warnings: string[]): T {
  function copy(value: unknown): unknown {
    if (typeof value === 'string') return siteText(value, warnings);
    if (Array.isArray(value)) return value.map(copy);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copy(entry)]));
  }
  return copy(record) as T;
}
