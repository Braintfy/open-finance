// PURPOSE: Public fields for read-only marketplace connections. No secrets in responses or shared UI state.
export const READ_PROVIDERS = {
  wb: {
    name: 'Wildberries',
    label: 'Персональный токен WB',
    docs: 'https://dev.wildberries.ru/openapi/api-information',
  },
  yandex: {
    name: 'Яндекс Маркет',
    label: 'Api-Key Яндекс Маркета',
    docs: 'https://yandex.ru/dev/market/partner-api/doc/ru/concepts/api-key',
  },
} as const;
export type ReadProvider = keyof typeof READ_PROVIDERS;

// marketplace_accounts uses a unique (tenant, marketplace, client_id) per credential.
// Keep the transfer identity intact. A second key can belong to the same seller.
export const READER_PREFIX = 'read:';
export const MAX_READ_ACCOUNTS = 100;
export type ReadAccount = {
  id: string;
  provider: ReadProvider;
  name: string;
  sellerHint: string;
  revision: string;
  checkedAt: string;
  expiresAt: string | null;
  expired: boolean;
  available: number;
  total: number;
  sales: boolean;
  finance: boolean;
  ads: boolean;
  disabled: boolean;
};

export class ReadIssue extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ReadIssue';
  }
}
