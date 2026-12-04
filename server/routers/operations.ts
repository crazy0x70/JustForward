import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, router } from "../_core/trpc";
import { operationsRange } from "../../shared/operations";
import { getOperationsOverview } from "../repositories/operationsRepository";
import { operationsSummaries } from "../backgroundSummaryCache";

const dates = z.object({
  from: z.string().length(10),
  to: z.string().length(10),
  userId: z.union([z.literal("self"), z.literal("all"), z.number().int().positive()]).default("self"),
});

function scopedUserId(input: z.infer<typeof dates>, currentUserId: number) {
  return input.userId === "all" ? undefined : input.userId === "self" ? currentUserId : input.userId;
}

function range(input: z.infer<typeof dates>) {
  try {
    return operationsRange(input.from, input.to);
  } catch (error) {
    throw new TRPCError({ code: "BAD_REQUEST", message: String((error as Error).message) });
  }
}

export const operationsRouter = router({
  overview: adminProcedure.input(dates).query(({ input, ctx }) => {
    const { start, end } = range(input);
    const userId = scopedUserId(input, ctx.user.id);
    return operationsSummaries.get(`${ctx.user.id}:overview:${start}:${end}:${userId ?? "all"}`, () => getOperationsOverview(start, end, userId));
  }),
});
