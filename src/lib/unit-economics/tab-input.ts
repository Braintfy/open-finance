// PURPOSE: Shared validation for workspace tab operations, independent of session and database.
import { z } from 'zod';

const details = z.object({
  label: z.string().trim().min(1).max(80),
  icon: z.string().trim().max(40).nullish(),
});

export const createTabInput = details.extend({
  cloneFromPageKey: z.string().regex(/^unit-economics-(?:ozon|ozon-multi|yandex|my-store|custom-[a-z0-9]{8})$/).optional(),
});
export const updateTabInput = z.union([details, z.object({ restore: z.literal(true) })]);

export function checkTabTarget(workspaceId: string, expected: string | null, id?: string) {
  return (!expected || workspaceId === expected) && (id === undefined || z.string().uuid().safeParse(id).success);
}
