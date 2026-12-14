import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { EvaluationReviewSchema, StartEvaluationSchema } from "@consensus/web-contracts";
import type { EvaluationService } from "./service.js";

const subject = z.string().max(38);
const params = z.object({ ref: subject, item: z.string().min(1).max(80) });

export function evaluationRoutes(api: FastifyInstance, identity: (r: FastifyRequest) => { ownerId: string }, service: EvaluationService) {
  const owner = (r: FastifyRequest) => identity(r).ownerId;
  api.get("/evaluations", r => service.home(owner(r)));
  api.post("/evaluations", async (r, reply) => reply.code(201).send(await service.create(owner(r), StartEvaluationSchema.parse(r.body))));
  api.post("/evaluations/:id", r => {
    const { id } = z.object({ id: z.uuid() }).parse(r.params);
    const { action } = z.strictObject({ action: z.enum(["pause", "resume", "cancel"]) }).parse(r.body);
    return service.control(owner(r), id, action);
  });
  api.get("/evaluations/:ref/result", r => {
    const { ref } = z.object({ ref: subject }).parse(r.params);
    const query = z.object({ baseline: subject.default(""), adjusted: z.enum(["true","false"]).default("false") }).parse(r.query);
    return service.results.result(owner(r), ref, query.baseline, query.adjusted === "true");
  });
  api.get("/evaluations/:ref/items/:item", r => {
    const { ref, item } = params.parse(r.params);
    return service.results.item(owner(r), ref, item);
  });
  api.post("/evaluations/:ref/items/:item", r => {
    const { ref, item } = params.parse(r.params);
    return service.results.item(owner(r), ref, item, EvaluationReviewSchema.parse(r.body));
  });
}
