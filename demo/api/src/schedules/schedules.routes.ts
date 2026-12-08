import { InvalidScheduleError, UnknownWorkflowError, type WorkflowEngine } from "@ratchet/engine";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ScheduleRef, SchedulesResponse } from "../api.types.ts";
import type { ApiOptions } from "../app.ts";
import { sendError, toJson, workflowLabel } from "../api.utils.ts";
import { createScheduleBody, scheduleParams, updateScheduleBody } from "./schedules.schemas.ts";

/** Whether an error is the engine refusing a request that could never be right, which is the caller's mistake. */
const isBadRequest = (err: unknown): err is UnknownWorkflowError | InvalidScheduleError =>
  err instanceof UnknownWorkflowError || err instanceof InvalidScheduleError;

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
      if (!isBadRequest(err)) throw err;
      return sendError({ reply, status: 400, error: err.message });
    }
    return reply.code(201).send({ workflow, name } satisfies ScheduleRef);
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
      if (!isBadRequest(err)) throw err;
      return sendError({ reply, status: 400, error: err.message });
    }
    return { workflow, name } satisfies ScheduleRef;
  });

  app.delete("/schedules/:workflow/:name", async (req, reply) => {
    const { workflow, name } = scheduleParams.parse(req.params);
    if (!(await engine.schedules.delete({ workflow, name }))) {
      return sendError({ reply, status: 404, error: "Schedule not found" });
    }
    return { workflow, name } satisfies ScheduleRef;
  });

  /**
   * Pauses or resumes a schedule. The engine's false means "missing or already
   * in that state", so the schedule is looked up first to tell the two apart:
   * `404` if there is none, and `409` if it is already as asked.
   */
  async function setPaused({
    reply,
    schedule,
    paused,
  }: {
    reply: FastifyReply;
    schedule: ScheduleRef;
    paused: boolean;
  }) {
    if (!(await exists(schedule))) {
      return sendError({ reply, status: 404, error: "Schedule not found" });
    }
    const changed = paused
      ? await engine.schedules.pause(schedule)
      : await engine.schedules.resume(schedule);
    if (!changed) {
      return sendError({
        reply,
        status: 409,
        error: paused ? "The schedule is already paused" : "The schedule isn't paused",
      });
    }
    return schedule;
  }

  app.post("/schedules/:workflow/:name/pause", async (req, reply) =>
    setPaused({ reply, schedule: scheduleParams.parse(req.params), paused: true }),
  );

  app.post("/schedules/:workflow/:name/resume", async (req, reply) =>
    setPaused({ reply, schedule: scheduleParams.parse(req.params), paused: false }),
  );
}
