import { z } from "zod";

const quantity = z.number().int().min(1).max(999).optional();
const unitPrice = z.number().min(0).max(100000);
const jobBikeId = z.string().min(1).nullable().optional();

const estimateItemSchema = z.union([
  z.object({ serviceId: z.string().min(1), quantity, unitPrice: unitPrice.optional(), jobBikeId }),
  z.object({ productId: z.string().min(1), quantity, unitPrice: unitPrice.optional(), jobBikeId }),
  z.object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(1000).nullable().optional(),
    unitPrice,
    quantity,
    jobBikeId,
  }),
]);

/** The lines staff send when creating an estimate or adding to one. */
export const estimateItemsSchema = z.array(estimateItemSchema).min(1).max(50);
