import { InvalidScheduleError, UnknownWorkflowError, type WorkflowEngine } from "@ratchet/engine";
import type { FastifyInstance } from "fastify";
import type { ScheduleRef, SchedulesResponse } from "../api.types.ts";
import type { ApiOptions } from "../app.ts";
import { sendError, toJson, workflowLabel } from "../api.utils.ts";
import { createScheduleBody, scheduleParams, updateScheduleBody } from "./schedules.schemas.ts";

/**
 * Reading schedules, and creating, changing, pausing, resuming and deleting
 * them, all through the engine. Titles come from the app's labels.
 */
export function schedulesRoutes({
  app,
  engine,
  labels,
}: { app: FastifyInstance; engine: WorkflowEngine } & Pick<ApiOptions, "labels">) {
  /** Whether the engine has a schedule with this workflow and name. */
  async function exists({ workflow, name }: ScheduleRef) {
    const schedules = await engine.schedules.list();
    return schedules.some((schedule) => schedule.workflow === workflow && schedule.name === name);
  }

  app.get("/schedules", async (): Promise<SchedulesResponse> => {
    const schedules = await engine.schedules.list();
    return toJson({
      schedules: schedules.map((schedule) => ({
        workflow: schedule.workflow,
        workflow_title: workflowLabel({ labels, workflow: schedule.workflow }).title,
        name: schedule.name,
        cron: schedule.cron,
        input: schedule.input,
        next_fire_at: schedule.nextFireAt,
        last_fired_at: schedule.lastFiredAt,
        paused_at: schedule.pausedAt,
        last_error: schedule.lastError,
      })),
    });
  });

  app.post("/schedules", async (req, reply) => {
    const { workflow, name, cron, at, input } = createScheduleBody.parse(req.body);
    try {
      if (!(await engine.schedules.create({ workflow, name, cron, at, input }))) {
        return sendError({
          reply,
          status: 409,
          error: `Workflow ${workflow} already has a schedule named ${name}`,
        });
      }
    } catch (err) {
      if (!(err instanceof UnknownWorkflowError || err instanceof InvalidScheduleError)) throw err;
      return sendError({ reply, status: 400, error: err.message });
    }
    const body: ScheduleRef = { workflow, name };
    return reply.code(201).send(body);
  });

  app.patch("/schedules/:workflow/:name", async (req, reply) => {
    const { workflow, name } = scheduleParams.parse(req.params);
    const { cron, at, input } = updateScheduleBody.parse(req.body);
    try {
      if (!(await engine.schedules.update({ workflow, name, cron, at, input }))) {
        return sendError({
          reply,
          status: 404,
          error: "Schedule not found, or it fires once and already has",
        });
      }
    } catch (err) {
      if (!(err instanceof UnknownWorkflowError || err instanceof InvalidScheduleError)) throw err;
      return sendError({ reply, status: 400, error: err.message });
    }
    const body: ScheduleRef = { workflow, name };
    return body;
  });

  app.delete("/schedules/:workflow/:name", async (req, reply) => {
    const { workflow, name } = scheduleParams.parse(req.params);
    if (!(await engine.schedules.delete({ workflow, name }))) {
      return sendError({ reply, status: 404, error: "Schedule not found" });
    }
    const body: ScheduleRef = { workflow, name };
    return body;
  });

  // The engine's false means "missing or already in that state", so the
  // schedule is looked up to tell the two apart.
  app.post("/schedules/:workflow/:name/pause", async (req, reply) => {
    const { workflow, name } = scheduleParams.parse(req.params);
    if (!(await exists({ workflow, name }))) {
      return sendError({ reply, status: 404, error: "Schedule not found" });
    }
    if (!(await engine.schedules.pause({ workflow, name }))) {
      return sendError({ reply, status: 409, error: "The schedule is already paused" });
    }
    const body: ScheduleRef = { workflow, name };
    return body;
  });

  app.post("/schedules/:workflow/:name/resume", async (req, reply) => {
    const { workflow, name } = scheduleParams.parse(req.params);
    if (!(await exists({ workflow, name }))) {
      return sendError({ reply, status: 404, error: "Schedule not found" });
    }
    if (!(await engine.schedules.resume({ workflow, name }))) {
      return sendError({ reply, status: 409, error: "The schedule isn't paused" });
    }
    const body: ScheduleRef = { workflow, name };
    return body;
  });
}
