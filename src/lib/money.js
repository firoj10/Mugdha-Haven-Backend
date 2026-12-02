import { z } from "zod";

// All arithmetic is done in whole paisa (integers), never in floating point.
export const toPaisa = (taka) => Math.round(Number(taka) * 100);

// What goes into a DECIMAL column or a CAST(? AS DECIMAL): an exact string.
export const dec = (paisa) => (paisa / 100).toFixed(2);

// Validation for money typed by a person: at most two decimals.
export const money = z
  .number()
  .nonnegative()
  .max(99999999)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "At most 2 decimals");

export const discountInput = z
  .object({
    type: z.enum(["percent", "amount"]),
    value: money,
  })
  .refine((d) => d.type !== "percent" || d.value <= 100, "A percentage cannot be above 100");

// How much a discount takes off an amount (in paisa), never more than the amount.
export function discountPaisa(discount, basePaisa) {
  if (!discount || !discount.value) return 0;
  const raw =
    discount.type === "percent"
      ? Math.round((basePaisa * discount.value) / 100)
      : toPaisa(discount.value);
  return Math.min(raw, basePaisa);
}
